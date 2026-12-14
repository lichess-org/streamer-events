// Event output shared by the YouTube and Twitch monitors: a log line, a line in the event file,
// an optional webhook POST and an optional NATS message.

import { appendFile } from 'node:fs/promises';
import { errFields, rootLog, type Fields } from './log.ts';
import { NatsPublisher } from './nats.ts';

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
  /** POST each event as JSON to this URL */
  webhook?: string;
  /** publish each event to these NATS servers (comma-separated) */
  natsUrl?: string;
  /** NATS subjects are `<natsSubject>.<platform>.<type>` */
  natsSubject: string;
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
  private nats?: NatsPublisher;

  constructor(private cfg: SinkConfig) {
    if (cfg.natsUrl) this.nats = new NatsPublisher(cfg.natsUrl, cfg.natsSubject);
  }

  /** Flushes and closes the NATS connection. */
  async close() {
    await this.nats?.close();
  }

  /** Undefined fields are left out of every output (JSON.stringify and the logger drop them). */
  async emit(ev: MonitorEvent, logExtra: Fields = {}) {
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
    if (this.cfg.webhook) this.postWebhook(ev);
    this.nats?.publish(ev);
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
