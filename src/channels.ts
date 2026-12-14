// Parsing of channel entries from channels.json: { lichess, channel, type } objects.
// YouTube `channel`: channel id, @handle or channel URL. Twitch `channel`: numeric user id, login or URL.

/** one entry of the config's `channels` list */
export interface ChannelConfig {
  /** Lichess username of the streamer */
  lichess: string;
  /** YouTube: channel id (UC…), @handle or channel URL. Twitch: numeric user id, login or twitch.tv URL */
  channel: string;
  /** "youtube" (default) or "twitch"; other types are skipped */
  type?: string;
}

export type ConfigEntry =
  | { kind: 'id'; lichess: string; channel: string; channelId: string }
  | { kind: 'handle'; lichess: string; channel: string; handle: string }
  | { kind: 'twitch'; lichess: string; channel: string; userId?: string; login?: string }
  | { kind: 'other_type'; lichess: string; channel: string; type: string }
  | { kind: 'invalid'; lichess?: string; channel?: string; reason: string };

/** Parses one raw item of the config's `channels` list. */
export function parseConfigEntry(raw: unknown): ConfigEntry {
  if (typeof raw === 'string')
    return { kind: 'invalid', channel: raw, reason: 'entries must be objects like { "lichess": "username", "channel": "UC…", "type": "youtube" }' };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { kind: 'invalid', reason: 'entry is not an object' };
  const o = raw as Record<string, unknown>;
  const lichess = typeof o.lichess === 'string' ? o.lichess.trim() : undefined;
  const channel = typeof o.channel === 'string' ? o.channel.trim() : undefined;
  const type = o.type === undefined ? 'youtube' : o.type;
  if (!lichess) return { kind: 'invalid', channel, reason: 'missing "lichess" username' };
  if (!channel) return { kind: 'invalid', lichess, reason: 'missing "channel"' };
  if (typeof type !== 'string') return { kind: 'invalid', lichess, channel, reason: '"type" must be a string' };
  if (type.toLowerCase() === 'twitch') {
    const t = parseTwitch(channel);
    return 'reason' in t ? { kind: 'invalid', lichess, channel, reason: t.reason } : { kind: 'twitch', lichess, channel, ...t };
  }
  if (type.toLowerCase() !== 'youtube') return { kind: 'other_type', lichess, channel, type };
  const entry = parseEntry(channel);
  if (entry.kind === 'invalid') return { ...entry, lichess, channel };
  return { ...entry, lichess, channel };
}

const TWITCH_LOGIN = /^[a-zA-Z0-9_]{1,25}$/;

