// Parsing of channel entries from the config: channel ids, @handles and channel URLs.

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
