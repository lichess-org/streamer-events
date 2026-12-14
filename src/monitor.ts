import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import {
  getChannelLive,
  getRecentVideoIds,
  getVideo,
  resolveChannel,
  type ChannelInfo,
  type VideoInfo,
  type VideoState,
} from './youtube.ts';

export interface Config {
  channels: string[];
  /** seconds between /live checks per channel; bounds detection delay for unscheduled streams */
  liveCheckInterval: number;
  /** seconds between RSS checks per channel; discovers newly scheduled streams and uploads */
  feedCheckInterval: number;
  /** seconds between checks of a scheduled stream once inside the window below */
  upcomingFastInterval: number;
  /** seconds before scheduled start at which fast polling begins */
  upcomingFastWindow: number;
  /** emit video_uploaded events for regular (non-live) uploads */
  logUploads: boolean;
  logFile: string;
  stateFile: string;
  /** macOS notification center alert when a stream goes live */
  notify: boolean;
  /** POST each event as JSON to this URL */
  webhook?: string;
  concurrency: number;
}

export const defaults: Omit<Config, 'channels'> = {
  liveCheckInterval: 30,
  feedCheckInterval: 300,
  upcomingFastInterval: 5,
  upcomingFastWindow: 600,
  logUploads: true,
  logFile: 'events.jsonl',
  stateFile: 'state.json',
  notify: true,
  concurrency: 4,
};

export type EventType =
  | 'stream_scheduled'
  | 'stream_rescheduled'
  | 'stream_live'
  | 'stream_ended'
  | 'stream_canceled'
  | 'video_uploaded';

export interface MonitorEvent {
  type: EventType;
  /** when this monitor detected the change */
  at: string;
  channelId: string;
  channelName: string;
  videoId: string;
  title: string;
  url: string;
  scheduledStart?: string;
  actualStart?: string;
  actualEnd?: string;
  /** stream was not scheduled in advance (only on stream_live) */
  unscheduled?: boolean;
  /** seconds between YouTube's reported start and our detection (only on stream_live) */
  detectionDelay?: number;
  /** emitted on startup for a stream that was already live/scheduled */
  initial?: boolean;
}

interface Tracked {
  channelId: string;
  title: string;
  state: VideoState;
  scheduledStart?: string;
  wasScheduled: boolean;
}

interface State {
  tracked: Record<string, Tracked>;
  seen: string[];
}

const SEEN_CAP = 5000;
const DROP_UPCOMING_AFTER = 7 * 24 * 3600_000;

export class Monitor {
  private channels = new Map<string, ChannelInfo>();
  private state: State = { tracked: {}, seen: [] };
  private seen = new Set<string>();
  private nextRun = new Map<string, number>();
  private running = new Set<string>();
  /** job keys that have completed at least once; first results are flagged `initial` */
  private ranOnce = new Set<string>();

  constructor(private cfg: Config) {}

  async start() {
    await this.loadState();
    for (const input of this.cfg.channels) {
      try {
        const ch = await resolveChannel(input);
        this.channels.set(ch.channelId, ch);
        log(`watching ${ch.name} (${ch.channelId})`);
      } catch (e) {
        logErr(`${input}: ${(e as Error).message}`);
      }
    }
    if (!this.channels.size) throw new Error('no channels could be resolved');

    // stagger initial checks so we don't burst every channel at once
    let i = 0;
    const spread = Math.min(this.cfg.liveCheckInterval * 1000, 1000 * this.channels.size) / this.channels.size;
    for (const id of this.channels.keys()) {
      this.nextRun.set(`live:${id}`, Date.now() + i * spread);
      this.nextRun.set(`feed:${id}`, Date.now() + i * spread + 500);
      i++;
    }
    for (const id of Object.keys(this.state.tracked)) this.nextRun.set(`video:${id}`, Date.now());

    setInterval(() => this.tick(), 250);
  }

  private tick() {
    const now = Date.now();
    for (const [key, at] of this.nextRun) {
      if (this.running.size >= this.cfg.concurrency) break;
      if (at > now || this.running.has(key)) continue;
      this.running.add(key);
      this.nextRun.delete(key);
      this.run(key, !this.ranOnce.has(key))
        .catch(e => logErr(`${key}: ${(e as Error).message}`))
        .finally(() => {
          this.ranOnce.add(key);
          this.running.delete(key);
          if (!this.nextRun.has(key)) {
            const delay = this.intervalFor(key);
            if (delay !== undefined) this.nextRun.set(key, Date.now() + delay);
          }
        });
    }
  }

