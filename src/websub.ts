// YouTube push notifications via the PubSubHubbub (WebSub) hub.
// https://developers.google.com/youtube/v3/guides/push_notifications

import { createHmac, timingSafeEqual } from 'node:crypto';
import { UA } from './util.ts';

const HUB = 'https://pubsubhubbub.appspot.com/subscribe';

export const topicFor = (channelId: string) =>
  `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${channelId}`;

export function channelFromTopic(topic: string | null): string | undefined {
  if (!topic) return;
  try {
    return new URL(topic).searchParams.get('channel_id') ?? undefined;
  } catch {
    return;
  }
}

/** Asks the hub to (un)subscribe. The hub confirms later with a GET to the callback. */
export async function requestSubscription(opts: {
  mode: 'subscribe' | 'unsubscribe';
  channelId: string;
  callback: string;
  secret: string;
  leaseSeconds: number;
}) {
  const body = new URLSearchParams({
    'hub.callback': opts.callback,
    'hub.topic': topicFor(opts.channelId),
    'hub.mode': opts.mode,
    'hub.verify': 'async',
    'hub.secret': opts.secret,
    'hub.lease_seconds': String(opts.leaseSeconds),
  });
  const res = await fetch(HUB, {
    method: 'POST',
    body,
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status !== 202 && res.status !== 204)
    throw new Error(`hub ${opts.mode} ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

/** Checks the X-Hub-Signature header (sha1 HMAC of the raw body, keyed by our secret). */
export function verifySignature(secret: string, body: Buffer, header: string | null): boolean {
  const [algo, sig] = header?.split('=') ?? [];
  if (!sig || !['sha1', 'sha256'].includes(algo!)) return false;
  const expected = createHmac(algo!, secret).update(body).digest();
  const given = Buffer.from(sig, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface PushEntry {
  videoId: string;
  channelId: string;
  deleted: boolean;
}

/** Parses the Atom document the hub POSTs for new, updated and deleted videos. */
export function parsePush(xml: string): PushEntry[] {
  const out: PushEntry[] = [];
  for (const [, entry] of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const videoId = entry!.match(/<yt:videoId>([\w-]{11})<\/yt:videoId>/)?.[1];
    const channelId = entry!.match(/<yt:channelId>(UC[\w-]{22})<\/yt:channelId>/)?.[1];
    if (videoId && channelId) out.push({ videoId, channelId, deleted: false });
  }
  for (const [, videoId, inner] of xml.matchAll(
    /<at:deleted-entry[^>]*ref="yt:video:([\w-]{11})"[^>]*>([\s\S]*?)<\/at:deleted-entry>/g,
  )) {
    const channelId = inner!.match(/youtube\.com\/channel\/(UC[\w-]{22})/)?.[1];
    if (channelId) out.push({ videoId: videoId!, channelId, deleted: true });
  }
  return out;
}
