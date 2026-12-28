// Event output shared by the YouTube and Twitch monitors: a log line, a line in the event file,
// an optional webhook POST and an optional NATS message.

import { appendFile } from 'node:fs/promises';
import { errFields, rootLog, type Fields } from './log.ts';
import { NatsPublisher } from './nats.ts';
import type { Gauge } from './metrics.ts';

export type Platform = 'youtube' | 'twitch';

export type EventType =
  | 'stream_scheduled'
  | 'stream_rescheduled'
  | 'stream_live'
  | 'stream_updated'
  | 'stream_ended'
  | 'stream_canceled'
  | 'video_uploaded';

/** Fields every event has, whatever the platform. */
interface BaseEvent {
  type: EventType;
  /** when this monitor detected the change */
  at: string;
  /** Lichess username the channel belongs to */
  lichess?: string;
  /** YouTube channel id, or Twitch user id */
  channelId: string;
  /** YouTube channel title, or Twitch display name */
  channelName: string;
  title: string;
  /** language code the platform reports: Twitch's stream language ("en", "other"), or YouTube's
   *  default audio language, else default metadata language ("en-US"); absent when not set */
  language?: string;
  url: string;
  actualStart?: string;
  actualEnd?: string;
  /** seconds between the platform's reported start and our detection (stream_live only) */
  detectionDelay?: number;
  /** already live/scheduled the first time this channel was seen */
  initial?: boolean;
}

export interface YoutubeFields {
  videoId: string;
  scheduledStart?: string;
  /** stream was not scheduled in advance (stream_live only) */
  unscheduled?: boolean;
}

export interface TwitchFields {
  login: string;
  streamId: string;
  /** e.g. "Chess"; absent when the channel has none */
  category?: string;
}

export interface YoutubeEvent extends BaseEvent {
  platform: 'youtube';
  youtube: YoutubeFields;
}

export interface TwitchEvent extends BaseEvent {
  platform: 'twitch';
  twitch: TwitchFields;
}

/** The body of every output: event file line, webhook POST and NATS message. */
export type MonitorEvent = YoutubeEvent | TwitchEvent;

/** Optional top-level fields a monitor adds to some events. */
export type EventExtras = Pick<BaseEvent, 'actualEnd' | 'detectionDelay' | 'initial'>;

export interface SinkConfig {
  /** events as JSON lines (camelCase, same shape as the webhook body); "" disables */
  eventFile: string;
  /** POST each event as JSON to this URL */
  webhook?: string;
  /** publish each event to these NATS servers (comma-separated) */
  natsUrl?: string;
  natsUser?: string;
  natsPassword?: string;
  /** NATS subjects are `<natsSubject>.<platform>.<type>` */
  natsSubject: string;
  /** seconds between `stats` log lines; 0 disables */
  statsInterval: number;
}

const log = rootLog.child({ component: 'events' });

/** counters reset at every `stats` line */
const zeroCounters = () => ({
  events: 0,
  event_file_errors: 0,
  webhook_delivered: 0,
  webhook_failed: 0,
});

const messages: Record<EventType, string> = {
  stream_scheduled: 'stream scheduled',
  stream_rescheduled: 'stream rescheduled',
  stream_live: 'stream went live',
  stream_updated: 'stream updated',
  stream_ended: 'stream ended',
  stream_canceled: 'stream canceled',
  video_uploaded: 'video uploaded',
};

export class EventSink {
  private nats?: NatsPublisher;
  private counters = zeroCounters();
  private statsTimer?: ReturnType<typeof setInterval>;

  constructor(private cfg: SinkConfig) {
    if (cfg.natsUrl) this.nats = new NatsPublisher(cfg.natsUrl, cfg.natsSubject, { user: cfg.natsUser, pass: cfg.natsPassword });
    if (cfg.statsInterval > 0) this.statsTimer = setInterval(() => this.logStats(), cfg.statsInterval * 1000);
  }

  /** Flushes and closes the NATS connection. */
  async close() {
    clearInterval(this.statsTimer);
    await this.nats?.close();
  }

  /** Gauges for /metrics; none without NATS. */
  metrics(): Gauge[] {
    if (!this.nats) return [];
    return [{ name: 'nats_connected', help: '1 while connected to NATS.', samples: [[{}, this.nats.connected]] }];
  }

  /** How the outputs are doing: a `stats` line with component=events. */
  private logStats() {
    const nats = this.nats?.takeCounters();
    log.info('stats', {
      interval_s: this.cfg.statsInterval,
      ...this.counters,
      nats_published: nats?.published,
      nats_failed: nats?.failed,
      nats_connected: this.nats?.connected,
      nats_waiting: this.nats?.waiting || undefined,
    });
    this.counters = zeroCounters();
  }

  /** Undefined fields are left out of every output (JSON.stringify and the logger drop them). */
  async emit(ev: MonitorEvent, logExtra: Fields = {}) {
    this.counters.events++;
    const yt = ev.platform === 'youtube' ? ev.youtube : undefined;
    const tw = ev.platform === 'twitch' ? ev.twitch : undefined;
    log.info(messages[ev.type], {
      event_type: ev.type,
      platform: ev.platform,
      lichess: ev.lichess,
      channel_id: ev.channelId,
      channel_name: ev.channelName,
      login: tw?.login,
      video_id: yt?.videoId,
      stream_id: tw?.streamId,
      title: ev.title,
      category: tw?.category,
      language: ev.language,
      url: ev.url,
      scheduled_start: yt?.scheduledStart,
      actual_start: ev.actualStart,
      actual_end: ev.actualEnd,
      unscheduled: yt?.unscheduled,
      detection_delay_s: ev.detectionDelay,
      initial: ev.initial,
      ...logExtra,
    });

    if (this.cfg.eventFile) {
      try {
        await appendFile(this.cfg.eventFile, JSON.stringify(ev) + '\n');
      } catch (e) {
        this.counters.event_file_errors++;
        log.error('writing event file failed', { file: this.cfg.eventFile, ...errFields(e) });
      }
    }
    if (this.cfg.webhook) this.postWebhook(ev);
    this.nats?.publish(ev);
  }

  private async postWebhook(ev: MonitorEvent) {
    const started = Date.now();
    const f = {
      event_type: ev.type,
      platform: ev.platform,
      video_id: ev.platform === 'youtube' ? ev.youtube.videoId : undefined,
      stream_id: ev.platform === 'twitch' ? ev.twitch.streamId : undefined,
    };
    try {
      const res = await fetch(this.cfg.webhook!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ev),
        signal: AbortSignal.timeout(10_000),
      });
      const d = { ...f, status: res.status, duration_ms: Date.now() - started };
      if (res.ok) {
        this.counters.webhook_delivered++;
        log.debug('webhook delivered', d);
      } else {
        this.counters.webhook_failed++;
        log.warn('webhook returned an error status', d);
      }
    } catch (e) {
      this.counters.webhook_failed++;
      log.warn('webhook delivery failed', { ...f, duration_ms: Date.now() - started, ...errFields(e) });
    }
  }
}