/** Twitch user id (all digits), login, or twitch.tv/login URL. */
export function parseTwitch(raw: string): { userId: string } | { login: string } | { reason: string } {
  let input = raw.trim();
  if (/^\d+$/.test(input)) return { userId: input };
  if (/^(https?:\/\/)?((www|m)\.)?twitch\.tv\//i.test(input)) {
    const path = input.replace(/^(https?:\/\/)?((www|m)\.)?twitch\.tv\//i, '').split(/[/?#]/)[0] ?? '';
    if (!path || ['videos', 'directory', 'search', 'settings', 'p'].includes(path.toLowerCase()))
      return { reason: 'not a twitch.tv channel URL' };
    input = path;
  } else if (/^https?:\/\//i.test(input) || input.includes('/')) return { reason: 'not a twitch.tv channel URL' };
  if (input.startsWith('@')) input = input.slice(1);
  if (!TWITCH_LOGIN.test(input))
    return { reason: 'Twitch logins are 1–25 letters, numbers and underscores (or use the numeric user id)' };
  return { login: input.toLowerCase() };
}

export type YouTubeEntry = Extract<ConfigEntry, { kind: 'id' | 'handle' }>;
export type TwitchEntry = Extract<ConfigEntry, { kind: 'twitch' }>;

export interface ChannelLists {
  /** in list order: for each platform, the first entry for a channel wins */
  youtube: YouTubeEntry[];
  twitch: TwitchEntry[];
  /** entries that can't be monitored, with the reason */
  skipped: { input: string; lichess?: string; reason: string }[];
}

/** Parses the whole channel list once and splits it by platform. */
export function splitChannels(raw: unknown[]): ChannelLists {
  const out: ChannelLists = { youtube: [], twitch: [], skipped: [] };
  for (const item of raw) {
    const e = parseConfigEntry(item);
    if (e.kind === 'id' || e.kind === 'handle') out.youtube.push(e);
    else if (e.kind === 'twitch') out.twitch.push(e);
    else
      out.skipped.push({
        input: describeEntry(item),
        lichess: e.lichess,
        reason: e.kind === 'other_type' ? `type "${e.type}" is not supported; use "youtube" or "twitch"` : e.reason,
      });
  }
  return out;
}

/** short description of an entry for logs and reports */
export function describeEntry(raw: unknown): string {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    if (typeof o.lichess === 'string' || typeof o.channel === 'string') return `${o.lichess ?? '?'} (${o.channel ?? '?'})`;
  }
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

export type ChannelEntry =
  | { kind: 'id'; channelId: string }
  | { kind: 'handle'; handle: string }
  | { kind: 'invalid'; reason: string };

const ID = /^UC[\w-]{22}$/;
// handles are 3–30 letters/digits (any script), underscores, hyphens, periods and middle dots
const HANDLE = /^[\p{L}\p{M}\p{N}_.\-·]{3,30}$/u;

export function parseEntry(raw: string): ChannelEntry {
  const input = raw.trim();
  if (!input) return { kind: 'invalid', reason: 'empty entry' };
  if (ID.test(input)) return { kind: 'id', channelId: input };

  if (/^(https?:\/\/)?((www|m)\.)?youtube\.com\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input.startsWith('http') ? input : `https://${input}`);
    } catch {
      return { kind: 'invalid', reason: 'not a valid URL' };
    }
    const [first = '', second = ''] = url.pathname.split('/').filter(Boolean).map(safeDecode);
    if (first === 'channel')
      return ID.test(second)
        ? { kind: 'id', channelId: second }
        : { kind: 'invalid', reason: 'channel URL does not contain a valid UC… channel id' };
    if (first.startsWith('@')) return handleEntry(first.slice(1));
    if (first === 'c' || first === 'user')
      return { kind: 'invalid', reason: `old-style /${first}/ URLs are not supported; use the channel's @handle or UC… id` };
    if (['watch', 'shorts', 'live', 'playlist', 'embed'].includes(first))
      return { kind: 'invalid', reason: 'this is a video or playlist URL, not a channel URL' };
    return { kind: 'invalid', reason: 'unrecognised YouTube URL; expected youtube.com/@handle or youtube.com/channel/UC…' };
  }
  if (/^https?:\/\//i.test(input) || input.includes('youtu.be/'))
    return { kind: 'invalid', reason: 'not a youtube.com channel URL' };

  if (/^UC/.test(input) && !input.startsWith('@') && input.length !== 24 && /^UC[\w-]+$/.test(input))
    return { kind: 'invalid', reason: `looks like a channel id but is ${input.length} characters long (ids are 24)` };
  return handleEntry(input.startsWith('@') ? input.slice(1) : input);
}

function handleEntry(name: string): ChannelEntry {
  if (/\s/.test(name)) return { kind: 'invalid', reason: 'contains spaces; handles cannot have spaces' };
  if (name.length < 3 || name.length > 30)
    return { kind: 'invalid', reason: `handles are 3–30 characters; this is ${name.length}` };
  if (!HANDLE.test(name))
    return { kind: 'invalid', reason: 'handles may only contain letters, numbers, underscores, hyphens and periods' };
  return { kind: 'handle', handle: `@${name}` };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export async function mapConcurrent<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (i < items.length) {
        const n = i++;
        await fn(items[n]!, n);
      }
    }),
  );
}