  private async run(key: string, initial: boolean) {
    const [kind, id] = key.split(':') as [string, string];
    if (kind === 'live') {
      let info = await getChannelLive(id);
      if (!info) return;
      const prev = this.state.tracked[info.videoId];
      // the /live page sometimes omits broadcast timestamps; the watch page has them
      if (prev?.state !== info.state && !this.seen.has(info.videoId)) info = (await getVideo(info.videoId)) ?? info;
      await this.observe(info, initial);
    } else if (kind === 'feed') {
      await this.checkFeed(id, initial);
    } else if (kind === 'video') {
      const t = this.state.tracked[id];
      if (!t) return;
      const info = await getVideo(id);
      if (info && info.state !== 'unavailable') await this.observe(info, false);
      else await this.vanished(id, t);
    }
  }

  /** ms until the next check for a job, or undefined to stop scheduling it */
  private intervalFor(key: string): number | undefined {
    const [kind, id] = key.split(':') as [string, string];
    if (kind === 'live') return this.cfg.liveCheckInterval * 1000;
    if (kind === 'feed') return this.cfg.feedCheckInterval * 1000;
    const t = this.state.tracked[id];
    if (!t) return;
    if (t.state === 'live') return this.cfg.liveCheckInterval * 1000;
    if (t.state !== 'upcoming') return;
    const fast = this.cfg.upcomingFastInterval * 1000;
    const until = t.scheduledStart ? Date.parse(t.scheduledStart) - Date.now() : 0;
    if (until > this.cfg.upcomingFastWindow * 1000)
      return Math.min(5 * 60_000, until - this.cfg.upcomingFastWindow * 1000);
    // streams often start late; poll fast for an hour past schedule, then back off
    if (until < -3600_000) return 60_000;
    return fast;
  }

  private async checkFeed(channelId: string, initial: boolean) {
    const ids = await getRecentVideoIds(channelId);
    // first time we've ever seen this channel: don't report its back catalogue as new uploads
    const seeding = initial && !ids.some(id => this.seen.has(id) || this.state.tracked[id]);
    for (const id of ids) {
      if (this.seen.has(id) || this.state.tracked[id]) continue;
      const info = await getVideo(id);
      if (!info) continue;
      if (info.state === 'upcoming' || info.state === 'live') await this.observe(info, initial);
      else {
        this.markSeen(id);
        if (!seeding && info.state === 'video' && this.cfg.logUploads) await this.emit('video_uploaded', info);
      }
    }
    await this.saveState();
  }

  private async observe(info: VideoInfo, initial: boolean) {
    const prev = this.state.tracked[info.videoId];

    if (!prev) {
      if (this.seen.has(info.videoId)) return; // already finished with this one
      if (info.state === 'upcoming') {
        this.track(info, true);
        await this.emit('stream_scheduled', info, { initial });
      } else if (info.state === 'live') {
        this.track(info, false);
        await this.emitLive(info, true, initial);
      }
      return;
    }

    if (prev.state === 'upcoming' && info.state === 'upcoming') {
      if (info.scheduledStart && info.scheduledStart !== prev.scheduledStart) {
        prev.scheduledStart = info.scheduledStart;
        await this.emit('stream_rescheduled', info);
        this.reschedule(info.videoId);
      }
    } else if (prev.state === 'upcoming' && info.state === 'live') {
      prev.state = 'live';
      await this.emitLive(info, !prev.wasScheduled, false);
      this.reschedule(info.videoId);
    } else if (prev.state === 'upcoming' && info.state === 'ended') {
      // went live and ended between checks
      await this.emitLive(info, false, false);
      await this.finish(info, 'stream_ended');
    } else if (prev.state === 'live' && info.state !== 'live') {
      await this.finish(info, 'stream_ended');
    } else if (prev.state === 'upcoming' && info.state === 'video') {
      await this.finish(info, 'stream_canceled');
    }

    if (prev.state === 'upcoming' && prev.scheduledStart &&
        Date.now() - Date.parse(prev.scheduledStart) > DROP_UPCOMING_AFTER) {
      delete this.state.tracked[info.videoId];
      this.markSeen(info.videoId);
    }
    await this.saveState();
  }

  private async vanished(videoId: string, t: Tracked) {
    const ch = this.channels.get(t.channelId);
    const info: VideoInfo = {
      videoId,
      channelId: t.channelId,
      channelName: ch?.name ?? '',
      title: t.title,
      state: 'unavailable',
      scheduledStart: t.scheduledStart,
      url: `https://www.youtube.com/watch?v=${videoId}`,
    };
    await this.finish(info, t.state === 'live' ? 'stream_ended' : 'stream_canceled');
  }

