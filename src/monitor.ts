import { readFile, writeFile, appendFile, rename } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { ApiError, YouTubeApi, type ChannelInfo, type VideoInfo, type VideoState } from './api.ts';
import { channelFromTopic, parsePush, requestSubscription, verifySignature } from './websub.ts';
import { feedVideoIds } from './feed.ts';

export interface Config {
  channels: string[];
  /** YouTube Data API v3 key */
  apiKey: string;
  /** public HTTPS URL that reaches this process's server; the hub POSTs notifications here */
  publicUrl: string;
  /** local port the callback server listens on */
  port: number;
  /** HMAC secret for push signatures; generated and saved in the state file if unset */
  secret?: string;
  /** subscription lease requested from the hub */
  leaseSeconds: number;
  /** seconds between checks of a scheduled stream inside the fast window */
  upcomingFastInterval: number;
  /** seconds before scheduled start at which fast checks begin */
  upcomingFastWindow: number;
  /** seconds between checks of a scheduled stream before the fast window */
  upcomingSlowInterval: number;
  /** seconds between checks of a live stream, to detect when it ends */
  liveCheckInterval: number;
  /** on startup, read each channel's feed to catch anything missed while not running */
  startupSweep: boolean;
  /** emit video_uploaded for regular uploads */
  logUploads: boolean;
  logFile: string;
  stateFile: string;
  /** macOS notification when a stream goes live */
  notify: boolean;
  /** POST each event as JSON to this URL */
  webhook?: string;
}

export const defaults: Omit<Config, 'channels' | 'apiKey' | 'publicUrl'> = {
  port: 8080,
  leaseSeconds: 432000,
  upcomingFastInterval: 10,
  upcomingFastWindow: 600,
  upcomingSlowInterval: 1800,
  liveCheckInterval: 120,
  startupSweep: true,
  logUploads: true,
  logFile: 'events.jsonl',
  stateFile: 'state.json',
  notify: true,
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
  /** stream was not scheduled in advance (stream_live only) */
  unscheduled?: boolean;
  /** seconds between YouTube's reported start and our detection (stream_live only) */
  detectionDelay?: number;
  /** already live/scheduled the first time this channel was seen */
  initial?: boolean;
}

interface Tracked {
  channelId: string;
  title: string;
  state: VideoState;
  scheduledStart?: string;
  wasScheduled: boolean;
}

interface Sub {
  /** when we last asked the hub to subscribe (cleared once the hub verifies) */
  requestedAt?: number;
  leaseExpiresAt?: number;
  /** when to renew; randomized so renewals spread out instead of arriving in bursts */
  renewAt?: number;
}

interface State {
  secret?: string;
  /** config entry (handle, id or URL) -> resolved channel */
  resolved: Record<string, ChannelInfo>;
  /** channels whose existing videos have been swept once, so later sweeps report new uploads */
  swept: string[];
  subs: Record<string, Sub>;
  tracked: Record<string, Tracked>;
  /** finished videos (regular uploads, ended or canceled streams); pushes for these are ignored */
  seen: string[];
}

const SEEN_CAP = 50_000;
const DROP_UPCOMING_AFTER = 7 * 24 * 3600_000;
const VERIFY_TIMEOUT = 10 * 60_000;
const SUBSCRIBE_GAP = 200; // ms between hub requests
const QUOTA_WARN = 8000;
const MAX_PER_FLUSH = 500; // 10 API calls

export class Monitor {
  private api: YouTubeApi;
  private channels = new Map<string, ChannelInfo>();
  private state: State = { resolved: {}, swept: [], subs: {}, tracked: {}, seen: [] };
  private seen = new Set<string>();
  private secret = '';
  private callbackPath: string;
  /** videos to look up on the next flush; value = `initial` flag */
  private pending = new Map<string, boolean>();
  private nextCheck = new Map<string, number>();
  private flushing = false;
  private apiPausedUntil = 0;
  private quotaWarned = false;
  private dirty = false;

  constructor(private cfg: Config) {
    this.api = new YouTubeApi(cfg.apiKey);
    this.callbackPath = new URL(cfg.publicUrl).pathname;
  }

