// Twitch Helix API client using an app access token (client credentials).
// Rate limit: 800 points/minute per app; every call here costs 1 point.

import { errFields, rootLog } from './log.ts';
import { ms, UA } from './util.ts';

const log = rootLog.child({ component: 'twitch_api' });

const HELIX = 'https://api.twitch.tv/helix';
const TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
const BATCH = 100;

export interface TwitchUser {
  id: string;
  login: string;
  name: string;
}

export interface TwitchStream {
  id: string;
  userId: string;
  login: string;
  name: string;
  title: string;
  category: string;
  /** e.g. "en"; "other" when the broadcaster picked none of Twitch's languages */
  language?: string;
  /** "live" for normal broadcasts */
  type: string;
  startedAt: string;
}

export interface Subscription {
  id: string;
  status: string;
  type: string;
  userId?: string;
  callback?: string;
}

export class TwitchApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`Twitch API ${status}: ${message}`);
  }
}

export class TwitchApi {
  /** total Helix calls since start */
  calls = 0;
  private token?: { value: string; expiresAt: number };
  private tokenRequest?: Promise<string>;
  /** don't send before this time (ms); set when the rate limit runs low */
  private holdUntil = 0;

  constructor(
    private clientId: string,
    private clientSecret: string,
  ) {}

