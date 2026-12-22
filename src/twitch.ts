// Twitch monitor: EventSub webhooks (stream.online / stream.offline) for instant go-live and end
// detection, plus a periodic check of every channel's live status to catch missed notifications.
//
// Only subscriptions this monitor created (recorded in its state file) or that point at its own
// callback URL are ever changed or deleted, so sharing a Twitch app with another service is safe.

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { TwitchEntry } from './channels.ts';
import { StateFile } from './state.ts';
import { countBy, signingSecret } from './util.ts';
import { TwitchApi, TwitchApiError, type Subscription, type TwitchStream } from './twitch-api.ts';
import { errFields, rootLog, type Fields } from './log.ts';
import type { Config } from './config.ts';
import type { EventExtras, EventSink } from './events.ts';
import type { Gauge } from './metrics.ts';

const TYPES = ['stream.online', 'stream.offline'];
/** subscription statuses that will deliver (or are about to) */
const HEALTHY = new Set(['enabled', 'webhook_callback_verification_pending']);
/** EventSub messages older than this are rejected (replay protection, per Twitch's guidance) */
const MAX_MESSAGE_AGE = 10 * 60_000;
/** Get Streams can lag a notification by a minute or two; don't contradict fresh notifications */
const SYNC_GRACE = 3 * 60_000;

const log = rootLog.child({ component: 'twitch' });
const subLog = rootLog.child({ component: 'eventsub' });

interface LiveStream {
  streamId: string;
  title: string;
  category: string;
  language?: string;
  startedAt: string;
  /** when this monitor learned of it (ms) */
  detectedAt: number;
}

interface TwitchState {
  secret?: string;
  /** user id -> last known login and display name */
  users: Record<string, { login: string; name: string }>;
  /** subscriptions this monitor created; the only ones it will ever delete */
  subs: Record<string, { userId: string; type: string; callback: string }>;
  /** user id -> current stream */
  live: Record<string, LiveStream>;
  /** users whose live status has been checked once, so later go-lives aren't marked initial */
  checked: string[];
}

const zeroCounters = () => ({
  notifications: 0,
  notifications_rejected: 0,
  verifications: 0,
  revocations: 0,
  events: 0,
});

export class TwitchMonitor {
  readonly api: TwitchApi;
  readonly callback: string;
  readonly path: string;
  private secret = '';
  private store: StateFile<TwitchState>;
  /** configured channels: user id -> names */
  private channels = new Map<string, { login: string; name: string; lichess: string }>();
  private recentlyEnded = new Map<string, number>();
  /** user id -> stream_live being sent for a stream.online (title lookup in progress) */
  private announcing = new Map<string, Promise<void>>();
  private seenMessages = new Map<string, number>();
  private resyncTimer?: ReturnType<typeof setTimeout>;
  private counters = zeroCounters();
  private startedAt = Date.now();
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopped = false;
  private syncing = false;

  constructor(
    private cfg: Config,
    private entries: TwitchEntry[],
    private sink: EventSink,
  ) {
    this.api = new TwitchApi(cfg.twitchClientId ?? '', cfg.twitchClientSecret ?? '');
    this.callback = twitchCallback(cfg);
    this.path = new URL(this.callback).pathname;
    this.store = new StateFile<TwitchState>(cfg.twitchStateFile, { users: {}, subs: {}, live: {}, checked: [] });
  }

  private get state() {
    return this.store.data;
  }

  /** Loads state and resolves channels. Call before the callback server starts. */
  async init() {
    log.info('starting', {
      callback: this.callback,
      sync_interval_s: this.cfg.twitchSyncInterval,
      state_file: this.cfg.twitchStateFile,
    });
    if (await this.store.load())
      log.info('state loaded', {
        file: this.store.file,
        subscriptions: Object.keys(this.state.subs).length,
        live: Object.keys(this.state.live).length,
      });
    const { secret, generated } = signingSecret(this.cfg.twitchSecret, this.state.secret);
    if (secret.length < 10 || secret.length > 100) throw new Error('TWITCH_SECRET must be 10–100 characters');
    if (generated) log.info('generated a new EventSub signing secret');
    this.secret = this.state.secret = secret;

    await this.api.auth();
    await this.resolveChannels();
    if (!this.channels.size) throw new Error('no Twitch channels could be resolved');
  }