  async start() {
    await this.loadState();
    this.secret = this.cfg.secret ?? this.state.secret ?? randomBytes(24).toString('hex');
    this.state.secret = this.secret;

    await this.resolveChannels();
    if (!this.channels.size) throw new Error('no channels could be resolved');
    log(`watching ${this.channels.size} channels`);

    Bun.serve({ port: this.cfg.port, fetch: req => this.handle(req) });
    log(`callback server on :${this.cfg.port}, public URL ${this.cfg.publicUrl}`);

    for (const id of Object.keys(this.state.tracked)) this.nextCheck.set(id, Date.now());
    setInterval(() => this.flush(), 1000);
    setInterval(() => this.dirty && this.saveState(), 5000);
    this.subscriptionLoop();
    if (this.cfg.startupSweep) this.sweep();
  }

  // ---------- channels ----------

  private async resolveChannels() {
    const byId: string[] = [];
    for (const input of this.cfg.channels) {
      const cached = this.state.resolved[input];
      if (cached) this.channels.set(cached.channelId, cached);
      else if (parseChannelId(input)) byId.push(input);
    }
    try {
      const found = await this.api.channelsById(byId.map(i => parseChannelId(i)!));
      for (const input of byId) {
        const ch = found.find(c => c.channelId === parseChannelId(input));
        if (ch) this.addChannel(input, ch);
        else logErr(`channel not found: ${input}`);
      }
    } catch (e) {
      logErr(`resolving channel ids: ${(e as Error).message}`);
    }
    for (const input of this.cfg.channels) {
      if (this.state.resolved[input] || parseChannelId(input)) continue;
      const handle = parseHandle(input);
      if (!handle) {
        logErr(`not a channel id, @handle or channel URL: ${input}`);
        continue;
      }
      try {
        const ch = await this.api.channelByHandle(handle);
        if (ch) this.addChannel(input, ch);
        else logErr(`channel not found: ${input}`);
      } catch (e) {
        logErr(`resolving ${input}: ${(e as Error).message}`);
      }
    }
    await this.saveState();
  }

  private addChannel(input: string, ch: ChannelInfo) {
    this.state.resolved[input] = ch;
    this.channels.set(ch.channelId, ch);
  }

  // ---------- subscriptions ----------

  private async subscriptionLoop() {
    // channels removed from the config
    for (const id of Object.keys(this.state.subs)) {
      if (this.channels.has(id)) continue;
      await this.hub('unsubscribe', id);
      delete this.state.subs[id];
      this.dirty = true;
    }
    for (;;) {
      const now = Date.now();
      const due = [...this.channels.keys()].filter(id => {
        const s = this.state.subs[id];
        if (s?.requestedAt && now - s.requestedAt < VERIFY_TIMEOUT) return false; // awaiting verification
        if (s?.requestedAt) logErr(`hub never verified subscription for ${this.name(id)}, retrying`);
        return !s?.renewAt || s.renewAt <= now;
      });
      for (const id of due) {
        await this.hub('subscribe', id);
        await Bun.sleep(SUBSCRIBE_GAP);
      }
      await Bun.sleep(30_000);
    }
  }

  private async hub(mode: 'subscribe' | 'unsubscribe', channelId: string) {
    try {
      await requestSubscription({
        mode,
        channelId,
        callback: this.cfg.publicUrl,
        secret: this.secret,
        leaseSeconds: this.cfg.leaseSeconds,
      });
      if (mode === 'subscribe') {
        this.state.subs[channelId] = { ...this.state.subs[channelId], requestedAt: Date.now() };
        this.dirty = true;
      }
    } catch (e) {
      logErr(`${this.name(channelId)}: ${(e as Error).message}`);
    }
  }

