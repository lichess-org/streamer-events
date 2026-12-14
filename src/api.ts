// YouTube Data API v3 client. Every request costs 1 quota unit (default quota: 10,000/day).

export const UA = 'youtube-events/1.0';
const BASE = 'https://www.googleapis.com/youtube/v3';
const BATCH = 50;

export type VideoState = 'live' | 'upcoming' | 'ended' | 'video';

export interface VideoInfo {
  videoId: string;
  channelId: string;
  channelName: string;
  title: string;
  state: VideoState;
  scheduledStart?: string;
  actualStart?: string;
  actualEnd?: string;
  url: string;
}

export interface ChannelInfo {
  channelId: string;
  name: string;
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

export class YouTubeApi {
  unitsToday = 0;
  private day = quotaDay();

  constructor(private key: string) {}

  private async call(path: string, params: Record<string, string>): Promise<any> {
    const url = new URL(`${BASE}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('key', this.key);

    const today = quotaDay();
    if (today !== this.day) {
      this.day = today;
      this.unitsToday = 0;
    }
    this.unitsToday++;

    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20_000) });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok)
      throw new ApiError(res.status, body?.error?.errors?.[0]?.reason, body?.error?.message ?? res.statusText);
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
          'items(id,snippet(title,channelId,channelTitle,liveBroadcastContent),liveStreamingDetails(scheduledStartTime,actualStartTime,actualEndTime))',
        maxResults: String(BATCH),
      });
      for (const item of body.items ?? []) out.set(item.id, toVideoInfo(item));
    }
    return out;
  }

  async channelByHandle(handle: string): Promise<ChannelInfo | undefined> {
    const body = await this.call('channels', {
      part: 'snippet',
      forHandle: handle.startsWith('@') ? handle : `@${handle}`,
      fields: 'items(id,snippet(title))',
    });
    const item = body.items?.[0];
    return item && { channelId: item.id, name: item.snippet.title };
  }

  async channelsById(ids: string[]): Promise<ChannelInfo[]> {
    const out: ChannelInfo[] = [];
    for (let i = 0; i < ids.length; i += BATCH) {
      const body = await this.call('channels', {
        part: 'snippet',
        id: ids.slice(i, i + BATCH).join(','),
        fields: 'items(id,snippet(title))',
        maxResults: String(BATCH),
      });
      for (const item of body.items ?? []) out.push({ channelId: item.id, name: item.snippet.title });
    }
    return out;
  }
}

function toVideoInfo(item: any): VideoInfo {
  const s = item.snippet ?? {};
  const l = item.liveStreamingDetails;
  let state: VideoState;
  if (l?.actualEndTime) state = 'ended';
  else if (l?.actualStartTime || s.liveBroadcastContent === 'live') state = 'live';
  else if (s.liveBroadcastContent === 'upcoming') state = 'upcoming';
  else state = 'video'; // includes a scheduled stream that was turned into a regular video
  return {
    videoId: item.id,
    channelId: s.channelId,
    channelName: s.channelTitle,
    title: s.title,
    state,
    scheduledStart: l?.scheduledStartTime,
    actualStart: l?.actualStartTime,
    actualEnd: l?.actualEndTime,
    url: `https://www.youtube.com/watch?v=${item.id}`,
  };
}