  /** Syncs subscriptions and live status. Call once the callback server is up. */
  run() {
    this.timers.push(this.store.autosave(), setInterval(() => this.pruneMemory(), 60_000));
    if (this.cfg.statsInterval > 0) this.timers.push(setInterval(() => this.logStats(), this.cfg.statsInterval * 1000));
    this.syncSubscriptionsSafely();
    this.syncLive(true).catch(e => log.error('live status check failed', errFields(e)));
    if (this.cfg.twitchSyncInterval > 0)
      this.timers.push(
        setInterval(() => this.syncLive(false).catch(e => log.error('live status check failed', errFields(e))), this.cfg.twitchSyncInterval * 1000),
      );
  }

  /** Stops the timers, waits for go-lives being sent, and saves state; call on shutdown. */
  async stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    clearTimeout(this.resyncTimer);
    await Promise.allSettled(this.announcing.values());
    await this.store.save();
  }

  // ---------- channels ----------

  private async resolveChannels() {
    const started = Date.now();
    const entries = this.entries;
    const ids = [...new Set(entries.flatMap(e => (e.userId ? [e.userId] : [])))];
    const logins = [...new Set(entries.flatMap(e => (e.login ? [e.login] : [])))];

    let byId = new Map<string, { login: string; name: string }>();
    const byLogin = new Map<string, string>();
    try {
      for (const u of await this.api.users(ids, logins)) {
        byId.set(u.id, { login: u.login, name: u.name });
        byLogin.set(u.login.toLowerCase(), u.id);
      }
    } catch (e) {
      // fall back to names from the last run so a Twitch hiccup doesn't stop monitoring
      log.error('looking up Twitch users failed; using cached names', errFields(e));
      byId = new Map(Object.entries(this.state.users));
      for (const [id, u] of byId) byLogin.set(u.login.toLowerCase(), id);
    }

    let failed = 0;
    let duplicates = 0;
    for (const e of entries) {
      const userId = e.userId ?? byLogin.get(e.login!);
      const user = userId && byId.get(userId);
      if (!userId || !user) {
        failed++;
        log.warn('twitch channel not found', { lichess: e.lichess, input: e.channel });
        continue;
      }
      const owner = this.channels.get(userId);
      if (owner) {
        if (owner.lichess.toLowerCase() !== e.lichess.toLowerCase()) {
          duplicates++;
          log.debug('channel listed for more than one lichess user; keeping the first', { ...this.chFields(userId), also_listed_for: e.lichess });
        }
        continue;
      }
      this.channels.set(userId, { ...user, lichess: e.lichess });
      this.state.users[userId] = user;
      this.store.dirty = true;
    }
    log.info('channels resolved', { channels: this.channels.size, failed, duplicate_channels: duplicates || undefined, duration_ms: Date.now() - started });
  }

  // ---------- subscriptions ----------

  private syncSubscriptionsSafely() {
    this.syncSubscriptions().catch(e => {
      subLog.error('syncing subscriptions failed; retrying in 5 minutes', errFields(e));
      this.scheduleResync(5 * 60_000);
    });
  }

  private scheduleResync(delay: number) {
    if (this.resyncTimer || this.stopped) return;
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = undefined;
      this.syncSubscriptionsSafely();
    }, delay);
  }

  private async syncSubscriptions() {
    const started = Date.now();
    const { subs, totalCost, maxTotalCost } = await this.api.subscriptions();
    const remote = new Set(subs.map(s => s.id));
    for (const id of Object.keys(this.state.subs)) if (!remote.has(id)) delete this.state.subs[id];

    const mine = subs.filter(s => this.state.subs[s.id] || s.callback === this.callback);
    const keep = new Map<string, Subscription>();
    const toDelete: Subscription[] = [];
    for (const s of mine) {
      const key = `${s.userId}:${s.type}`;
      const wanted = s.userId && this.channels.has(s.userId) && TYPES.includes(s.type);
      if (wanted && s.callback === this.callback && HEALTHY.has(s.status) && !keep.has(key)) {
        keep.set(key, s);
        this.state.subs[s.id] = { userId: s.userId!, type: s.type, callback: this.callback };
      } else toDelete.push(s);
    }
    const toCreate = [...this.channels.keys()].flatMap(userId => TYPES.filter(t => !keep.has(`${userId}:${t}`)).map(type => ({ userId, type })));

    subLog.info('syncing subscriptions', {
      app_subscriptions: subs.length,
      ours: mine.length,
      keeping: keep.size,
      deleting: toDelete.length,
      creating: toCreate.length,
      delete_reasons: countBy(toDelete.map(s => deleteReason(s, this))),
      total_cost: totalCost,
      max_total_cost: maxTotalCost,
    });
    if (maxTotalCost !== undefined && totalCost !== undefined && totalCost - toDelete.length + toCreate.length > maxTotalCost)
      subLog.warn('subscriptions needed exceed the app\'s EventSub cost limit; some channels will not be subscribed', {
        needed: totalCost - toDelete.length + toCreate.length,
        max_total_cost: maxTotalCost,
      });

    let deleted = 0;
    for (const s of toDelete) {
      try {
        await this.api.unsubscribe(s.id);
        delete this.state.subs[s.id];
        this.store.dirty = true;
        deleted++;
      } catch (e) {
        subLog.warn('deleting subscription failed', { subscription_id: s.id, type: s.type, ...this.chFields(s.userId ?? ''), ...errFields(e) });
      }
    }

    let created = 0;
    let failed = 0;
    for (const [i, { userId, type }] of toCreate.entries()) {
      try {
        const { sub } = await this.api.subscribe(type, userId, this.callback, this.secret);
        this.state.subs[sub.id] = { userId, type, callback: this.callback };
        this.store.dirty = true;
        created++;
        subLog.debug('subscription created', { subscription_id: sub.id, type, status: sub.status, ...this.chFields(userId) });
      } catch (e) {
        failed++;
        subLog.warn('creating subscription failed', { type, ...this.chFields(userId), ...errFields(e) });
        if (e instanceof TwitchApiError && (e.status === 401 || e.status === 403)) throw e;
        if (e instanceof TwitchApiError && e.status === 429) {
          subLog.error('stopping: the app is at its EventSub limit', { remaining: toCreate.length - i - 1 });
          break;
        }
      }
      if ((i + 1) % 200 === 0) subLog.info('subscription progress', { done: i + 1, total: toCreate.length, failed });
    }
    await this.store.save();
    subLog.info('subscriptions synced', { created, deleted, failed, duration_ms: Date.now() - started });
    if (failed) this.scheduleResync(10 * 60_000);
  }

  // ---------- callback ----------

  route = async (req: Request, _url: URL): Promise<[Response, Fields]> => {
    if (req.method !== 'POST') return [new Response('method not allowed', { status: 405 }), {}];
    const body = await req.text();
    const h = (n: string) => req.headers.get(`twitch-eventsub-message-${n}`);
    const id = h('id');
    const timestamp = h('timestamp');
    const signature = h('signature');
    const type = h('type');
    if (!id || !timestamp || !signature || !type) return [new Response('missing EventSub headers', { status: 400 }), {}];

    if (!this.validSignature(id, timestamp, body, signature)) {
      this.counters.notifications_rejected++;
      subLog.warn('rejected EventSub message with invalid signature', { message_type: type, bytes: body.length });
      return [new Response('invalid signature', { status: 403 }), { signature_valid: false }];
    }
    const age = Date.now() - Date.parse(timestamp);
    if (!(age < MAX_MESSAGE_AGE)) {
      subLog.warn('rejected stale EventSub message', { message_type: type, age_s: Math.round(age / 1000) });
      return [new Response('stale', { status: 403 }), { message_type: type }];
    }
    if (this.seenMessages.has(id)) {
      subLog.debug('ignored duplicate EventSub message', { message_id: id, message_type: type });
      return [new Response(null, { status: 204 }), { message_type: type, duplicate: true }];
    }
    let msg: any;
    try {
      msg = JSON.parse(body);
    } catch (e) {
      subLog.warn('EventSub message is not valid JSON', { message_id: id, message_type: type, bytes: body.length, ...errFields(e) });
      return [new Response('invalid JSON', { status: 400 }), { message_type: type }];
    }
    // only once it parses: Twitch resends a failed message with the same id
    this.seenMessages.set(id, Date.now());
    const sub = msg.subscription ?? {};
    const userId: string | undefined = sub.condition?.broadcaster_user_id;
    const f = { message_type: type, subscription_id: sub.id, subscription_type: sub.type, ...this.chFields(userId ?? '') };

    if (type === 'webhook_callback_verification') {
      if (!userId || !this.channels.has(userId) || !TYPES.includes(sub.type)) {
        subLog.warn('refused verification for a subscription we do not want', f);
        return [new Response('unwanted subscription', { status: 403 }), f];
      }
      this.state.subs[sub.id] = { userId, type: sub.type, callback: this.callback };
      this.store.dirty = true;
      this.counters.verifications++;
      subLog.info('subscription verified', f);
      return [new Response(msg.challenge, { headers: { 'Content-Type': 'text/plain' } }), f];
    }

    if (type === 'revocation') {
      this.counters.revocations++;
      delete this.state.subs[sub.id];
      this.store.dirty = true;
      subLog.warn('subscription revoked by Twitch', { ...f, status: sub.status });
      // Twitch gives up after repeated delivery failures; recreate once things settle
      if (sub.status === 'notification_failures_exceeded' && userId && this.channels.has(userId)) this.scheduleResync(60_000);
      return [new Response(null, { status: 204 }), f];
    }

    if (type === 'notification') {
      this.counters.notifications++;
      // acknowledge right away; Twitch counts slow responses as failures
      this.onNotification(sub.type, msg.event ?? {}).catch(e => log.error('handling notification failed', { ...f, ...errFields(e, { stack: true }) }));
      return [new Response(null, { status: 204 }), f];
    }

    subLog.warn('unknown EventSub message type', f);
    return [new Response(null, { status: 204 }), f];
  };

  private validSignature(id: string, timestamp: string, body: string, header: string): boolean {
    const expected = Buffer.from('sha256=' + createHmac('sha256', this.secret).update(id + timestamp + body).digest('hex'));
    const given = Buffer.from(header.toLowerCase());
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private async onNotification(type: string, ev: any) {
    const userId: string = ev.broadcaster_user_id;
    if (!this.channels.has(userId)) return log.debug('notification for unwatched channel', { user_id: userId, type });
    this.updateNames(userId, ev.broadcaster_user_login, ev.broadcaster_user_name);

    if (type === 'stream.offline') return this.endStream(userId, 'notification');
    if (type !== 'stream.online') return;
    if (ev.type && ev.type !== 'live') return log.debug('ignored non-live stream', { ...this.chFields(userId), stream_type: ev.type });

    const prev = this.state.live[userId];
    if (prev?.streamId === ev.id) return log.debug('already knew stream was live', { ...this.chFields(userId), stream_id: ev.id });
    if (prev) await this.endStream(userId, 'replaced_by_new_stream');

    const live: LiveStream = { streamId: ev.id, title: '', category: '', startedAt: ev.started_at, detectedAt: Date.now() };
    this.state.live[userId] = live;
    this.store.dirty = true;
    const announce = (async () => {
      // stream.online carries no title; the channel endpoint has it immediately
      try {
        const info = await this.api.channel(userId);
        if (info) Object.assign(live, info);
      } catch (e) {
        log.warn('fetching stream title failed; reporting without it', { ...this.chFields(userId), ...errFields(e) });
      }
      await this.emitLive(userId, live, false, 'notification');
    })();
    // an offline that arrives meanwhile waits for this, so stream_ended never comes before stream_live
    this.announcing.set(userId, announce);
    try {
      await announce;
    } finally {
      if (this.announcing.get(userId) === announce) this.announcing.delete(userId);
    }
  }

  // ---------- live status sync ----------

  private async syncLive(startup: boolean) {
    // a slow check (rate-limit waits, many channels) mustn't overlap the next one
    if (this.syncing) return log.warn('previous live status check still running; skipping this one');
    this.syncing = true;
    try {
      await this.syncLiveOnce(startup);
    } finally {
      this.syncing = false;
    }
  }

  private async syncLiveOnce(startup: boolean) {
    const started = Date.now();
    const ids = [...this.channels.keys()];
    const streams = (await this.api.streams(ids)).filter(s => s.type === 'live');
    const checked = new Set(this.state.checked);
    const current = new Map(streams.map(s => [s.userId, s]));
    let wentLive = 0;
    let ended = 0;

    for (const s of streams) {
      if (!this.channels.has(s.userId) || this.recentlyEnded.has(s.id)) continue;
      this.updateNames(s.userId, s.login, s.name);
      const prev = this.state.live[s.userId];
      if (prev?.streamId === s.id) {
        await this.updateStream(s.userId, prev, s);
        continue;
      }
      if (prev) {
        await this.endStream(s.userId, 'replaced_by_new_stream');
        ended++;
      }
      const live: LiveStream = { streamId: s.id, title: s.title, category: s.category, language: s.language, startedAt: s.startedAt, detectedAt: Date.now() };
      this.state.live[s.userId] = live;
      this.store.dirty = true;
      wentLive++;
      await this.emitLive(s.userId, live, !checked.has(s.userId), 'sync');
    }
    for (const [userId, live] of Object.entries(this.state.live)) {
      if (!this.channels.has(userId)) {
        delete this.state.live[userId];
        this.store.dirty = true;
      } else if (!current.has(userId) && Date.now() - live.detectedAt > SYNC_GRACE) {
        await this.endStream(userId, 'not_live_in_sync');
        ended++;
      }
    }
    this.state.checked = ids;
    this.store.dirty = true;
    (startup || wentLive || ended ? log.info : log.debug)('live status checked', {
      channels: ids.length,
      live: Object.keys(this.state.live).length,
      went_live: wentLive,
      ended,
      startup,
      duration_ms: Date.now() - started,
    });
  }

  // ---------- events ----------

  /** Reports a live stream's new title, category or language. */
  private async updateStream(userId: string, live: LiveStream, s: TwitchStream) {
    // its stream_live is still being sent; the next check compares again
    if (this.announcing.has(userId)) return;
    // Get Streams can still have the details from before the go-live; only trust it early on if we have none
    if (live.title && Date.now() - live.detectedAt <= SYNC_GRACE) return;
    const now = { title: s.title, category: s.category, language: s.language };
    const changed = (['title', 'category', 'language'] as const).filter(k => (live[k] || undefined) !== (now[k] || undefined));
    if (!changed.length) return;
    const previous = { ...live };
    Object.assign(live, now);
    this.store.dirty = true;
    await this.emit('stream_updated', userId, live, {}, {
      changed,
      ...Object.fromEntries(changed.map(k => [`previous_${k}`, previous[k]])),
      detected_via: 'sync',
    });
  }

  private async endStream(userId: string, cause: string) {
    const announcing = this.announcing.get(userId);
    if (announcing) await announcing.catch(() => {}); // its failure is logged where it runs
    const live = this.state.live[userId];
    if (!live) return log.debug('offline for a stream we did not know was live', { ...this.chFields(userId), cause });
    delete this.state.live[userId];
    this.recentlyEnded.set(live.streamId, Date.now());
    this.store.dirty = true;
    await this.emit('stream_ended', userId, live, { actualEnd: new Date().toISOString() }, { cause });
  }

  /** `live` is passed in, not read from state: the stream may already have ended and been removed */
  private async emitLive(userId: string, live: LiveStream, initial: boolean, via: string) {
    if (initial) return this.emit('stream_live', userId, live, { initial }, { detected_via: via });
    const delay = Math.round((Date.now() - Date.parse(live.startedAt)) / 1000);
    await this.emit('stream_live', userId, live, { detectionDelay: Number.isFinite(delay) ? delay : undefined }, { detected_via: via });
  }

  private async emit(type: 'stream_live' | 'stream_updated' | 'stream_ended', userId: string, live: LiveStream, extra: EventExtras, logExtra: Fields) {
    const ch = this.channels.get(userId)!;
    this.counters.events++;
    await this.sink.emit(
      {
        type,
        platform: 'twitch',
        at: new Date().toISOString(),
        lichess: ch.lichess,
        channelId: userId,
        channelName: ch.name,
        title: live.title,
        language: live.language,
        url: `https://www.twitch.tv/${ch.login}`,
        actualStart: live.startedAt,
        ...extra,
        twitch: { login: ch.login, streamId: live.streamId, category: live.category || undefined },
      },
      logExtra,
    );
  }

  // ---------- helpers ----------

  private updateNames(userId: string, login?: string, name?: string) {
    const ch = this.channels.get(userId);
    if (!ch || !login || (ch.login === login && ch.name === (name || login))) return;
    log.info('twitch channel renamed', { ...this.chFields(userId), new_login: login, new_name: name || login });
    ch.login = login;
    ch.name = name || login;
    this.state.users[userId] = { login: ch.login, name: ch.name };
    this.store.dirty = true;
  }

  private chFields(userId: string): Fields {
    const ch = this.channels.get(userId);
    return { platform: 'twitch', lichess: ch?.lichess, channel_id: userId || undefined, channel_name: ch?.name, login: ch?.login };
  }

  private pruneMemory() {
    const now = Date.now();
    for (const [id, at] of this.seenMessages) if (now - at > MAX_MESSAGE_AGE) this.seenMessages.delete(id);
    for (const [id, at] of this.recentlyEnded) if (now - at > 30 * 60_000) this.recentlyEnded.delete(id);
  }

  /** Gauges for /metrics. */
  metrics(): Gauge[] {
    const tw = { platform: 'twitch' };
    return [
      { name: 'channels', help: 'Channels watched.', samples: [[tw, this.channels.size]] },
      {
        name: 'subscriptions',
        help: 'Push subscriptions in effect (Twitch: EventSub subscriptions held, online and offline per channel).',
        samples: [[tw, Object.keys(this.state.subs).length]],
      },
      { name: 'subscriptions_expected', help: 'Push subscriptions there should be.', samples: [[tw, this.channels.size * TYPES.length]] },
      { name: 'live_streams', help: 'Streams live now.', samples: [[tw, Object.keys(this.state.live).length]] },
    ];
  }

  private logStats() {
    const subs = Object.values(this.state.subs);
    log.info('stats', {
      uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
      interval_s: this.cfg.statsInterval,
      channels: this.channels.size,
      live: Object.keys(this.state.live).length,
      subscriptions: subs.length,
      subscriptions_expected: this.channels.size * TYPES.length,
      api_calls_total: this.api.calls,
      ...this.counters,
    });
    this.counters = zeroCounters();
  }
}

/** The EventSub callback URL: TWITCH_PUBLIC_URL, or /eventsub on PUBLIC_URL's host. */
export function twitchCallback(cfg: Pick<Config, 'publicUrl' | 'twitchPublicUrl'>): string {
  return cfg.twitchPublicUrl || new URL('/eventsub', cfg.publicUrl).toString();
}

function deleteReason(s: Subscription, m: TwitchMonitor): string {
  if (s.callback !== m.callback) return 'old_callback_url';
  if (!HEALTHY.has(s.status)) return s.status;
  return 'channel_removed_or_duplicate';
}