  // ---------- callback server ----------

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname !== this.callbackPath) return new Response('not found', { status: 404 });

    if (req.method === 'GET') {
      const q = url.searchParams;
      const mode = q.get('hub.mode');
      const channelId = channelFromTopic(q.get('hub.topic'));
      const challenge = q.get('hub.challenge') ?? '';
      if (mode === 'subscribe' && channelId && this.channels.has(channelId)) {
        const lease = Number(q.get('hub.lease_seconds') ?? this.cfg.leaseSeconds) * 1000;
        const now = Date.now();
        this.state.subs[channelId] = {
          leaseExpiresAt: now + lease,
          renewAt: now + lease * (0.6 + Math.random() * 0.25),
        };
        this.dirty = true;
        return new Response(challenge);
      }
      if (mode === 'unsubscribe' && channelId && !this.channels.has(channelId)) return new Response(challenge);
      if (mode === 'denied') {
        logErr(`hub denied subscription for ${channelId}: ${q.get('hub.reason') ?? ''}`);
        return new Response('ok');
      }
      return new Response('unknown topic', { status: 404 });
    }

    if (req.method === 'POST') {
      const body = Buffer.from(await req.arrayBuffer());
      // per the spec, acknowledge with 2xx even when the signature is wrong, but ignore the content
      if (!verifySignature(this.secret, body, req.headers.get('x-hub-signature'))) {
        logErr('ignored a push with a missing or invalid signature');
        return new Response(null, { status: 204 });
      }
      for (const e of parsePush(body.toString('utf8'))) {
        if (!this.channels.has(e.channelId)) continue;
        if (this.seen.has(e.videoId) && !this.state.tracked[e.videoId]) continue; // finished; title edits etc.
        this.pending.set(e.videoId, false);
      }
      return new Response(null, { status: 204 });
    }

    return new Response('method not allowed', { status: 405 });
  }

  // ---------- startup sweep ----------

  private async sweep() {
    const swept = new Set(this.state.swept);
    const ids = [...this.channels.keys()];
    let n = 0;
    await mapConcurrent(ids, 4, async channelId => {
      try {
        const videoIds = await feedVideoIds(channelId);
        const initial = !swept.has(channelId);
        for (const v of videoIds)
          if (!this.seen.has(v) && !this.state.tracked[v] && !this.pending.has(v)) this.pending.set(v, initial);
        swept.add(channelId);
      } catch (e) {
        logErr((e as Error).message);
      }
      if (++n % 500 === 0) log(`swept ${n}/${ids.length} feeds`);
    });
    this.state.swept = [...swept];
    this.dirty = true;
    log(`startup sweep done (${ids.length} feeds)`);
  }

  // ---------- batched video checks ----------

  private async flush() {
    if (this.flushing || Date.now() < this.apiPausedUntil) return;
    const now = Date.now();
    // due checks of tracked streams first, so a large backlog (e.g. the first sweep) never delays them
    const batch = new Map<string, boolean>();
    for (const [id, at] of this.nextCheck) if (at <= now) batch.set(id, false);
    for (const [id, initial] of this.pending) {
      if (batch.size >= MAX_PER_FLUSH) break;
      if (!batch.has(id)) batch.set(id, initial);
    }
    if (!batch.size) return;

    this.flushing = true;
    try {
      const found = await this.api.videos([...batch.keys()]);
      for (const id of batch.keys()) this.pending.delete(id);
      for (const [id, initial] of batch) {
        const info = found.get(id);
        if (info) await this.observe(info, initial);
        else if (this.state.tracked[id]) await this.vanished(id);
        else this.markSeen(id); // private or deleted before we ever saw it
      }
      this.checkQuota();
    } catch (e) {
      if (e instanceof ApiError && e.quotaExceeded) {
        this.apiPausedUntil = Date.now() + 30 * 60_000;
        logErr('API quota exceeded; pausing video checks for 30 minutes');
      } else {
        logErr(`video check: ${(e as Error).message}`);
      }
    } finally {
      this.flushing = false;
    }
  }

  private checkQuota() {
    if (this.api.unitsToday < QUOTA_WARN) this.quotaWarned = false;
    else if (!this.quotaWarned) {
      this.quotaWarned = true;
      logErr(`${this.api.unitsToday} API units used today (default quota is 10,000)`);
    }
  }

  private schedule(videoId: string) {
    const t = this.state.tracked[videoId];
    if (!t) return this.nextCheck.delete(videoId);
    const now = Date.now();
    let delay: number;
    if (t.state === 'live') delay = this.cfg.liveCheckInterval * 1000;
    else {
      const until = t.scheduledStart ? Date.parse(t.scheduledStart) - now : 0;
      const window = this.cfg.upcomingFastWindow * 1000;
      if (until > window) delay = Math.min(this.cfg.upcomingSlowInterval * 1000, until - window);
      else if (until > -3600_000) delay = this.cfg.upcomingFastInterval * 1000; // streams often start late
      else delay = 5 * 60_000;
    }
    this.nextCheck.set(videoId, now + delay);
  }

  // ---------- state transitions ----------

  private async observe(info: VideoInfo, initial: boolean) {
    const prev = this.state.tracked[info.videoId];

    if (!prev) {
      if (info.state === 'upcoming') {
        this.track(info, true);
        await this.emit('stream_scheduled', info, initial ? { initial } : {});
      } else if (info.state === 'live') {
        this.track(info, false);
        await this.emitLive(info, true, initial);
      } else {
        this.markSeen(info.videoId);
        if (info.state === 'video' && !initial && this.cfg.logUploads) await this.emit('video_uploaded', info);
      }
      return;
    }

    if (prev.state === 'upcoming' && info.state === 'upcoming') {
      if (info.scheduledStart && info.scheduledStart !== prev.scheduledStart) {
        prev.scheduledStart = info.scheduledStart;
        this.dirty = true;
        await this.emit('stream_rescheduled', info);
      } else if (prev.scheduledStart && Date.now() - Date.parse(prev.scheduledStart) > DROP_UPCOMING_AFTER) {
        delete this.state.tracked[info.videoId];
        this.markSeen(info.videoId);
      }
    } else if (prev.state === 'upcoming' && info.state === 'live') {
      prev.state = 'live';
      this.dirty = true;
      await this.emitLive(info, !prev.wasScheduled, false);
    } else if (prev.state === 'upcoming' && info.state === 'ended') {
      await this.emitLive(info, false, false); // went live and ended between checks
      await this.finish(info, 'stream_ended');
    } else if (prev.state === 'live' && info.state !== 'live') {
      await this.finish(info, 'stream_ended');
    } else if (prev.state === 'upcoming' && info.state === 'video') {
      await this.finish(info, 'stream_canceled');
    }
    this.schedule(info.videoId);
  }

  private async vanished(videoId: string) {
    const t = this.state.tracked[videoId]!;
    const info: VideoInfo = {
      videoId,
      channelId: t.channelId,
      channelName: this.name(t.channelId),
      title: t.title,
      state: 'video',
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
    this.dirty = true;
    this.schedule(info.videoId);
  }

  private async finish(info: VideoInfo, type: EventType) {
    delete this.state.tracked[info.videoId];
    this.nextCheck.delete(info.videoId);
    this.markSeen(info.videoId);
    await this.emit(type, info);
  }

  private async emitLive(info: VideoInfo, unscheduled: boolean, initial: boolean) {
    if (initial) return this.emit('stream_live', info, { initial });
    const delay = info.actualStart ? Math.round((Date.now() - Date.parse(info.actualStart)) / 1000) : undefined;
    await this.emit('stream_live', info, { unscheduled, detectionDelay: delay });
  }

  private async emit(type: EventType, info: VideoInfo, extra: Partial<MonitorEvent> = {}) {
    const ev: MonitorEvent = {
      type,
      at: new Date().toISOString(),
      channelId: info.channelId,
      channelName: info.channelName || this.name(info.channelId),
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

  // ---------- persistence ----------

  private markSeen(id: string) {
    if (this.seen.has(id)) return;
    this.seen.add(id);
    this.state.seen.push(id);
    if (this.state.seen.length > SEEN_CAP) this.seen.delete(this.state.seen.shift()!);
    this.dirty = true;
  }

  private name(channelId: string) {
    return this.channels.get(channelId)?.name ?? channelId;
  }

  private async loadState() {
    try {
      this.state = { ...this.state, ...JSON.parse(await readFile(this.cfg.stateFile, 'utf8')) };
      this.seen = new Set(this.state.seen);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }

  private async saveState() {
    this.dirty = false;
    const tmp = `${this.cfg.stateFile}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state));
    await rename(tmp, this.cfg.stateFile);
  }
}

// ---------- helpers ----------

function parseChannelId(input: string): string | undefined {
  return input.match(/(?:^|\/channel\/)(UC[\w-]{22})(?:$|[/?#])/)?.[1];
}

function parseHandle(input: string): string | undefined {
  const m = input.match(/^@?([\w.-]{3,30})$/) ?? input.match(/youtube\.com\/@([\w.-]{3,30})/);
  return m ? `@${m[1]}` : undefined;
}

async function mapConcurrent<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (i < items.length) await fn(items[i++]!);
    }),
  );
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
