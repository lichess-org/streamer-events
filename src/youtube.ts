import { ApiError, BATCH, YouTubeApi, msUntilQuotaReset, type ChannelInfo, type QuotaUsage, type VideoInfo, type VideoState } from './youtube-api.ts';
import { channelFromTopic, parsePush, requestSubscription, verifySignature } from './websub.ts';
import { feedVideoIds } from './feed.ts';
import type { YouTubeEntry } from './channels.ts';
import { StateFile } from './state.ts';
import { countBy, mapConcurrent, signingSecret } from './util.ts';
import { errFields, rootLog, type Fields } from './log.ts';
import type { EventExtras, EventSink, EventType } from './events.ts';
import type { Config } from './config.ts';
import type { Gauge } from './metrics.ts';

interface Tracked {
  channelId: string;
  title: string;
  state: VideoState;
  scheduledStart?: string;
  wasScheduled: boolean;
  /** when tracking started (ms); used to drop upcoming streams that have no scheduled start */
  trackedAt: number;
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
  /** callback URL the subscriptions in `subs` point at */
  callback?: string;
  /** config entry's `channel` (handle, id or URL) -> resolved channel */
  resolved: Record<string, ChannelInfo>;
  /** channels whose existing videos have been swept once, so later sweeps report new uploads */
  swept: string[];
  subs: Record<string, Sub>;
  tracked: Record<string, Tracked>;
  /** finished videos (regular uploads, ended or canceled streams); pushes for these are ignored */
  seen: string[];
  /** API units used today, so a restart doesn't reset the count */
  quota?: QuotaUsage;
  /** pushed videos that looked like regular uploads, to look up again in case they become streams */
  relook: Record<string, Relook>;
}

/**
 * A video in `seen` to look up again. A broadcast created in YouTube Studio is pushed as soon as it's
 * created, often hours before it goes live, and until then the API can show it as a plain video,
 * without its live-stream details. Without another look its go-live would be missed. So a pushed video
 * whose first lookup finds a regular video is looked at again on a timer (RELOOK_AFTER), and a later
 * push for a video in `seen` (YouTube pushes within seconds of a go-live) queues a look too.
 */
interface Relook {
  /** when the first lookup found a regular video, or when the push came for one seen before (ms) */
  firstAt: number;
  /** timed relooks done so far; the next is due at firstAt + RELOOK_AFTER[n] */
  n: number;
  /** a push came for it at this time: look now, ahead of the timer (ms) */
  pushedAt?: number;
}

/** why a video is being looked up, for the event's log line */
interface Lookup {
  /** found by the first sweep of its channel: report as already existing, not as new */
  initial: boolean;
  via: 'push' | 'sweep' | 'recheck' | 'relook';
  /** when it was queued (a recheck: when it fell due) */
  queuedAt: number;
}

const SEEN_CAP = 50_000;
const SEEN_TRIM = 1_000;
/**
 * A video published longer ago than this isn't reported as an upload. YouTube also pushes edits, so an
 * old video not in `seen` can turn up at any time. Long enough for the sweep to report uploads missed
 * while the monitor was down for a day or two.
 */
export const UPLOAD_MAX_AGE = 48 * 3600_000;
const DROP_UPCOMING_AFTER = 7 * 24 * 3600_000;
// the hub verified 90% of subscriptions within 15 min and all within 25 min on a 2,300-channel run
const VERIFY_TIMEOUT = 30 * 60_000;
const SUBSCRIBE_GAP = 200; // ms between hub requests
const QUOTA_WARN = 8000;
/**
 * Checks of a scheduled stream that hasn't gone live, by how late it is: every UPCOMING_FAST_INTERVAL
 * until FAST_AFTER_START past its scheduled start, then every LATE_INTERVAL until LATE_UNTIL, then
 * every OVERDUE_INTERVAL, and every OVERDUE_SLOW_INTERVAL once OVERDUE_SLOWER_AFTER late (many are
 * never streamed, and are dropped only after DROP_UPCOMING_AFTER).
 */
