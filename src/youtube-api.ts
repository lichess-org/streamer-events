// YouTube Data API v3 client. Every request costs 1 quota unit (default quota: 10,000/day).

import { errFields, rootLog } from './log.ts';
import { ms, UA } from './util.ts';

const log = rootLog.child({ component: 'youtube_api' });

const BASE = 'https://www.googleapis.com/youtube/v3';
export const BATCH = 50;

export type VideoState = 'live' | 'upcoming' | 'ended' | 'video';

export interface VideoInfo {
  videoId: string;
  channelId: string;
  channelName: string;
  title: string;
  /** defaultAudioLanguage, else defaultLanguage; often unset */
  language?: string;
  state: VideoState;
  /** when the video became public (for one that was private first, when that changed) */
  publishedAt?: string;
  scheduledStart?: string;
  actualStart?: string;
  actualEnd?: string;
  url: string;
}

export interface ChannelInfo {
  channelId: string;
  name: string;
  /** the channel's own @handle, as YouTube reports it */
  handle?: string;
  /** number of public videos */
  videoCount?: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string | undefined,
    message: string,
  ) {
    super(`YouTube API ${status}${reason ? ` ${reason}` : ''}: ${message}`);
  }
  get quotaExceeded() {
    return this.reason === 'quotaExceeded' || this.reason === 'dailyLimitExceeded';
  }
}

/** Quota resets at midnight Pacific time. */
const quotaDay = () => new Date().toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles' });

const pacificClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hourCycle: 'h23',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** Milliseconds until the daily quota resets (midnight Pacific time). */
export function msUntilQuotaReset(now = new Date()): number {
  const part = (type: string) => Number(pacificClock.formatToParts(now).find(p => p.type === type)?.value ?? 0);
  const elapsed = (part('hour') * 3600 + part('minute') * 60 + part('second')) * 1000 + now.getMilliseconds();
  return 24 * 3600_000 - elapsed;
}

export interface QuotaUsage {
  day: string;
  units: number;
}

export class YouTubeApi {
  unitsToday = 0;
  /** total calls since start */
  calls = 0;
  private day = quotaDay();

  constructor(private key: string) {}

  /** units used and the quota day they count against, to keep across restarts */
  get quota(): QuotaUsage {
    return { day: this.day, units: this.unitsToday };
  }

  /** Carries over the units a previous run used today. */
  restoreQuota(q: QuotaUsage | undefined) {
    if (q?.day === this.day) this.unitsToday += q.units;
  }

  private async call(path: string, params: Record<string, string>): Promise<any> {
    const url = new URL(`${BASE}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('key', this.key);

    const today = quotaDay();
    if (today !== this.day) {
      log.info('quota day rolled over', { previous_day: this.day, units_used: this.unitsToday });
      this.day = today;
      this.unitsToday = 0;
    }
    this.unitsToday++;
    this.calls++;

    // never log `url`: it contains the API key
    const ids = params.id?.split(',').length;
    const started = performance.now();
    let res: Response;
    try {
      res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20_000) });
    } catch (e) {
      log.warn('api request failed', { endpoint: path, ids, duration_ms: ms(started), ...errFields(e) });
      throw e;
    }
    const body: any = await res.json().catch(() => ({}));
    const fields = { endpoint: path, status: res.status, ids, items: body?.items?.length, duration_ms: ms(started), units_today: this.unitsToday };
    if (!res.ok) {
      const err = new ApiError(res.status, body?.error?.errors?.[0]?.reason, body?.error?.message ?? res.statusText);
      log.warn('api request error', { ...fields, error_reason: err.reason, error: body?.error?.message });
      throw err;
    }
    log.debug('api request', fields);
    return body;
  }

  /** Looks up videos in batches of 50. Ids missing from the result are private or deleted. */
  async videos(ids: string[]): Promise<Map<string, VideoInfo>> {
    const out = new Map<string, VideoInfo>();
    for (let i = 0; i < ids.length; i += BATCH) {
      const body = await this.call('videos', {
        part: 'snippet,liveStreamingDetails',
        id: ids.slice(i, i + BATCH).join(','),
        fields:
          'items(id,snippet(title,publishedAt,channelId,channelTitle,liveBroadcastContent,defaultAudioLanguage,defaultLanguage),liveStreamingDetails(scheduledStartTime,actualStartTime,actualEndTime))',
        maxResults: String(BATCH),
      });
      for (const item of body.items ?? []) out.set(item.id, toVideoInfo(item));
    }
    return out;
  }

  async channelByHandle(handle: string): Promise<ChannelInfo | undefined> {
    const body = await this.call('channels', {
      part: 'snippet,statistics',
      forHandle: handle.startsWith('@') ? handle : `@${handle}`,
      fields: CHANNEL_FIELDS,
    });
    const item = body.items?.[0];
    return item && toChannelInfo(item);
  }

  async channelsById(ids: string[]): Promise<ChannelInfo[]> {
    const out: ChannelInfo[] = [];
    for (let i = 0; i < ids.length; i += BATCH) {
      const body = await this.call('channels', {
        part: 'snippet,statistics',
        id: ids.slice(i, i + BATCH).join(','),
        fields: CHANNEL_FIELDS,
        maxResults: String(BATCH),
      });
      for (const item of body.items ?? []) out.push(toChannelInfo(item));
    }
    return out;
  }
}

// channels.list costs 1 unit whichever parts are requested
const CHANNEL_FIELDS = 'items(id,snippet(title,customUrl),statistics(videoCount))';

function toChannelInfo(item: any): ChannelInfo {
  const count = item.statistics?.videoCount;
  return {
    channelId: item.id,
    name: item.snippet?.title ?? '',
    handle: item.snippet?.customUrl,
    videoCount: count === undefined ? undefined : Number(count),
  };
}

function toVideoInfo(item: any): VideoInfo {
  const s = item.snippet ?? {};
  return {
    videoId: item.id,
    channelId: s.channelId,
    channelName: s.channelTitle,
    title: s.title,
    language: s.defaultAudioLanguage || s.defaultLanguage || undefined,
    publishedAt: s.publishedAt,
    ...classify(s.liveBroadcastContent, item.liveStreamingDetails),
    url: `https://www.youtube.com/watch?v=${item.id}`,
  };
}

/** A broadcast that started this long ago but still isn't marked live never got its end recorded. */
const STALE_START = 24 * 3600_000;

/**
 * liveBroadcastContent is the authority on whether a video is live now; the timestamps alone aren't.
 * A broadcast that ended abnormally can keep actualStartTime with no actualEndTime forever, marked
 * "none" or even still "upcoming" (seen: one started in 2015 and still "upcoming").
 */
export function classify(
  content: string | undefined,
  l: { scheduledStartTime?: string; actualStartTime?: string; actualEndTime?: string } | undefined,
  now = Date.now(),
): Pick<VideoInfo, 'state' | 'scheduledStart' | 'actualStart' | 'actualEnd'> {
  const times = { scheduledStart: l?.scheduledStartTime, actualStart: l?.actualStartTime, actualEnd: l?.actualEndTime };
  const started = l?.actualStartTime ? Date.parse(l.actualStartTime) : undefined;
  let state: VideoState;
  if (l?.actualEndTime) state = 'ended';
  else if (content === 'live') state = 'live';
  else if (started !== undefined) {
    // "upcoming" can trail actualStartTime briefly when a stream starts; a long-ago start never ended properly
    state = content === 'upcoming' && now - started < STALE_START ? 'live' : 'ended';
  } else if (content === 'upcoming') state = 'upcoming';
  else state = 'video'; // includes a scheduled stream that was turned into a regular video
  return { state, ...times };
}
