import { readFile, writeFile, appendFile, rename } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Server } from 'bun';
import { ApiError, YouTubeApi, type ChannelInfo, type VideoInfo, type VideoState } from './api.ts';
import { channelFromTopic, parsePush, requestSubscription, verifySignature } from './websub.ts';
import { feedVideoIds } from './feed.ts';
import { describeEntry, mapConcurrent, parseConfigEntry, type ChannelConfig } from './channels.ts';
import { errFields, rootLog, type Fields } from './log.ts';

export interface Config {
  /** channels to watch, loaded from `channelsFile`: { lichess: username, channel: UC… id / @handle / URL, type: "youtube" } */
  channels: ChannelConfig[];
  /** JSON file with the channel list; relative paths are relative to the config file */
  channelsFile: string;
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
  /** events as JSON lines (camelCase, same shape as the webhook body); "" disables */
  eventFile: string;
  stateFile: string;
  /** macOS notification when a stream goes live */
  notify: boolean;
  /** POST each event as JSON to this URL */
  webhook?: string;
  /** debug | info | warn | error (LOG_LEVEL env var wins) */
  logLevel?: string;
  /** seconds between `stats` log lines; 0 disables */
  statsInterval: number;
}

export const defaults: Omit<Config, 'channels' | 'apiKey' | 'publicUrl'> = {
  channelsFile: 'channels.json',
  port: 8080,
  leaseSeconds: 432000,
  upcomingFastInterval: 10,
  upcomingFastWindow: 600,
  upcomingSlowInterval: 1800,
  liveCheckInterval: 120,
  startupSweep: true,
  logUploads: true,
  eventFile: 'events.jsonl',
  stateFile: 'state.json',
  notify: true,
  statsInterval: 60,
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
  /** Lichess username the channel belongs to */
  lichess?: string;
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
  /** when tracking started (ms); used to drop upcoming streams that have no scheduled start */
  trackedAt?: number;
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
  /** config entry's `channel` (handle, id or URL) -> resolved channel */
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

const log = rootLog.child({ component: 'monitor' });
const subLog = rootLog.child({ component: 'websub' });
const httpLog = rootLog.child({ component: 'http' });
const sweepLog = rootLog.child({ component: 'sweep' });
const checkLog = rootLog.child({ component: 'checks' });
const eventLog = rootLog.child({ component: 'events' });
const stateLog = rootLog.child({ component: 'state' });

/** counters reset at every `stats` line */
const zeroCounters = () => ({
  pushes_received: 0,
  pushes_rejected: 0,
  push_entries: 0,
  push_entries_queued: 0,
  verifications: 0,
  hub_requests: 0,
  hub_errors: 0,
  video_lookups: 0,
  api_errors: 0,
  events: 0,
});

export class Monitor {
  private api: YouTubeApi;
  private channels = new Map<string, ChannelInfo>();
  /** channel id -> Lichess username */
  private lichess = new Map<string, string>();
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
  private server?: Server<undefined>;
  private counters = zeroCounters();
  private startedAt = Date.now();

  constructor(private cfg: Config) {
    this.api = new YouTubeApi(cfg.apiKey);
    this.callbackPath = new URL(cfg.publicUrl).pathname;
  }

  async start() {
    log.info('starting', {
      channels_configured: this.cfg.channels.length,
      channels_file: this.cfg.channelsFile,
      public_url: this.cfg.publicUrl,
      port: this.cfg.port,
      lease_seconds: this.cfg.leaseSeconds,
      upcoming_fast_interval_s: this.cfg.upcomingFastInterval,
      upcoming_fast_window_s: this.cfg.upcomingFastWindow,
      upcoming_slow_interval_s: this.cfg.upcomingSlowInterval,
      live_check_interval_s: this.cfg.liveCheckInterval,
      startup_sweep: this.cfg.startupSweep,
      webhook: !!this.cfg.webhook,
      notify: this.cfg.notify,
      state_file: this.cfg.stateFile,
      event_file: this.cfg.eventFile || undefined,
    });

    await this.loadState();
    this.secret = this.cfg.secret ?? this.state.secret ?? randomBytes(24).toString('hex');
    if (!this.cfg.secret && !this.state.secret) log.info('generated a new push signing secret');
    this.state.secret = this.secret;

    await this.resolveChannels();
    if (!this.channels.size) throw new Error('no channels could be resolved');

    this.server = Bun.serve({ port: this.cfg.port, fetch: (req, server) => this.handle(req, server) });
    httpLog.info('callback server listening', { port: this.server.port, path: this.callbackPath });

    for (const id of Object.keys(this.state.tracked)) this.nextCheck.set(id, Date.now());
    setInterval(() => this.flush(), 1000);
    setInterval(() => this.dirty && this.saveState(), 5000);
    if (this.cfg.statsInterval > 0) setInterval(() => this.logStats(), this.cfg.statsInterval * 1000);
    this.installShutdown();
    this.subscriptionLoop();
    if (this.cfg.startupSweep) this.sweep();
    else sweepLog.info('startup sweep disabled');
  }

  // ---------- channels ----------

  private async resolveChannels() {
    const started = Date.now();
    const unitsBefore = this.api.unitsToday;
    let cached = 0;
    let looked = 0;
    let failed = 0;
    let otherTypes = 0;
    const byId: { lichess: string; channel: string; id: string; i: number }[] = [];
    const byHandle: { lichess: string; channel: string; handle: string; i: number }[] = [];
    // filled in as lookups finish, then added in list order so the first entry for a channel wins
    const found: { lichess: string; channel: string; ch: ChannelInfo }[] = [];
    for (const [i, raw] of (this.cfg.channels as unknown[]).entries()) {
      const e = parseConfigEntry(raw);
      if (e.kind === 'invalid') {
        failed++;
        log.warn('invalid channel entry', { input: describeEntry(raw), lichess: e.lichess, reason: e.reason });
        continue;
      }
      if (e.kind === 'other_type') {
        otherTypes++;
        log.debug('skipping non-youtube channel entry', { lichess: e.lichess, channel: e.channel, type: e.type });
        continue;
      }
      const hit = this.state.resolved[e.channel];
      if (hit) {
        found[i] = { lichess: e.lichess, channel: e.channel, ch: hit };
        cached++;
      } else if (e.kind === 'id') byId.push({ lichess: e.lichess, channel: e.channel, id: e.channelId, i });
      else byHandle.push({ lichess: e.lichess, channel: e.channel, handle: e.handle, i });
    }
    if (byId.length) {
      try {
        const chans = await this.api.channelsById([...new Set(byId.map(e => e.id))]);
        for (const e of byId) {
          const ch = chans.find(c => c.channelId === e.id);
          if (ch) {
            found[e.i] = { lichess: e.lichess, channel: e.channel, ch };
            looked++;
          }
          else {
            failed++;
            log.warn('channel not found', { lichess: e.lichess, input: e.channel });
          }
        }
      } catch (err) {
        failed += byId.length;
        log.error('resolving channel ids failed', { count: byId.length, ...errFields(err) });
      }
    }
    for (const e of byHandle) {
      try {
        const ch = await this.api.channelByHandle(e.handle);
        if (ch) {
          found[e.i] = { lichess: e.lichess, channel: e.channel, ch };
          looked++;
        } else {
          failed++;
          log.warn('channel not found', { lichess: e.lichess, input: e.channel, handle: e.handle });
        }
      } catch (err) {
        failed++;
        log.error('resolving handle failed', { lichess: e.lichess, input: e.channel, handle: e.handle, ...errFields(err) });
      }
    }
    for (const f of found) if (f) this.addChannel(f.lichess, f.channel, f.ch);
    log.info('channels resolved', {
      channels: this.channels.size,
      entries_from_cache: cached,
      entries_looked_up: looked,
      failed,
      other_types_skipped: otherTypes || undefined,
      api_units: this.api.unitsToday - unitsBefore,
      duration_ms: Date.now() - started,
    });
    await this.saveState();
  }

  private addChannel(lichess: string, input: string, found: ChannelInfo) {
    const ch = { channelId: found.channelId, name: found.name }; // keep the cached state small
    this.state.resolved[input] = ch;
    const owner = this.lichess.get(ch.channelId);
    if (owner && owner.toLowerCase() !== lichess.toLowerCase()) {
      log.warn('channel listed for more than one lichess user; keeping the first', {
        channel_id: ch.channelId,
        channel_name: ch.name,
        lichess: owner,
        also_listed_for: lichess,
      });
      return;
    }
    this.channels.set(ch.channelId, ch);
    this.lichess.set(ch.channelId, lichess);
    log.debug('channel resolved', { lichess, input, channel_id: ch.channelId, channel_name: ch.name });
  }

  // ---------- subscriptions ----------

  private async subscriptionLoop() {
    const removed = Object.keys(this.state.subs).filter(id => !this.channels.has(id));
    if (removed.length) subLog.info('unsubscribing channels removed from config', { count: removed.length });
    for (const id of removed) {
      await this.hub('unsubscribe', id);
      delete this.state.subs[id];
      this.dirty = true;
    }
    for (;;) {
      try {
        const now = Date.now();
        const due: { id: string; reason: string }[] = [];
        for (const id of this.channels.keys()) {
          const s = this.state.subs[id];
          if (s?.requestedAt && now - s.requestedAt < VERIFY_TIMEOUT) continue; // awaiting verification
          if (s?.requestedAt) {
            subLog.warn('hub never verified subscription; retrying', {
              ...this.chFields(id),
              requested_at: new Date(s.requestedAt).toISOString(),
            });
            due.push({ id, reason: 'verify_timeout' });
          } else if (!s?.renewAt) due.push({ id, reason: 'new' });
          else if (s.renewAt <= now) {
            if (s.leaseExpiresAt && s.leaseExpiresAt <= now)
              subLog.warn('subscription lease expired before renewal', this.chFields(id));
            due.push({ id, reason: 'renewal' });
          }
        }
        if (due.length) {
          const reasons = countBy(due.map(d => d.reason));
          subLog.info('sending subscription requests', { count: due.length, ...prefix('reason_', reasons) });
          const started = Date.now();
          let ok = 0;
          for (const { id, reason } of due) {
            if (await this.hub('subscribe', id, reason)) ok++;
            await Bun.sleep(SUBSCRIBE_GAP);
          }
          subLog.info('subscription requests sent', { count: due.length, accepted: ok, failed: due.length - ok, duration_ms: Date.now() - started });
        }
      } catch (e) {
        subLog.error('subscription loop error', errFields(e));
      }
      await Bun.sleep(30_000);
    }
  }

  private async hub(mode: 'subscribe' | 'unsubscribe', channelId: string, reason?: string): Promise<boolean> {
    this.counters.hub_requests++;
    const started = Date.now();
    try {
      await requestSubscription({
        mode,
        channelId,
        callback: this.cfg.publicUrl,
        secret: this.secret,
        leaseSeconds: this.cfg.leaseSeconds,
      });
      subLog.debug('hub request accepted', { mode, reason, ...this.chFields(channelId), duration_ms: Date.now() - started });
      if (mode === 'subscribe') {
        this.state.subs[channelId] = { ...this.state.subs[channelId], requestedAt: Date.now() };
        this.dirty = true;
      }
      return true;
    } catch (e) {
      this.counters.hub_errors++;
      subLog.warn('hub request failed', { mode, reason, ...this.chFields(channelId), duration_ms: Date.now() - started, ...errFields(e) });
      return false;
    }
  }

  // ---------- callback server ----------

  private async handle(req: Request, server: Server<undefined>): Promise<Response> {
    const started = performance.now();
    const url = new URL(req.url);
    let res: Response;
    let extra: Fields = {};
    try {
      [res, extra] = await this.route(req, url);
    } catch (e) {
      httpLog.error('request handler error', { method: req.method, path: url.pathname, ...errFields(e) });
      res = new Response('error', { status: 500 });
    }
    httpLog.debug('http request', {
      method: req.method,
      path: url.pathname,
      status: res.status,
      remote_addr: server.requestIP(req)?.address,
      user_agent: req.headers.get('user-agent') ?? undefined,
      duration_ms: Math.round(performance.now() - started),
      ...extra,
    });
    return res;
  }

  private async route(req: Request, url: URL): Promise<[Response, Fields]> {
    if (url.pathname !== this.callbackPath) return [new Response('not found', { status: 404 }), {}];

    if (req.method === 'GET') {
      const q = url.searchParams;
      const mode = q.get('hub.mode');
      const topic = q.get('hub.topic');
      const channelId = channelFromTopic(topic);
      const challenge = q.get('hub.challenge') ?? '';
      const f = { hub_mode: mode, ...(channelId ? this.chFields(channelId) : { topic }) };
      if (mode === 'subscribe' && channelId && this.channels.has(channelId)) {
        const leaseS = Number(q.get('hub.lease_seconds') ?? this.cfg.leaseSeconds);
        const now = Date.now();
        const renewAt = now + leaseS * 1000 * (0.6 + Math.random() * 0.25);
        const prev = this.state.subs[channelId];
        this.state.subs[channelId] = { leaseExpiresAt: now + leaseS * 1000, renewAt };
        this.dirty = true;
        this.counters.verifications++;
        subLog.info('subscription verified', {
          ...f,
          lease_seconds: leaseS,
          lease_expires_at: new Date(now + leaseS * 1000).toISOString(),
          renew_at: new Date(renewAt).toISOString(),
          renewal: !!prev?.leaseExpiresAt,
          verify_latency_ms: prev?.requestedAt ? now - prev.requestedAt : undefined,
        });
        return [new Response(challenge), f];
      }
      if (mode === 'unsubscribe' && channelId && !this.channels.has(channelId)) {
        subLog.info('unsubscription verified', f);
        return [new Response(challenge), f];
      }
      if (mode === 'denied') {
        subLog.error('hub denied subscription', { ...f, hub_reason: q.get('hub.reason') ?? undefined });
        return [new Response('ok'), f];
      }
      subLog.warn('refused verification for a topic we do not want', f);
      return [new Response('unknown topic', { status: 404 }), f];
    }

    if (req.method === 'POST') {
      this.counters.pushes_received++;
      const body = Buffer.from(await req.arrayBuffer());
      const sigHeader = req.headers.get('x-hub-signature');
      // per the spec, acknowledge with 2xx even when the signature is wrong, but ignore the content
      if (!verifySignature(this.secret, body, sigHeader)) {
        this.counters.pushes_rejected++;
        subLog.warn('ignored push with invalid signature', { signature_present: !!sigHeader, bytes: body.length });
        return [new Response(null, { status: 204 }), { signature_valid: false }];
      }
      const entries = parsePush(body.toString('utf8'));
      this.counters.push_entries += entries.length;
      if (!entries.length) subLog.warn('push contained no video entries', { bytes: body.length, body: body.toString('utf8').slice(0, 500) });
      let queued = 0;
      for (const e of entries) {
        let action: string;
        if (!this.channels.has(e.channelId)) action = 'ignored_unwatched_channel';
        else if (this.seen.has(e.videoId) && !this.state.tracked[e.videoId]) action = 'ignored_finished_video';
        else {
          action = this.pending.has(e.videoId) ? 'already_queued' : 'queued';
          this.pending.set(e.videoId, false);
          queued++;
        }
        subLog.info('push received', {
          ...this.chFields(e.channelId),
          video_id: e.videoId,
          deleted: e.deleted,
          tracked_state: this.state.tracked[e.videoId]?.state,
          action,
        });
      }
      this.counters.push_entries_queued += queued;
      return [new Response(null, { status: 204 }), { signature_valid: true, entries: entries.length, queued }];
    }

    return [new Response('method not allowed', { status: 405 }), {}];
  }

  // ---------- startup sweep ----------

  private async sweep() {
    const started = Date.now();
    const swept = new Set(this.state.swept);
    const ids = [...this.channels.keys()];
    let done = 0;
    let failed = 0;
    let queued = 0;
    sweepLog.info('startup sweep started', { channels: ids.length, first_time: ids.filter(i => !swept.has(i)).length });
    await mapConcurrent(ids, 4, async channelId => {
      const t0 = Date.now();
      try {
        const videoIds = await feedVideoIds(channelId);
        const initial = !swept.has(channelId);
        let fresh = 0;
        for (const v of videoIds)
          if (!this.seen.has(v) && !this.state.tracked[v] && !this.pending.has(v)) {
            this.pending.set(v, initial);
            fresh++;
          }
        queued += fresh;
        swept.add(channelId);
        sweepLog.debug('feed read', { ...this.chFields(channelId), videos: videoIds.length, queued: fresh, first_time: initial, duration_ms: Date.now() - t0 });
      } catch (e) {
        failed++;
        sweepLog.warn('feed read failed', { ...this.chFields(channelId), duration_ms: Date.now() - t0, ...errFields(e) });
      }
      if (++done % 250 === 0) sweepLog.info('startup sweep progress', { done, total: ids.length, queued, failed });
    });
    this.state.swept = [...swept];
    this.dirty = true;
    sweepLog.info('startup sweep finished', { channels: ids.length, failed, videos_queued: queued, duration_ms: Date.now() - started });
  }

  // ---------- batched video checks ----------

  private async flush() {
    if (this.flushing) return;
    if (Date.now() < this.apiPausedUntil) return;
    const now = Date.now();
    // due checks of tracked streams first, so a large backlog (e.g. the first sweep) never delays them
    const batch = new Map<string, boolean>();
    for (const [id, at] of this.nextCheck) if (at <= now) batch.set(id, false);
    const due = batch.size;
    for (const [id, initial] of this.pending) {
      if (batch.size >= MAX_PER_FLUSH) break;
      if (!batch.has(id)) batch.set(id, initial);
    }
    if (!batch.size) return;

    this.flushing = true;
    const started = Date.now();
    const unitsBefore = this.api.unitsToday;
    try {
      const found = await this.api.videos([...batch.keys()]);
      this.counters.video_lookups += batch.size;
      for (const id of batch.keys()) this.pending.delete(id);
      let missing = 0;
      for (const [id, initial] of batch) {
        const info = found.get(id);
        if (info) await this.observe(info, initial);
        else if (this.state.tracked[id]) {
          missing++;
          await this.vanished(id);
        } else {
          missing++;
          checkLog.debug('video not found (private or deleted)', { video_id: id });
          this.markSeen(id);
        }
      }
      checkLog.debug('batch checked', {
        videos: batch.size,
        due_checks: due,
        new_lookups: batch.size - due,
        missing,
        backlog: this.pending.size,
        api_units: this.api.unitsToday - unitsBefore,
        units_today: this.api.unitsToday,
        duration_ms: Date.now() - started,
      });
      this.checkQuota();
    } catch (e) {
      this.counters.api_errors++;
      if (e instanceof ApiError && e.quotaExceeded) {
        this.apiPausedUntil = Date.now() + 30 * 60_000;
        checkLog.error('API quota exceeded; pausing video checks', {
          paused_until: new Date(this.apiPausedUntil).toISOString(),
          units_today: this.api.unitsToday,
          backlog: this.pending.size,
          ...errFields(e),
        });
      } else {
        checkLog.error('video check failed; will retry', { videos: batch.size, duration_ms: Date.now() - started, ...errFields(e) });
      }
    } finally {
      this.flushing = false;
    }
  }

  private checkQuota() {
    if (this.api.unitsToday < QUOTA_WARN) this.quotaWarned = false;
    else if (!this.quotaWarned) {
      this.quotaWarned = true;
      checkLog.warn('API quota running low', { units_today: this.api.unitsToday, default_quota: 10_000 });
    }
  }

  private schedule(videoId: string) {
    const t = this.state.tracked[videoId];
    if (!t) return this.nextCheck.delete(videoId);
    const now = Date.now();
    let delay: number;
    let phase: string;
    if (t.state === 'live') {
      delay = this.cfg.liveCheckInterval * 1000;
      phase = 'live';
    } else if (!t.scheduledStart) {
      // YouTube normally gives every upcoming stream a scheduled start; without one there is
      // no fast window to aim for, so poll at the overdue rate instead of every few seconds
      delay = 5 * 60_000;
      phase = 'upcoming_no_schedule';
    } else {
      const until = Date.parse(t.scheduledStart) - now;
      const window = this.cfg.upcomingFastWindow * 1000;
      if (until > window) {
        delay = Math.min(this.cfg.upcomingSlowInterval * 1000, until - window);
        phase = 'upcoming_slow';
      } else if (until > -3600_000) {
        delay = this.cfg.upcomingFastInterval * 1000; // streams often start late
        phase = 'upcoming_fast';
      } else {
        delay = 5 * 60_000;
        phase = 'upcoming_overdue';
      }
    }
    const prev = this.nextCheck.get(videoId);
    this.nextCheck.set(videoId, now + delay);
    if (prev === undefined || (this.lastPhase.get(videoId) ?? '') !== phase) {
      checkLog.debug('check schedule changed', { ...this.chFields(t.channelId), video_id: videoId, phase, interval_s: Math.round(delay / 1000), scheduled_start: t.scheduledStart });
      this.lastPhase.set(videoId, phase);
    }
  }
  private lastPhase = new Map<string, string>();

  // ---------- state transitions ----------

  private async observe(info: VideoInfo, initial: boolean) {
    const prev = this.state.tracked[info.videoId];
    checkLog.debug('video observed', {
      ...this.chFields(info.channelId),
      video_id: info.videoId,
      state: info.state,
      previous_state: prev?.state,
      initial,
      scheduled_start: info.scheduledStart,
      actual_start: info.actualStart,
      actual_end: info.actualEnd,
    });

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
        const from = prev.scheduledStart;
        prev.scheduledStart = info.scheduledStart;
        this.dirty = true;
        await this.emit('stream_rescheduled', info, {}, { previous_scheduled_start: from });
      } else if (Date.now() - this.upcomingSince(prev) > DROP_UPCOMING_AFTER) {
        checkLog.info('dropping scheduled stream that never started', {
          ...this.chFields(info.channelId),
          video_id: info.videoId,
          scheduled_start: prev.scheduledStart,
          tracked_since: prev.trackedAt && new Date(prev.trackedAt).toISOString(),
        });
        delete this.state.tracked[info.videoId];
        this.markSeen(info.videoId);
      }
    } else if (prev.state === 'upcoming' && info.state === 'live') {
      prev.state = 'live';
      this.dirty = true;
      await this.emitLive(info, !prev.wasScheduled, false);
    } else if (prev.state === 'upcoming' && info.state === 'ended') {
      checkLog.warn('stream went live and ended between checks', { ...this.chFields(info.channelId), video_id: info.videoId });
      await this.emitLive(info, false, false);
      await this.finish(info, 'stream_ended');
    } else if (prev.state === 'live' && info.state !== 'live') {
      await this.finish(info, 'stream_ended');
    } else if (prev.state === 'upcoming' && info.state === 'video') {
      await this.finish(info, 'stream_canceled', 'converted_to_video');
    }
    this.schedule(info.videoId);
  }

  /** scheduled start, or when tracking began if the stream has no scheduled start */
  private upcomingSince(t: Tracked): number {
    if (t.scheduledStart) return Date.parse(t.scheduledStart);
    if (t.trackedAt === undefined) {
      t.trackedAt = Date.now(); // tracked before trackedAt existed: start counting now
      this.dirty = true;
    }
    return t.trackedAt;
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
    await this.finish(info, t.state === 'live' ? 'stream_ended' : 'stream_canceled', 'deleted_or_private');
  }

  private track(info: VideoInfo, wasScheduled: boolean) {
    this.state.tracked[info.videoId] = {
      channelId: info.channelId,
      title: info.title,
      state: info.state,
      scheduledStart: info.scheduledStart,
      wasScheduled,
      trackedAt: Date.now(),
    };
    this.dirty = true;
    checkLog.debug('tracking stream', { ...this.chFields(info.channelId), video_id: info.videoId, state: info.state });
    this.schedule(info.videoId);
  }

  private async finish(info: VideoInfo, type: EventType, cause?: string) {
    delete this.state.tracked[info.videoId];
    this.nextCheck.delete(info.videoId);
    this.lastPhase.delete(info.videoId);
    this.markSeen(info.videoId);
    await this.emit(type, info, {}, { cause });
  }

  private async emitLive(info: VideoInfo, unscheduled: boolean, initial: boolean) {
    if (initial) return this.emit('stream_live', info, { initial });
    const delay = info.actualStart ? Math.round((Date.now() - Date.parse(info.actualStart)) / 1000) : undefined;
    await this.emit('stream_live', info, { unscheduled, detectionDelay: delay });
  }

  private async emit(type: EventType, info: VideoInfo, extra: Partial<MonitorEvent> = {}, logExtra: Fields = {}) {
    const ev: MonitorEvent = {
      type,
      at: new Date().toISOString(),
      lichess: this.lichess.get(info.channelId),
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
    this.counters.events++;

    eventLog.info(eventMessages[type], {
      event_type: type,
      lichess: ev.lichess,
      channel_id: ev.channelId,
      channel_name: ev.channelName,
      video_id: ev.videoId,
      title: ev.title,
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
        eventLog.error('writing event file failed', { file: this.cfg.eventFile, ...errFields(e) });
      }
    }
    if (this.cfg.notify && type === 'stream_live' && !ev.initial) notifyMac(ev.lichess ? `${ev.lichess} is live (${ev.channelName})` : `${ev.channelName} is live`, ev.title);
    if (this.cfg.webhook) this.postWebhook(ev);
  }

  private async postWebhook(ev: MonitorEvent) {
    const started = Date.now();
    const f = { event_type: ev.type, video_id: ev.videoId };
    try {
      const res = await fetch(this.cfg.webhook!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ev),
        signal: AbortSignal.timeout(10_000),
      });
      const d = { ...f, status: res.status, duration_ms: Date.now() - started };
      if (res.ok) eventLog.debug('webhook delivered', d);
      else eventLog.warn('webhook returned an error status', d);
    } catch (e) {
      eventLog.warn('webhook delivery failed', { ...f, duration_ms: Date.now() - started, ...errFields(e) });
    }
  }

  // ---------- stats ----------

  private logStats() {
    const now = Date.now();
    const subs = [...this.channels.keys()].map(id => this.state.subs[id]);
    const tracked = Object.values(this.state.tracked);
    log.info('stats', {
      uptime_s: Math.round((now - this.startedAt) / 1000),
      interval_s: this.cfg.statsInterval,
      channels: this.channels.size,
      subs_active: subs.filter(s => s?.leaseExpiresAt && s.leaseExpiresAt > now).length,
      subs_awaiting_verification: subs.filter(s => s?.requestedAt).length,
      subs_expired: subs.filter(s => s?.leaseExpiresAt && s.leaseExpiresAt <= now).length,
      subs_never_verified: subs.filter(s => !s?.leaseExpiresAt).length,
      tracked_upcoming: tracked.filter(t => t.state === 'upcoming').length,
      tracked_live: tracked.filter(t => t.state === 'live').length,
      lookup_backlog: this.pending.size,
      seen_videos: this.seen.size,
      api_units_today: this.api.unitsToday,
      api_calls_total: this.api.calls,
      api_paused: now < this.apiPausedUntil,
      ...this.counters,
    });
    this.counters = zeroCounters();
  }

  // ---------- persistence & lifecycle ----------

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

  private chFields(channelId: string): Fields {
    return { lichess: this.lichess.get(channelId), channel_id: channelId, channel_name: this.channels.get(channelId)?.name };
  }

  private async loadState() {
    try {
      this.state = { ...this.state, ...JSON.parse(await readFile(this.cfg.stateFile, 'utf8')) };
      this.seen = new Set(this.state.seen);
      stateLog.info('state loaded', {
        file: this.cfg.stateFile,
        resolved_channels: Object.keys(this.state.resolved).length,
        subscriptions: Object.keys(this.state.subs).length,
        tracked: Object.keys(this.state.tracked).length,
        seen_videos: this.seen.size,
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        stateLog.error('state file unreadable', { file: this.cfg.stateFile, ...errFields(e) });
        throw e;
      }
      stateLog.info('no state file; starting fresh', { file: this.cfg.stateFile });
    }
  }

  private async saveState() {
    this.dirty = false;
    const started = Date.now();
    const tmp = `${this.cfg.stateFile}.tmp`;
    try {
      const json = JSON.stringify(this.state);
      await writeFile(tmp, json);
      await rename(tmp, this.cfg.stateFile);
      stateLog.debug('state saved', { bytes: json.length, duration_ms: Date.now() - started });
    } catch (e) {
      this.dirty = true;
      stateLog.error('saving state failed', { file: this.cfg.stateFile, ...errFields(e) });
    }
  }

  private installShutdown() {
    let stopping = false;
    const stop = async (signal: string) => {
      if (stopping) return;
      stopping = true;
      log.info('shutting down', { signal, uptime_s: Math.round((Date.now() - this.startedAt) / 1000) });
      this.server?.stop();
      await this.saveState();
      process.exit(0);
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
  }
}

// ---------- helpers ----------

const eventMessages: Record<EventType, string> = {
  stream_scheduled: 'stream scheduled',
  stream_rescheduled: 'stream rescheduled',
  stream_live: 'stream went live',
  stream_ended: 'stream ended',
  stream_canceled: 'stream canceled',
  video_uploaded: 'video uploaded',
};

function countBy(xs: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return out;
}

const prefix = (p: string, o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [p + k, v]));

function notifyMac(title: string, message: string) {
  if (process.platform !== 'darwin') return;
  spawn(
    'osascript',
    ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"', '-e', 'end run', title, message],
    { stdio: 'ignore' },
  ).on('error', () => {});
}