export const FAST_AFTER_START = 10 * 60_000;
export const LATE_INTERVAL = 30_000;
export const LATE_UNTIL = 3600_000;
export const OVERDUE_INTERVAL = 15 * 60_000;
export const OVERDUE_SLOWER_AFTER = 24 * 3600_000;
export const OVERDUE_SLOW_INTERVAL = 3600_000;
const MAX_PER_FLUSH = 500; // 10 API calls
/** after the first lookup, when to look again at a pushed video that looked like a regular upload */
export const RELOOK_AFTER = [5 * 60_000, 30 * 60_000];
/**
 * Relooks fill the spare places in calls made anyway (each call takes 50 ids for 1 unit). They get a
 * call of their own only once 50 are due or the oldest has waited this long, so they cost a few
 * hundred units a day at most, whatever the number of uploads.
 */
export const RELOOK_MAX_WAIT = 5 * 60_000;

const log = rootLog.child({ component: 'youtube' });
const subLog = rootLog.child({ component: 'websub' });
const sweepLog = rootLog.child({ component: 'sweep' });
const checkLog = rootLog.child({ component: 'checks' });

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
  stale_upcoming_skipped: 0,
  relooks: 0,
  relook_streams_found: 0,
  events: 0,
});

export class YouTubeMonitor {
  private api: YouTubeApi;
  private channels = new Map<string, ChannelInfo>();
  /** channel id -> Lichess username */
  private lichess = new Map<string, string>();
  private store: StateFile<State>;
  private seen = new Set<string>();
  private secret = '';
  private callbackPath: string;
  /** videos to look up on the next flush */
  private pending = new Map<string, Lookup>();
  private nextCheck = new Map<string, number>();
  /** video id -> check phase last logged, so only phase changes are logged */
  private lastPhase = new Map<string, string>();
  private flushing = false;
  private apiPausedUntil = 0;
  /** lookups failed in a row (not counting quota errors); sets the backoff */
  private lookupFailures = 0;
  private quotaWarned = false;
  private counters = zeroCounters();
  private startedAt = Date.now();
  private timers: ReturnType<typeof setInterval>[] = [];
  private flushRun?: Promise<void>;
  private stopped = false;

  constructor(
    private cfg: Config,
    private entries: YouTubeEntry[],
    private sink: EventSink,
  ) {
    this.api = new YouTubeApi(cfg.apiKey);
    this.store = new StateFile<State>(cfg.stateFile, { resolved: {}, swept: [], subs: {}, tracked: {}, seen: [], relook: {} });
    this.callbackPath = new URL(cfg.publicUrl).pathname;
  }

  private get state() {
    return this.store.data;
  }

  get path() {
    return this.callbackPath;
  }

  /** Loads state and resolves channels. Call before the callback server starts. */
  async init() {
    log.info('starting', {
      entries: this.entries.length,
      public_url: this.cfg.publicUrl,
      port: this.cfg.port,
      lease_seconds: this.cfg.leaseSeconds,
      upcoming_fast_interval_s: this.cfg.upcomingFastInterval,
      upcoming_fast_window_s: this.cfg.upcomingFastWindow,
      upcoming_slow_interval_s: this.cfg.upcomingSlowInterval,
      live_check_interval_s: this.cfg.liveCheckInterval,
      startup_sweep: this.cfg.startupSweep,
      state_file: this.cfg.stateFile,
    });

    if (await this.store.load()) {
      this.seen = new Set(this.state.seen);
      this.api.restoreQuota(this.state.quota);
      log.info('state loaded', {
        file: this.store.file,
        resolved_channels: Object.keys(this.state.resolved).length,
        subscriptions: Object.keys(this.state.subs).length,
        tracked: Object.keys(this.state.tracked).length,
        seen_videos: this.seen.size,
        api_units_today: this.api.unitsToday,
      });
    }
    const { secret, generated } = signingSecret(this.cfg.secret, this.state.secret);
    if (generated) log.info('generated a new push signing secret');
    this.secret = this.state.secret = secret;
    if (this.state.callback && this.state.callback !== this.cfg.publicUrl && Object.keys(this.state.subs).length) {
      // the hub would keep pushing to the old URL until each lease ran out (days)
      subLog.info('PUBLIC_URL changed; resubscribing every channel', { previous: this.state.callback, current: this.cfg.publicUrl });
      this.state.subs = {};
    }
    this.state.callback = this.cfg.publicUrl;

    await this.resolveChannels();
    if (!this.channels.size) throw new Error('no YouTube channels could be resolved');
  }