  /** Fetches an app access token. Throws TwitchApiError if the credentials are rejected. */
  async auth(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value;
    this.tokenRequest ??= (async () => {
      const started = performance.now();
      try {
        let res: Response;
        try {
          // credentials go in the body, never the URL, so they can't end up in logs
          res = await fetch(TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
            body: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, grant_type: 'client_credentials' }),
            signal: AbortSignal.timeout(20_000),
          });
        } catch (e) {
          log.warn('token request failed', { duration_ms: ms(started), ...errFields(e) });
          throw e;
        }
        const body: any = await res.json().catch(() => ({}));
        if (!res.ok || !body.access_token) {
          log.warn('token request failed', { status: res.status, duration_ms: ms(started), message: body.message });
          throw new TwitchApiError(res.status, body.message ?? 'token request failed');
        }
        // renew well before expiry
        this.token = { value: body.access_token, expiresAt: Date.now() + Math.max(60, (body.expires_in ?? 3600) - 600) * 1000 };
        log.info('app access token obtained', { expires_in_s: body.expires_in, duration_ms: ms(started) });
        return this.token.value;
      } finally {
        this.tokenRequest = undefined;
      }
    })();
    return this.tokenRequest;
  }

  private async call(method: string, path: string, query: [string, string][] = [], body?: unknown, retried = false): Promise<any> {
    const url = new URL(`${HELIX}/${path}`);
    for (const [k, v] of query) url.searchParams.append(k, v);
    const wait = this.holdUntil - Date.now();
    if (wait > 0) {
      log.debug('waiting for rate limit reset', { wait_ms: wait });
      await Bun.sleep(wait);
    }
    const token = await this.auth();
    this.calls++;
    const started = performance.now();
    const endpoint = `${method} ${path}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          'Client-Id': this.clientId,
          Authorization: `Bearer ${token}`,
          'User-Agent': UA,
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      log.warn('api request failed', { endpoint, duration_ms: ms(started), ...errFields(e) });
      throw e;
    }

    const remaining = Number(res.headers.get('ratelimit-remaining'));
    const reset = Number(res.headers.get('ratelimit-reset')) * 1000;
    if (res.headers.has('ratelimit-remaining') && remaining < 20 && reset > Date.now()) this.holdUntil = reset + 250;

    if (res.status === 401 && !retried) {
      log.info('access token rejected; renewing', { endpoint });
      this.token = undefined;
      return this.call(method, path, query, body, true);
    }
    if (res.status === 429 && !retried) {
      this.holdUntil = Math.max(this.holdUntil, reset > Date.now() ? reset + 250 : Date.now() + 5000);
      log.warn('rate limited; retrying after reset', { endpoint, wait_ms: this.holdUntil - Date.now() });
      return this.call(method, path, query, body, true);
    }
    const json: any = res.status === 204 ? {} : await res.json().catch(() => ({}));
    const f = { endpoint, status: res.status, duration_ms: ms(started), ratelimit_remaining: Number.isNaN(remaining) ? undefined : remaining };
    if (!res.ok) {
      log.warn('api request error', { ...f, message: json.message });
      throw new TwitchApiError(res.status, json.message ?? res.statusText);
    }
    log.debug('api request', { ...f, items: Array.isArray(json.data) ? json.data.length : undefined });
    return json;
  }

  /** Looks up users by id and/or login, 100 per call. */
  async users(ids: string[], logins: string[] = []): Promise<TwitchUser[]> {
    const params: [string, string][] = [...ids.map(id => ['id', id] as [string, string]), ...logins.map(l => ['login', l] as [string, string])];
    const out: TwitchUser[] = [];
    for (let i = 0; i < params.length; i += BATCH) {
      const json = await this.call('GET', 'users', params.slice(i, i + BATCH));
      for (const u of json.data ?? []) out.push({ id: u.id, login: u.login, name: u.display_name || u.login });
    }
    return out;
  }

  /** Current live streams of these users, 100 per call. */
  async streams(userIds: string[]): Promise<TwitchStream[]> {
    const out: TwitchStream[] = [];
    for (let i = 0; i < userIds.length; i += BATCH) {
      const batch = userIds.slice(i, i + BATCH);
      const json = await this.call('GET', 'streams', [['first', '100'], ...batch.map(id => ['user_id', id] as [string, string])]);
      for (const s of json.data ?? [])
        out.push({
          id: s.id,
          userId: s.user_id,
          login: s.user_login,
          name: s.user_name || s.user_login,
          title: s.title ?? '',
          category: s.game_name ?? '',
          language: s.language || undefined,
          type: s.type,
          startedAt: s.started_at,
        });
    }
    return out;
  }

  /** A channel's current title, category and language; available even before the stream shows up in `streams`. */
  async channel(userId: string): Promise<{ title: string; category: string; language?: string } | undefined> {
    const json = await this.call('GET', 'channels', [['broadcaster_id', userId]]);
    const c = json.data?.[0];
    return c ? { title: c.title ?? '', category: c.game_name ?? '', language: c.broadcaster_language || undefined } : undefined;
  }

  /** Every EventSub subscription of this app (all callbacks, including other services using the same app). */
  async subscriptions(): Promise<{ subs: Subscription[]; totalCost?: number; maxTotalCost?: number }> {
    const subs: Subscription[] = [];
    let after: string | undefined;
    let totalCost: number | undefined;
    let maxTotalCost: number | undefined;
    do {
      const json = await this.call('GET', 'eventsub/subscriptions', after ? [['after', after]] : []);
      for (const s of json.data ?? []) subs.push(toSub(s));
      totalCost = json.total_cost;
      maxTotalCost = json.max_total_cost;
      after = json.pagination?.cursor || undefined;
    } while (after);
    return { subs, totalCost, maxTotalCost };
  }

  async subscribe(type: string, userId: string, callback: string, secret: string): Promise<{ sub: Subscription; totalCost?: number; maxTotalCost?: number }> {
    const json = await this.call('POST', 'eventsub/subscriptions', [], {
      type,
      version: '1',
      condition: { broadcaster_user_id: userId },
      transport: { method: 'webhook', callback, secret },
    });
    return { sub: toSub(json.data[0]), totalCost: json.total_cost, maxTotalCost: json.max_total_cost };
  }

  /** Deletes a subscription; a missing one counts as deleted. */
  async unsubscribe(id: string): Promise<void> {
    try {
      await this.call('DELETE', 'eventsub/subscriptions', [['id', id]]);
    } catch (e) {
      if (!(e instanceof TwitchApiError && e.status === 404)) throw e;
    }
  }
}

function toSub(s: any): Subscription {
  return { id: s.id, status: s.status, type: s.type, userId: s.condition?.broadcaster_user_id, callback: s.transport?.callback };
}
