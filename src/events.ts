// Event output shared by the YouTube and Twitch monitors: a log line, a line in the event file,
// a macOS notification for go-lives, and an optional webhook POST.

import { appendFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { errFields, rootLog, type Fields } from './log.ts';

export type Platform = 'youtube' | 'twitch';

export type EventType =
  | 'stream_scheduled'
  | 'stream_rescheduled'
  | 'stream_live'
  | 'stream_ended'
  | 'stream_canceled'
  | 'video_uploaded';

export interface MonitorEvent {
  type: EventType;
  platform: Platform;
  /** when this monitor detected the change */
  at: string;
  /** Lichess username the channel belongs to */
  lichess?: string;
  /** YouTube channel id, or Twitch user id */
  channelId: string;
  /** YouTube channel title, or Twitch display name */
  channelName: string;
  /** Twitch login (YouTube: absent) */
  login?: string;
  /** YouTube video id */
  videoId?: string;
  /** Twitch stream id */
  streamId?: string;
  title: string;
  /** Twitch category, e.g. "Chess" */
  category?: string;
  url: string;
  scheduledStart?: string;
  actualStart?: string;
  actualEnd?: string;
  /** stream was not scheduled in advance (YouTube stream_live only) */
  unscheduled?: boolean;
  /** seconds between the platform's reported start and our detection (stream_live only) */
  detectionDelay?: number;
  /** already live/scheduled the first time this channel was seen */
  initial?: boolean;
}

export interface SinkConfig {
  /** events as JSON lines (camelCase, same shape as the webhook body); "" disables */
  eventFile: string;
  /** macOS notification when a stream goes live */
  notify: boolean;
  /** POST each event as JSON to this URL */
  webhook?: string;
}

const log = rootLog.child({ component: 'events' });

const messages: Record<EventType, string> = {
  stream_scheduled: 'stream scheduled',
  stream_rescheduled: 'stream rescheduled',
  stream_live: 'stream went live',
  stream_ended: 'stream ended',
  stream_canceled: 'stream canceled',
  video_uploaded: 'video uploaded',
};

export class EventSink {
  constructor(private cfg: SinkConfig) {}

  async emit(ev: MonitorEvent, logExtra: Fields = {}) {
    for (const k of Object.keys(ev) as (keyof MonitorEvent)[]) if (ev[k] === undefined) delete ev[k];

    log.info(messages[ev.type], {
      event_type: ev.type,
      platform: ev.platform,
      lichess: ev.lichess,
      channel_id: ev.channelId,
      channel_name: ev.channelName,
      login: ev.login,
      video_id: ev.videoId,
      stream_id: ev.streamId,
      title: ev.title,
      category: ev.category,
      url: ev.url,
      scheduled_start: ev.scheduledStart,
      actual_start: ev.actualStart,
      actual_end: ev.actualEnd,
      unscheduled: ev.unscheduled,
      detection_delay_s: ev.detectionDelay,
      initial: ev.initial,
      ...logExtra,
    });

    if (this.cfg.eventFile) {
      try {
        await appendFile(this.cfg.eventFile, JSON.stringify(ev) + '\n');
      } catch (e) {
        log.error('writing event file failed', { file: this.cfg.eventFile, ...errFields(e) });
      }
    }
    if (this.cfg.notify && ev.type === 'stream_live' && !ev.initial) {
      const where = ev.platform === 'twitch' ? 'on Twitch' : 'on YouTube';
      notifyMac(ev.lichess ? `${ev.lichess} is live ${where} (${ev.channelName})` : `${ev.channelName} is live ${where}`, ev.title);
    }
    if (this.cfg.webhook) this.postWebhook(ev);
  }

  private async postWebhook(ev: MonitorEvent) {
    const started = Date.now();
    const f = { event_type: ev.type, platform: ev.platform, video_id: ev.videoId, stream_id: ev.streamId };
    try {
      const res = await fetch(this.cfg.webhook!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ev),
        signal: AbortSignal.timeout(10_000),
      });
      const d = { ...f, status: res.status, duration_ms: Date.now() - started };
      if (res.ok) log.debug('webhook delivered', d);
      else log.warn('webhook returned an error status', d);
    } catch (e) {
      log.warn('webhook delivery failed', { ...f, duration_ms: Date.now() - started, ...errFields(e) });
    }
  }
}

function notifyMac(title: string, message: string) {
  if (process.platform !== 'darwin') return;
  spawn(
    'osascript',
    ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"', '-e', 'end run', title, message],
    { stdio: 'ignore' },
  ).on('error', () => {});
}