  /** Starts subscriptions, checks and the sweep. Call once the callback server is up. */
  run() {
    for (const id of Object.keys(this.state.tracked)) this.nextCheck.set(id, Date.now());
    this.timers.push(
      setInterval(() => {
        if (!this.flushing) this.flushRun = this.flush();
      }, 1000),
      this.store.autosave(),
    );
    if (this.cfg.statsInterval > 0) this.timers.push(setInterval(() => this.logStats(), this.cfg.statsInterval * 1000));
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
    let duplicates = 0;
    const byId: { lichess: string; channel: string; id: string; i: number }[] = [];
    const byHandle: { lichess: string; channel: string; handle: string; i: number }[] = [];
    // filled in as lookups finish, then added in list order so the first entry for a channel wins
    const found: { lichess: string; channel: string; ch: ChannelInfo }[] = [];
    for (const [i, e] of this.entries.entries()) {
      const hit = this.state.resolved[e.channel];
      if (hit) {
        found[i] = { lichess: e.lichess, channel: e.channel, ch: hit };
        cached++;
      } else if (e.kind === 'id') byId.push({ lichess: e.lichess, channel: e.channel, id: e.channelId, i });
      else byHandle.push({ lichess: e.lichess, channel: e.channel, handle: e.handle, i });
    }
    if (byId.length) {
      try {
        const chans = new Map((await this.api.channelsById([...new Set(byId.map(e => e.id))])).map(c => [c.channelId, c]));
        for (const e of byId) {
          const ch = chans.get(e.id);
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
    // one call per handle (ids go 50 per call), so a first run with thousands of handles is slow done one by one
    await mapConcurrent(byHandle, 4, async e => {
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
    });
    for (const f of found) if (f && !this.addChannel(f.lichess, f.channel, f.ch)) duplicates++;
    // drop cached lookups for entries no longer in the list
    const inputs = new Set(this.entries.map(e => e.channel));
    let pruned = 0;
    for (const input of Object.keys(this.state.resolved))
      if (!inputs.has(input)) {
        delete this.state.resolved[input];
        pruned++;
      }
    this.state.quota = this.api.quota;
    log.info('channels resolved', {
      channels: this.channels.size,
      entries_from_cache: cached,
      entries_looked_up: looked,
      failed,
      duplicate_channels: duplicates || undefined,
      cache_pruned: pruned || undefined,
      api_units: this.api.unitsToday - unitsBefore,
      duration_ms: Date.now() - started,
    });
    await this.store.save();
  }

  /** Returns false if another lichess user already has this channel (the first entry wins). */
  private addChannel(lichess: string, input: string, found: ChannelInfo): boolean {
    const ch = { channelId: found.channelId, name: found.name }; // keep the cached state small
    this.state.resolved[input] = ch;
    const owner = this.lichess.get(ch.channelId);
    if (owner && owner.toLowerCase() !== lichess.toLowerCase()) {
      // expected with lila's data; counted in `channels resolved`, and `validate` lists them
      log.debug('channel listed for more than one lichess user; keeping the first', {
        channel_id: ch.channelId,
        channel_name: ch.name,
        lichess: owner,
        also_listed_for: lichess,
      });
      return false;
    }
    this.channels.set(ch.channelId, ch);
    this.lichess.set(ch.channelId, lichess);
    log.debug('channel resolved', { lichess, input, channel_id: ch.channelId, channel_name: ch.name });
    return true;
  }

  // ---------- subscriptions ----------

  private async subscriptionLoop() {
    const removed = Object.keys(this.state.subs).filter(id => !this.channels.has(id));
    if (removed.length) subLog.info('unsubscribing channels removed from config', { count: removed.length });
    let kept = 0;
    for (const id of removed) {
      if (this.stopped) return;
      // keep a failed one so the next start tries again; it isn't renewed, so its lease runs out anyway
      if (!(await this.hub('unsubscribe', id))) {
        kept++;
        continue;
      }
      delete this.state.subs[id];
      this.store.dirty = true;
    }
    if (kept) subLog.warn('some unsubscribe requests failed; will retry on next start', { failed: kept, total: removed.length });
    while (!this.stopped) {
      try {
        const now = Date.now();
        const due: { id: string; reason: string }[] = [];
        for (const id of this.channels.keys()) {
          const s = this.state.subs[id];
          if (s?.requestedAt && now - s.requestedAt < VERIFY_TIMEOUT) continue; // awaiting verification
          if (s?.requestedAt) {
            // per channel at debug: when the hub stalls this is every channel; the summary below warns
            subLog.debug('hub never verified subscription; retrying', {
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
          (reasons.verify_timeout ? subLog.warn : subLog.info)('sending subscription requests', { count: due.length, reasons });
          const started = Date.now();
          let ok = 0;
          for (const { id, reason } of due) {
            if (this.stopped) return;
            if (await this.hub('subscribe', id, reason)) ok++;
            await Bun.sleep(SUBSCRIBE_GAP);
          }
          subLog.info('subscription requests sent', { count: due.length, accepted: ok, failed: due.length - ok, duration_ms: Date.now() - started });
        }
      } catch (e) {
        subLog.error('subscription loop error', errFields(e, { stack: true }));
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
        this.store.dirty = true;
      }
      return true;
    } catch (e) {
      this.counters.hub_errors++;
      subLog.warn('hub request failed', { mode, reason, ...this.chFields(channelId), duration_ms: Date.now() - started, ...errFields(e) });
      return false;
    }
  }

  // ---------- callback server ----------

  route = async (req: Request, url: URL): Promise<[Response, Fields]> => {
    if (req.method === 'GET') {
      const q = url.searchParams;
      const mode = q.get('hub.mode');
      const topic = q.get('hub.topic');
      const channelId = channelFromTopic(topic);
      const challenge = q.get('hub.challenge') ?? '';
      const f = { hub_mode: mode, ...(channelId ? this.chFields(channelId) : { topic }) };
      if (mode === 'subscribe' && channelId && this.channels.has(channelId)) {
        const given = Number(q.get('hub.lease_seconds'));
        // a missing or garbled lease would make renewAt NaN, and the channel would be resubscribed every pass
        const leaseS = Number.isFinite(given) && given > 0 ? given : this.cfg.leaseSeconds;
        if (leaseS !== given) subLog.warn('hub sent no usable lease; assuming the requested one', { ...f, hub_lease_seconds: q.get('hub.lease_seconds') });
        const now = Date.now();
        const renewAt = now + leaseS * 1000 * (0.6 + Math.random() * 0.25);
        const prev = this.state.subs[channelId];
        this.state.subs[channelId] = { leaseExpiresAt: now + leaseS * 1000, renewAt };
        this.store.dirty = true;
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
        else if (this.seen.has(e.videoId) && !this.state.tracked[e.videoId]) {
          // maybe a broadcast that looked like a plain video when first looked up, and now goes live
          const r = this.state.relook[e.videoId];
          action = r?.pushedAt !== undefined ? 'relook_already_queued' : 'relook_queued';
          if (r) r.pushedAt ??= Date.now();
          else this.state.relook[e.videoId] = { firstAt: Date.now(), n: RELOOK_AFTER.length, pushedAt: Date.now() };
          this.store.dirty = true;
        } else {
          const queuedBefore = this.pending.get(e.videoId);
          action = queuedBefore ? 'already_queued' : 'queued';
          // a push says this video changed just now: it isn't initial, whatever queued it before
          this.pending.set(e.videoId, { initial: false, via: 'push', queuedAt: queuedBefore?.via === 'push' ? queuedBefore.queuedAt : Date.now() });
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
  };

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
            this.pending.set(v, { initial, via: 'sweep', queuedAt: Date.now() });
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
    this.store.dirty = true;
    sweepLog.info('startup sweep finished', { channels: ids.length, failed, videos_queued: queued, duration_ms: Date.now() - started });
  }

  // ---------- batched video checks ----------

  private async flush() {
    if (this.flushing) return;
    if (Date.now() < this.apiPausedUntil) return;
    const now = Date.now();
    // due checks of tracked streams first, so a large backlog (e.g. the first sweep) never delays them
    const batch = new Map<string, Lookup>();
    for (const [id, at] of this.nextCheck)
      if (at <= now) batch.set(id, this.pending.get(id) ?? { initial: false, via: 'recheck', queuedAt: at });
    const due = batch.size;
    for (const [id, lookup] of this.pending) {
      if (batch.size >= MAX_PER_FLUSH) break;
      if (!batch.has(id)) batch.set(id, lookup);
    }
    this.addRelooks(batch, now);
    if (!batch.size) return;
    const early = this.addEarlyChecks(batch, now);

    this.flushing = true;
    const started = Date.now();
    const unitsBefore = this.api.unitsToday;
    // dequeue before the lookup: a push that arrives while it runs queues the video again, since
    // the result may predate the change the push announced
    const taken = new Map<string, Lookup>();
    for (const [id, lookup] of batch) if (this.pending.delete(id)) taken.set(id, lookup);
    let looked = false;
    try {
      const found = await this.api.videos([...batch.keys()]);
      looked = true;
      this.counters.video_lookups += batch.size;
      let missing = 0;
      for (const [id, lookup] of batch) {
        const info = found.get(id);
        try {
          if (info) await this.observe(info, lookup);
          else if (this.state.tracked[id]) {
            missing++;
            await this.vanished(id, lookup);
          } else {
            // not marked seen: a video can be pushed before the API shows it, or be private now and
            // public later, and a later push for it must still be looked up
            missing++;
            checkLog.debug('video not found (private, deleted or not public yet)', { video_id: id, detected_via: lookup.via });
          }
        } finally {
          if (lookup.via === 'relook') this.relooked(id);
        }
      }
      checkLog.debug('batch checked', {
        videos: batch.size,
        due_checks: due,
        early_checks: early,
        new_lookups: batch.size - due - early,
        missing,
        backlog: this.pending.size,
        api_units: this.api.unitsToday - unitsBefore,
        units_today: this.api.unitsToday,
        duration_ms: Date.now() - started,
      });
      this.checkQuota();
      this.lookupFailures = 0;
      // saved with the next write; not worth one of its own
      this.state.quota = this.api.quota;
    } catch (e) {
      if (looked) {
        checkLog.error('handling checked videos failed', { videos: batch.size, ...errFields(e, { stack: true }) });
        return;
      }
      for (const [id, lookup] of taken) if (!this.pending.has(id)) this.pending.set(id, lookup);
      this.counters.api_errors++;
      if (e instanceof ApiError && e.quotaExceeded) {
        // nothing will work until the quota resets; a minute after, in case clocks differ
        this.apiPausedUntil = Date.now() + msUntilQuotaReset() + 60_000;
        checkLog.error('API quota exceeded; pausing video checks', {
          paused_until: new Date(this.apiPausedUntil).toISOString(),
          units_today: this.api.unitsToday,
          backlog: this.pending.size,
          ...errFields(e),
        });
      } else {
        // back off (2 s, 4 s … 5 min) rather than retrying every second while the API is down
        const backoff = Math.min(2000 * 2 ** this.lookupFailures++, 5 * 60_000);
        this.apiPausedUntil = Date.now() + backoff;
        checkLog.error('video check failed; will retry', {
          videos: batch.size,
          duration_ms: Date.now() - started,
          retry_in_ms: backoff,
          consecutive_failures: this.lookupFailures,
          ...errFields(e),
        });
      }
    } finally {
      this.flushing = false;
    }
  }

  /**
   * Adds the relooks that are due: into the spare places of the calls the batch makes anyway, or,
   * with nothing else to look up, in a call of their own once 50 are due or the oldest has waited
   * RELOOK_MAX_WAIT.
   */
  private addRelooks(batch: Map<string, Lookup>, now: number) {
    const due: [string, number][] = [];
    for (const [id, r] of Object.entries(this.state.relook)) {
      const at = r.pushedAt ?? r.firstAt + (RELOOK_AFTER[r.n] ?? Infinity);
      if (at <= now && !batch.has(id)) due.push([id, at]);
    }
    if (!due.length) return;
    due.sort((a, b) => a[1] - b[1]);
    let room: number;
    if (batch.size) room = Math.ceil(batch.size / BATCH) * BATCH - batch.size;
    else if (due.length >= BATCH || now - due[0]![1] >= RELOOK_MAX_WAIT) room = MAX_PER_FLUSH;
    else return;
    for (const [id, at] of due.slice(0, room)) batch.set(id, { initial: false, via: 'relook', queuedAt: at });
  }

  /**
   * Fills the places left in the batch's last call with tracked streams not yet due, soonest first.
   * A call costs 1 unit for 1 id or 50, so these checks are free. Each resets its stream's timer to
   * this call, so streams fall into step and later checks share calls rather than each making one.
   * Returns how many were added.
   */
  private addEarlyChecks(batch: Map<string, Lookup>, now: number): number {
    const room = Math.ceil(batch.size / BATCH) * BATCH - batch.size;
    if (!room) return 0;
    const next = [...this.nextCheck].filter(([id]) => !batch.has(id)).sort((a, b) => a[1] - b[1]);
    for (const [id] of next.slice(0, room)) batch.set(id, { initial: false, via: 'recheck', queuedAt: now });
    return Math.min(room, next.length);
  }

  /** After a relook: schedule the next one, or stop once the video is tracked or none are left. */
  private relooked(id: string) {
    const r = this.state.relook[id];
    if (!r) return;
    this.counters.relooks++;
    // a look for a push leaves the timed ones as they were
    if (r.pushedAt !== undefined) delete r.pushedAt;
    else r.n++;
    if (this.state.tracked[id] || r.n >= RELOOK_AFTER.length) delete this.state.relook[id];
    this.store.dirty = true;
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
    if (!t) {
      this.nextCheck.delete(videoId);
      this.lastPhase.delete(videoId);
      return;
    }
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
      } else if (until > -FAST_AFTER_START) {
        delay = this.cfg.upcomingFastInterval * 1000; // streams often start a little late
        phase = 'upcoming_fast';
      } else if (until > -LATE_UNTIL) {
        delay = Math.max(LATE_INTERVAL, this.cfg.upcomingFastInterval * 1000);
        phase = 'upcoming_late';
      } else {
        // the go-live push still announces it at once; these checks only back that up
        delay = until > -OVERDUE_SLOWER_AFTER ? OVERDUE_INTERVAL : OVERDUE_SLOW_INTERVAL;
        phase = until > -OVERDUE_SLOWER_AFTER ? 'upcoming_overdue' : 'upcoming_overdue_slow';
      }
    }
    const prev = this.nextCheck.get(videoId);
    this.nextCheck.set(videoId, now + delay);
    if (prev === undefined || (this.lastPhase.get(videoId) ?? '') !== phase) {
      checkLog.debug('check schedule changed', { ...this.chFields(t.channelId), video_id: videoId, phase, interval_s: Math.round(delay / 1000), scheduled_start: t.scheduledStart });
      this.lastPhase.set(videoId, phase);
    }
  }

  // ---------- state transitions ----------

  private async observe(info: VideoInfo, lookup: Lookup) {
    const { initial } = lookup;
    const lx = lookupFields(lookup);
    this.refreshName(info.channelId, info.channelName);
    const prev = this.state.tracked[info.videoId];
    // rechecks that find nothing new are most of all checks; log only first sightings and changes
    if (prev?.state !== info.state)
      checkLog.debug('video observed', {
        ...this.chFields(info.channelId),
        video_id: info.videoId,
        state: info.state,
        previous_state: prev?.state,
        initial,
        ...lx,
        scheduled_start: info.scheduledStart,
        actual_start: info.actualStart,
        actual_end: info.actualEnd,
      });

    if (!prev) {
      if (info.state === 'upcoming' && this.isStale(info, initial)) {
        // e.g. a broadcast created years ago that never ran but is still listed as upcoming
        this.counters.stale_upcoming_skipped++;
        checkLog.debug('ignored stale upcoming stream', { ...this.chFields(info.channelId), video_id: info.videoId, scheduled_start: info.scheduledStart, initial });
        this.markSeen(info.videoId);
      } else if (info.state === 'upcoming') {
        this.foundOnRelook(info, lookup);
        this.track(info, true);
        await this.emit('stream_scheduled', info, initial ? { initial } : {}, lx);
      } else if (info.state === 'live') {
        this.foundOnRelook(info, lookup);
        this.track(info, false);
        await this.emitLive(info, true, initial, lx);
      } else {
        // a relook finding the same plain video again isn't a new upload
        const known = this.seen.has(info.videoId);
        this.markSeen(info.videoId);
        if (info.state === 'video' && lookup.via === 'push' && !this.state.relook[info.videoId]) {
          this.state.relook[info.videoId] = { firstAt: Date.now(), n: 0 };
          this.store.dirty = true;
        }
        if (info.state === 'video' && !initial && !known) {
          if (isOldVideo(info))
            checkLog.debug('ignored old video (edited, not uploaded)', { ...this.chFields(info.channelId), video_id: info.videoId, published_at: info.publishedAt, ...lx });
          else if (this.cfg.logUploads) await this.emit('video_uploaded', info, {}, lx);
        }
      }
      return;
    }

    if (prev.state === 'upcoming' && info.state === 'upcoming') {
      if (info.scheduledStart && info.scheduledStart !== prev.scheduledStart) {
        const from = prev.scheduledStart;
        prev.scheduledStart = info.scheduledStart;
        this.store.dirty = true;
        await this.emit('stream_rescheduled', info, {}, { previous_scheduled_start: from, ...lx });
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
      this.store.dirty = true;
      await this.emitLive(info, !prev.wasScheduled, false, lx);
    } else if (prev.state === 'upcoming' && info.state === 'ended') {
      checkLog.warn('stream went live and ended between checks', { ...this.chFields(info.channelId), video_id: info.videoId, ...lx });
      await this.emitLive(info, false, false, lx);
      await this.finish(info, 'stream_ended', undefined, lx);
    } else if (prev.state === 'live' && info.state !== 'live') {
      await this.finish(info, 'stream_ended', undefined, lx);
    } else if (prev.state === 'upcoming' && info.state === 'video') {
      await this.finish(info, 'stream_canceled', 'converted_to_video', lx);
    }
    this.schedule(info.videoId);
  }

  private foundOnRelook(info: VideoInfo, lookup: Lookup) {
    const r = this.state.relook[info.videoId];
    if (lookup.via !== 'relook' || !r) return;
    this.counters.relook_streams_found++;
    checkLog.info('stream found on a second look', {
      ...this.chFields(info.channelId),
      video_id: info.videoId,
      state: info.state,
      relook_cause: r.pushedAt !== undefined ? 'push' : 'timer',
      first_lookup_ago_ms: Date.now() - r.firstAt,
    });
  }

  /**
   * An upcoming stream not worth tracking: its scheduled start is long past, or it has no scheduled
   * start and was found by the startup sweep rather than announced by a push.
   */
  private isStale(info: VideoInfo, initial: boolean): boolean {
    if (info.scheduledStart) return Date.now() - Date.parse(info.scheduledStart) > DROP_UPCOMING_AFTER;
    return initial;
  }

  /** scheduled start, or when tracking began if the stream has no scheduled start */
  private upcomingSince(t: Tracked): number {
    return t.scheduledStart ? Date.parse(t.scheduledStart) : (t.trackedAt ?? 0); // absent in older state files
  }

  private async vanished(videoId: string, lookup: Lookup) {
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
    await this.finish(info, t.state === 'live' ? 'stream_ended' : 'stream_canceled', 'deleted_or_private', lookupFields(lookup));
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
    this.store.dirty = true;
    checkLog.debug('tracking stream', { ...this.chFields(info.channelId), video_id: info.videoId, state: info.state });
    this.schedule(info.videoId);
  }

  private async finish(info: VideoInfo, type: EventType, cause?: string, logExtra: Fields = {}) {
    delete this.state.tracked[info.videoId];
    this.nextCheck.delete(info.videoId);
    this.lastPhase.delete(info.videoId);
    this.markSeen(info.videoId);
    await this.emit(type, info, {}, { cause, ...logExtra });
  }

  private async emitLive(info: VideoInfo, unscheduled: boolean, initial: boolean, logExtra: Fields) {
    if (initial) return this.emit('stream_live', info, { initial }, logExtra);
    const delay = info.actualStart ? Math.round((Date.now() - Date.parse(info.actualStart)) / 1000) : undefined;
    await this.emit('stream_live', info, { detectionDelay: delay }, logExtra, unscheduled);
  }

  /** `unscheduled` is only given for stream_live */
  private async emit(type: EventType, info: VideoInfo, extra: EventExtras = {}, logExtra: Fields = {}, unscheduled?: boolean) {
    this.counters.events++;
    await this.sink.emit(
      {
        type,
        platform: 'youtube',
        at: new Date().toISOString(),
        lichess: this.lichess.get(info.channelId),
        channelId: info.channelId,
        channelName: info.channelName || this.name(info.channelId),
        title: info.title,
        language: info.language,
        url: info.url,
        actualStart: info.actualStart,
        actualEnd: info.actualEnd,
        ...extra,
        youtube: { videoId: info.videoId, scheduledStart: info.scheduledStart, unscheduled },
      },
      logExtra,
    );
  }

  // ---------- stats ----------


  /** Gauges for /metrics. */
  metrics(): Gauge[] {
    const now = Date.now();
    const yt = { platform: 'youtube' };
    const tracked = Object.values(this.state.tracked);
    return [
      { name: 'channels', help: 'Channels watched.', samples: [[yt, this.channels.size]] },
      {
        name: 'subscriptions',
        help: 'Push subscriptions in effect (YouTube: verified leases not yet expired).',
        samples: [[yt, [...this.channels.keys()].filter(id => (this.state.subs[id]?.leaseExpiresAt ?? 0) > now).length]],
      },
      { name: 'subscriptions_expected', help: 'Push subscriptions there should be.', samples: [[yt, this.channels.size]] },
      { name: 'live_streams', help: 'Streams live now.', samples: [[yt, tracked.filter(t => t.state === 'live').length]] },
      { name: 'upcoming_streams', help: 'Scheduled streams not yet live.', samples: [[yt, tracked.filter(t => t.state === 'upcoming').length]] },
      { name: 'youtube_lookup_backlog', help: 'Videos waiting for a videos.list lookup.', samples: [[{}, this.pending.size]] },
      { name: 'youtube_api_units_today', help: 'YouTube Data API quota units used today (Pacific time).', samples: [[{}, this.api.unitsToday]] },
      { name: 'youtube_api_paused', help: '1 while lookups are paused, for a used-up quota or after API errors.', samples: [[{}, now < this.apiPausedUntil]] },
      { name: 'youtube_lookup_failures', help: 'Lookups that have failed in a row.', samples: [[{}, this.lookupFailures]] },
    ];
  }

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
      relooks_waiting: Object.keys(this.state.relook).length,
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
    // trim in chunks: shifting one id off a 50k array on every call is O(n) each time
    if (this.state.seen.length > SEEN_CAP + SEEN_TRIM)
      for (const old of this.state.seen.splice(0, this.state.seen.length - SEEN_CAP)) this.seen.delete(old);
    this.store.dirty = true;
  }

  /** Channel names are cached from the first lookup; videos carry the current one. */
  private refreshName(channelId: string, name: string | undefined) {
    const ch = this.channels.get(channelId);
    if (!ch || !name || ch.name === name) return;
    log.info('youtube channel renamed', { ...this.chFields(channelId), new_name: name });
    ch.name = name;
    for (const r of Object.values(this.state.resolved)) if (r.channelId === channelId) r.name = name;
    this.store.dirty = true;
  }

  private name(channelId: string) {
    return this.channels.get(channelId)?.name ?? channelId;
  }

  private chFields(channelId: string): Fields {
    return { lichess: this.lichess.get(channelId), channel_id: channelId, channel_name: this.channels.get(channelId)?.name };
  }

  /** Stops the timers, waits for a lookup in progress, and saves state; call on shutdown. */
  async stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    await this.flushRun;
    this.state.quota = this.api.quota;
    await this.store.save();
  }
}

/** Published too long ago to be a new upload. Without a publish date, assume it's new. */
function isOldVideo(info: VideoInfo): boolean {
  return info.publishedAt !== undefined && Date.now() - Date.parse(info.publishedAt) > UPLOAD_MAX_AGE;
}

/** How the change was found, and how long the lookup waited after the push, sweep or due time. */
function lookupFields(l: Lookup): Fields {
  return { detected_via: l.via, queue_ms: Date.now() - l.queuedAt };
}