  private track(info: VideoInfo, wasScheduled: boolean) {
    this.state.tracked[info.videoId] = {
      channelId: info.channelId,
      title: info.title,
      state: info.state,
      scheduledStart: info.scheduledStart,
      wasScheduled,
    };
    this.reschedule(info.videoId);
  }

  private reschedule(videoId: string) {
    const key = `video:${videoId}`;
    if (this.running.has(key)) {
      this.nextRun.delete(key); // let tick's finally recompute
      return;
    }
    const delay = this.intervalFor(key);
    if (delay === undefined) this.nextRun.delete(key);
    else this.nextRun.set(key, Date.now() + delay);
  }

  private async finish(info: VideoInfo, type: EventType) {
    delete this.state.tracked[info.videoId];
    this.nextRun.delete(`video:${info.videoId}`);
    this.markSeen(info.videoId);
    await this.emit(type, info);
    await this.saveState();
  }

  private async emitLive(info: VideoInfo, unscheduled: boolean, initial: boolean) {
    const delay = info.actualStart ? Math.round((Date.now() - Date.parse(info.actualStart)) / 1000) : undefined;
    // on startup we can't know whether an in-progress stream was scheduled
    await this.emit('stream_live', info, initial ? { initial } : { unscheduled, detectionDelay: delay });
  }

  private async emit(type: EventType, info: VideoInfo, extra: Partial<MonitorEvent> = {}) {
    const ev: MonitorEvent = {
      type,
      at: new Date().toISOString(),
      channelId: info.channelId,
      channelName: info.channelName || this.channels.get(info.channelId)?.name || '',
      videoId: info.videoId,
      title: info.title,
      url: info.url,
      scheduledStart: info.scheduledStart,
      actualStart: info.actualStart,
      actualEnd: info.actualEnd,
      ...extra,
    };
    for (const k of Object.keys(ev) as (keyof MonitorEvent)[]) if (ev[k] === undefined) delete ev[k];

    printEvent(ev);
    await appendFile(this.cfg.logFile, JSON.stringify(ev) + '\n');
    if (this.cfg.notify && type === 'stream_live' && !ev.initial) notifyMac(`${ev.channelName} is live`, ev.title);
    if (this.cfg.webhook)
      fetch(this.cfg.webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ev),
      }).catch(e => logErr(`webhook: ${e.message}`));
  }

  private markSeen(id: string) {
    if (this.seen.has(id)) return;
    this.seen.add(id);
    this.state.seen.push(id);
    if (this.state.seen.length > SEEN_CAP) this.seen.delete(this.state.seen.shift()!);
  }

  private async loadState() {
    try {
      this.state = JSON.parse(await readFile(this.cfg.stateFile, 'utf8'));
      this.seen = new Set(this.state.seen);
    } catch {}
  }

  private async saveState() {
    await writeFile(this.cfg.stateFile, JSON.stringify(this.state));
  }
}

const icons: Record<EventType, string> = {
  stream_scheduled: '📅',
  stream_rescheduled: '🔁',
  stream_live: '🔴',
  stream_ended: '⏹️',
  stream_canceled: '❌',
  video_uploaded: '🎬',
};

function printEvent(ev: MonitorEvent) {
  const time = new Date(ev.at).toLocaleTimeString();
  let detail = '';
  if (ev.type === 'stream_live') {
    detail = ev.initial ? ' (already live)' : ev.unscheduled ? ' (unscheduled)' : '';
    if (ev.detectionDelay !== undefined) detail += ` [detected ${ev.detectionDelay}s after start]`;
  }
  if ((ev.type === 'stream_scheduled' || ev.type === 'stream_rescheduled') && ev.scheduledStart)
    detail = ` for ${new Date(ev.scheduledStart).toLocaleString()}`;
  console.log(`${time} ${icons[ev.type]} ${ev.type.padEnd(18)} ${ev.channelName}: ${ev.title}${detail}  ${ev.url}`);
}

function notifyMac(title: string, message: string) {
  if (process.platform !== 'darwin') return;
  spawn(
    'osascript',
    ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"', '-e', 'end run', title, message],
    { stdio: 'ignore' },
  ).on('error', () => {});
}

const log = (msg: string) => console.error(`${new Date().toLocaleTimeString()} ${msg}`);
const logErr = (msg: string) => console.error(`${new Date().toLocaleTimeString()} ⚠️  ${msg}`);
