// Scrapes public YouTube pages. No API key or quota needed.

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const HEADERS = {
  'User-Agent': UA,
  'Accept-Language': 'en-US,en;q=0.9',
  // skip the EU consent interstitial
  Cookie: 'SOCS=CAI; CONSENT=YES+',
};

export type VideoState = 'live' | 'upcoming' | 'ended' | 'video' | 'unavailable';

export interface VideoInfo {
  videoId: string;
  channelId: string;
  channelName: string;
  title: string;
  state: VideoState;
  /** scheduled start for upcoming streams (ISO) */
  scheduledStart?: string;
  /** actual broadcast start reported by YouTube (ISO) */
  actualStart?: string;
  actualEnd?: string;
  url: string;
}

export interface ChannelInfo {
  channelId: string;
  name: string;
}

async function get(url: string): Promise<{ status: number; url: string; body: string }> {
  const res = await fetch(url, { headers: HEADERS, redirect: 'follow', signal: AbortSignal.timeout(20_000) });
  return { status: res.status, url: res.url, body: await res.text() };
}

/** Extract a JS object literal assigned after `marker` by matching braces (string-aware). */
function extractJson(html: string, marker: string): any | undefined {
  const at = html.indexOf(marker);
  if (at < 0) return;
  const start = html.indexOf('{', at + marker.length);
  if (start < 0) return;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return;
      }
    }
  }
}

const unixToIso = (s?: string) => (s ? new Date(Number(s) * 1000).toISOString() : undefined);
const toIso = (s?: string) => (s ? new Date(s).toISOString() : undefined);

function parsePlayer(pr: any): VideoInfo | undefined {
  const vd = pr?.videoDetails;
  if (!vd?.videoId) return;
  const mf = pr.microformat?.playerMicroformatRenderer;
  const lbd = mf?.liveBroadcastDetails;
  const slate =
    pr.playabilityStatus?.liveStreamability?.liveStreamabilityRenderer?.offlineSlate
      ?.liveStreamOfflineSlateRenderer;

  let state: VideoState;
  if (vd.isLive || lbd?.isLiveNow) state = 'live';
  else if (vd.isUpcoming) state = 'upcoming';
  else if (vd.isLiveContent || lbd) state = 'ended';
  else state = 'video';
  if (pr.playabilityStatus?.status === 'ERROR') state = 'unavailable';

  return {
    videoId: vd.videoId,
    channelId: vd.channelId,
    channelName: vd.author,
    title: vd.title,
    state,
    scheduledStart: unixToIso(slate?.scheduledStartTime) ?? (state === 'upcoming' ? toIso(lbd?.startTimestamp) : undefined),
    actualStart: state === 'upcoming' ? undefined : toIso(lbd?.startTimestamp),
    actualEnd: toIso(lbd?.endTimestamp),
    url: `https://www.youtube.com/watch?v=${vd.videoId}`,
  };
}

/** Accepts a channel id (UC...), @handle, or channel URL. */
export async function resolveChannel(input: string): Promise<ChannelInfo> {
  input = input.trim();
  let url: string;
  if (/^UC[\w-]{22}$/.test(input)) url = `https://www.youtube.com/channel/${input}`;
  else if (input.startsWith('http')) url = input;
  else url = `https://www.youtube.com/${input.startsWith('@') ? input : '@' + input}`;

  const { status, body } = await get(url);
  if (status !== 200) throw new Error(`could not resolve channel "${input}" (HTTP ${status})`);
  const channelId =
    body.match(/"externalId":"(UC[\w-]{22})"/)?.[1] ??
    body.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)?.[1];
  if (!channelId) throw new Error(`could not find channel id for "${input}"`);
  const name = body.match(/<meta property="og:title" content="([^"]*)"/)?.[1] ?? input;
  return { channelId, name: decodeEntities(name) };
}

/**
 * The /live page redirects to whatever the channel is currently streaming, or
 * (if not live) its next scheduled stream, or the channel page otherwise.
 */
export async function getChannelLive(channelId: string): Promise<VideoInfo | undefined> {
  const { body } = await get(`https://www.youtube.com/channel/${channelId}/live`);
  const canonical = body.match(/<link rel="canonical" href="([^"]+)"/)?.[1] ?? '';
  if (!canonical.includes('/watch?v=')) return;
  const info = parsePlayer(extractJson(body, 'ytInitialPlayerResponse = '));
  return info && info.channelId === channelId ? info : undefined;
}

export async function getVideo(videoId: string): Promise<VideoInfo | undefined> {
  const { body } = await get(`https://www.youtube.com/watch?v=${videoId}`);
  return parsePlayer(extractJson(body, 'ytInitialPlayerResponse = '));
}

/** Recent uploads from the channel's RSS feed (includes scheduled streams once created). */
export async function getRecentVideoIds(channelId: string): Promise<string[]> {
  const { status, body } = await get(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
  if (status !== 200) return [];
  return [...body.matchAll(/<yt:videoId>([\w-]{11})<\/yt:videoId>/g)].map(m => m[1]!);
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}
