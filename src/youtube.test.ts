import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAST_AFTER_START, LATE_INTERVAL, LATE_UNTIL, OVERDUE_INTERVAL, OVERDUE_SLOWER_AFTER, OVERDUE_SLOW_INTERVAL, RELOOK_AFTER, RELOOK_MAX_WAIT, UPLOAD_MAX_AGE, YouTubeMonitor } from './youtube.ts';
import { setLogLevel } from './log.ts';
import type { Config } from './config.ts';
import type { EventSink, MonitorEvent } from './events.ts';
import type { VideoInfo, VideoState } from './youtube-api.ts';

setLogLevel('error');

const CH = 'UCaaaaaaaaaaaaaaaaaaaaaa';
const T0 = Date.parse('2026-12-17T13:21:20Z');
const MIN = 60_000;

let dir: string;
let events: MonitorEvent[];
/** every videos.list call, with the ids asked for */
let calls: string[][];
/** what the fake API answers for each video id; absent = not found */
let videos: Map<string, VideoInfo>;
let m: YouTubeMonitor;
let mon: any; // the monitor's private parts

function video(id: string, state: VideoState, extra: Partial<VideoInfo> = {}): VideoInfo {
  return { videoId: id, channelId: CH, channelName: 'Chess', title: `title ${id}`, state, url: `https://www.youtube.com/watch?v=${id}`, ...extra };
}

function at(ms: number) {
  setSystemTime(new Date(T0 + ms));
}

function push(id: string) {
  mon.pending.set(id, { initial: false, via: 'push', queuedAt: Date.now() });
}

/** a signed push through the real callback route, as the hub sends it */
async function hubPush(id: string) {
  const body = `<feed><entry><yt:videoId>${id}</yt:videoId><yt:channelId>${CH}</yt:channelId></entry></feed>`;
  const sig = 'sha1=' + createHmac('sha1', mon.secret).update(body).digest('hex');
  const url = 'https://example.test/websub';
  const [res, fields] = await m.route(new Request(url, { method: 'POST', body, headers: { 'x-hub-signature': sig } }), new URL(url));
  expect(res.status).toBe(204);
  return fields;
}

const flush = () => mon.flush() as Promise<void>;
const types = () => events.map(e => `${e.type}:${e.platform === 'youtube' ? e.youtube.videoId : ''}`);

beforeEach(() => {
  at(0);
  dir = mkdtempSync(join(tmpdir(), 'streamer-events-test-'));
  events = [];
  calls = [];
  videos = new Map();
  const cfg = {
    apiKey: 'test',
    publicUrl: 'https://example.test/websub',
    stateFile: join(dir, 'state.json'),
    logUploads: true,
    upcomingFastInterval: 10,
    upcomingFastWindow: 600,
    upcomingSlowInterval: 1800,
    liveCheckInterval: 120,
  } as Config;
  const sink = { emit: async (ev: MonitorEvent) => void events.push(ev) } as unknown as EventSink;
  m = new YouTubeMonitor(cfg, [], sink);
  mon = m as any;
  mon.channels.set(CH, { channelId: CH, name: 'Chess' });
  mon.lichess.set(CH, 'someone');
  mon.secret = 'test-secret';
  mon.api = {
    unitsToday: 0,
    quota: undefined,
    async videos(ids: string[]) {
      calls.push(ids);
      this.unitsToday += Math.ceil(ids.length / 50);
      return new Map(ids.flatMap(id => (videos.has(id) ? [[id, videos.get(id)!]] : [])));
    },
  };
});

afterEach(() => {
  setSystemTime();
  rmSync(dir, { recursive: true, force: true });
});

test('a pushed "upload" that becomes a scheduled stream is caught on the first relook', async () => {
  videos.set('v1', video('v1', 'video'));
  push('v1');
  await flush();
  expect(types()).toEqual(['video_uploaded:v1']);
  expect(mon.state.relook.v1).toEqual({ firstAt: T0, n: 0 });

  // YouTube attaches the broadcast details a little later
  videos.set('v1', video('v1', 'upcoming', { scheduledStart: '2026-12-17T16:00:00Z' }));

  // due, but alone and not yet waited long: no call of its own
  at(RELOOK_AFTER[0]!);
  await flush();
  expect(calls.length).toBe(1);

  at(RELOOK_AFTER[0]! + RELOOK_MAX_WAIT);
  await flush();
  expect(calls.at(-1)).toEqual(['v1']);
  expect(types()).toEqual(['video_uploaded:v1', 'stream_scheduled:v1']);
  expect(mon.state.tracked.v1.state).toBe('upcoming');
  expect(mon.state.relook.v1).toBeUndefined();
  expect(mon.counters.relook_streams_found).toBe(1);

  // and pushes for it are no longer ignored (the push handler skips seen videos that aren't tracked)
  expect(mon.seen.has('v1') && !mon.state.tracked.v1).toBe(false);
});

test('a stream already live on the relook is reported as live', async () => {
  videos.set('v1', video('v1', 'video'));
  push('v1');
  await flush();
  videos.set('v1', video('v1', 'live', { actualStart: new Date(T0 + 4 * MIN).toISOString() }));
  at(RELOOK_AFTER[0]! + RELOOK_MAX_WAIT);
  await flush();
  expect(types()).toEqual(['video_uploaded:v1', 'stream_live:v1']);
  expect(mon.state.tracked.v1.state).toBe('live');
  expect(mon.state.relook.v1).toBeUndefined();
});

test('a real upload is looked at twice more, then dropped, with one video_uploaded', async () => {
  videos.set('v1', video('v1', 'video'));
  push('v1');
  await flush();
  at(RELOOK_AFTER[0]! + RELOOK_MAX_WAIT);
  await flush();
  expect(mon.state.relook.v1).toEqual({ firstAt: T0, n: 1 });
  at(RELOOK_AFTER[1]! + RELOOK_MAX_WAIT);
  await flush();
  expect(mon.state.relook.v1).toBeUndefined();
  expect(calls).toEqual([['v1'], ['v1'], ['v1']]);
  expect(types()).toEqual(['video_uploaded:v1']);

  // nothing left to do
  at(2 * 3600_000);
  await flush();
  expect(calls.length).toBe(3);
});

test('an edit to an old video is not reported as an upload', async () => {
  const id = 'oldVideo111';
  videos.set(id, video(id, 'video', { publishedAt: '2026-07-20T12:00:00Z' }));
  await hubPush(id);
  await flush();
  expect(calls).toEqual([[id]]);
  expect(types()).toEqual([]);
  expect(mon.seen.has(id)).toBe(true);

  // still looked at again, in case it's a broadcast that goes live later
  videos.set(id, video(id, 'live', { publishedAt: '2026-07-20T12:00:00Z', actualStart: new Date(T0 + 4 * MIN).toISOString() }));
  at(RELOOK_AFTER[0]! + RELOOK_MAX_WAIT);
  await flush();
  expect(types()).toEqual([`stream_live:${id}`]);
});

test('uploads are reported up to UPLOAD_MAX_AGE after publishing, from pushes and sweeps', async () => {
  const published = (age: number) => ({ publishedAt: new Date(T0 - age).toISOString() });
  for (const via of ['push', 'sweep']) {
    videos.set(`${via}-new`, video(`${via}-new`, 'video', published(UPLOAD_MAX_AGE)));
    videos.set(`${via}-old`, video(`${via}-old`, 'video', published(UPLOAD_MAX_AGE + 1000)));
    for (const age of ['new', 'old']) mon.pending.set(`${via}-${age}`, { initial: false, via, queuedAt: Date.now() });
  }
  await flush();
  expect(types().sort()).toEqual(['video_uploaded:push-new', 'video_uploaded:sweep-new']);
});

test('a video missing on a relook still uses up that relook', async () => {
  videos.set('v1', video('v1', 'video'));
  push('v1');
  await flush();
  videos.delete('v1');
  at(RELOOK_AFTER[0]! + RELOOK_MAX_WAIT);
  await flush();
  expect(mon.state.relook.v1).toEqual({ firstAt: T0, n: 1 });
});

test('due relooks ride along in a call made anyway, at no extra cost', async () => {
  videos.set('v1', video('v1', 'video'));
  push('v1');
  await flush();

  // due but not overdue; a push for another video makes a call, and the relook joins it
  at(RELOOK_AFTER[0]!);
  videos.set('v2', video('v2', 'video'));
  push('v2');
  await flush();
  expect(calls.at(-1)?.sort()).toEqual(['v1', 'v2']);
  expect(mon.api.unitsToday).toBe(2);
  expect(mon.state.relook.v1.n).toBe(1);
});

test('a batch only takes relooks up to its spare places', async () => {
  for (let i = 0; i < 60; i++) {
    videos.set(`u${i}`, video(`u${i}`, 'video'));
    push(`u${i}`);
  }
  await flush();
  expect(calls.length).toBe(1);
  expect(Object.keys(mon.state.relook).length).toBe(60);

  // one push: its call has 49 spare places
  at(RELOOK_AFTER[0]!);
  videos.set('p', video('p', 'video'));
  push('p');
  await flush();
  expect(calls.at(-1)?.length).toBe(50);
  expect(mon.api.unitsToday).toBe(3); // 60 ids = 2 calls, then 1
});

test('50 due relooks get a call of their own without waiting', async () => {
  for (let i = 0; i < 50; i++) {
    videos.set(`u${i}`, video(`u${i}`, 'video'));
    push(`u${i}`);
  }
  await flush();
  at(RELOOK_AFTER[0]!);
  await flush();
  expect(calls.length).toBe(2);
  expect(calls[1]!.length).toBe(50);
});

test('relooks are only for pushes, not for the sweep', async () => {
  videos.set('s1', video('s1', 'video'));
  mon.pending.set('s1', { initial: false, via: 'sweep', queuedAt: Date.now() });
  videos.set('s2', video('s2', 'video'));
  mon.pending.set('s2', { initial: true, via: 'sweep', queuedAt: Date.now() });
  await flush();
  expect(mon.state.relook).toEqual({});
});

test('a push for an ended stream does not start relooks', async () => {
  videos.set('v1', video('v1', 'ended', { actualStart: '2026-12-17T10:00:00Z', actualEnd: '2026-12-17T12:00:00Z' }));
  push('v1');
  await flush();
  expect(mon.state.relook).toEqual({});
});

test('relooks survive a failed API call', async () => {
  videos.set('v1', video('v1', 'video'));
  push('v1');
  await flush();
  const ok = mon.api.videos;
  mon.api.videos = async () => {
    throw new Error('boom');
  };
  at(RELOOK_AFTER[0]! + RELOOK_MAX_WAIT);
  await flush();
  expect(mon.state.relook.v1).toEqual({ firstAt: T0, n: 0 });
  mon.api.videos = ok;
  at(RELOOK_AFTER[0]! + RELOOK_MAX_WAIT + 10 * MIN); // past the backoff
  await flush();
  expect(mon.state.relook.v1.n).toBe(1);
});

// what happened to fUTsJ57sHp8: created at 05:04, a plain video until it went live at 18:51
test('a push for a seen video, e.g. at go-live hours later, gets a look', async () => {
  const id = 'fUTsJ57sHp8';
  videos.set(id, video(id, 'video'));
  await hubPush(id);
  await flush();
  at(RELOOK_AFTER[0]! + RELOOK_MAX_WAIT);
  await flush();
  at(RELOOK_AFTER[1]! + RELOOK_MAX_WAIT);
  await flush();
  expect(mon.state.relook[id]).toBeUndefined(); // timed relooks used up, found nothing
  expect(calls.length).toBe(3);

  at(14 * 3600_000);
  videos.set(id, video(id, 'live', { actualStart: new Date(Date.now() - 2000).toISOString() }));
  await hubPush(id);
  // the go-live push alone waits for company or RELOOK_MAX_WAIT...
  await flush();
  expect(calls.length).toBe(3);
  // ...and rides along with the next lookup made anyway
  videos.set('otherVideo1', video('otherVideo1', 'video'));
  push('otherVideo1');
  await flush();
  expect(calls.at(-1)?.sort()).toEqual(['otherVideo1', id].sort());
  expect(types().sort()).toEqual([`stream_live:${id}`, `video_uploaded:${id}`, 'video_uploaded:otherVideo1']);
  expect(mon.state.tracked[id].state).toBe('live');
  expect(mon.state.relook[id]).toBeUndefined();
});

test('a push for a seen video gets its own call after RELOOK_MAX_WAIT', async () => {
  const id = 'aaaaaaaaaaa';
  videos.set(id, video(id, 'video'));
  mon.markSeen(id);
  at(3600_000);
  await hubPush(id);
  await flush();
  expect(calls.length).toBe(0);
  at(3600_000 + RELOOK_MAX_WAIT);
  await flush();
  expect(calls).toEqual([[id]]);
  expect(mon.state.relook[id]).toBeUndefined();
  expect(types()).toEqual([]); // still the same plain video: nothing new to report
});

test('a push during timed relooks looks now and keeps the timer', async () => {
  const id = 'bbbbbbbbbbb';
  videos.set(id, video(id, 'video'));
  await hubPush(id);
  await flush();
  at(MIN);
  expect(await hubPush(id)).toMatchObject({ queued: 0 });
  expect(mon.state.relook[id]).toEqual({ firstAt: T0, n: 0, pushedAt: T0 + MIN });
  await hubPush(id); // a second push before the look: still one look
  at(MIN + RELOOK_MAX_WAIT);
  await flush();
  expect(calls).toEqual([[id], [id]]);
  expect(mon.state.relook[id]).toEqual({ firstAt: T0, n: 0 });
  at(RELOOK_AFTER[0]! + RELOOK_MAX_WAIT);
  await flush();
  expect(mon.state.relook[id]).toEqual({ firstAt: T0, n: 1 });
});

test('a push for a stream that already ended looks once and stops', async () => {
  const id = 'ccccccccccc';
  videos.set(id, video(id, 'ended', { actualStart: '2026-12-17T10:00:00Z', actualEnd: '2026-12-17T12:00:00Z' }));
  await hubPush(id);
  await flush();
  at(3600_000);
  await hubPush(id);
  at(3600_000 + RELOOK_MAX_WAIT);
  await flush();
  expect(calls.length).toBe(2);
  expect(mon.state.relook).toEqual({});
});

/** starts tracking a stream as the first lookup of a push would */
async function trackStream(id: string, state: VideoState, extra: Partial<VideoInfo> = {}) {
  videos.set(id, video(id, state, extra));
  push(id);
  await flush();
}

test('streams not yet due fill the spare places of a call, and fall into step', async () => {
  await trackStream('live1', 'live', { actualStart: new Date(T0).toISOString() });
  at(MIN);
  await trackStream('live2', 'live', { actualStart: new Date(T0).toISOString() });
  // live1 was not due, but rode along with live2's lookup
  expect(calls.at(-1)?.sort()).toEqual(['live1', 'live2']);
  expect(mon.nextCheck.get('live1')).toBe(mon.nextCheck.get('live2'));

  // from now on both are checked in one call every LIVE_CHECK_INTERVAL
  const before = calls.length;
  at(MIN + 2 * MIN);
  await flush();
  expect(calls.length).toBe(before + 1);
  expect(calls.at(-1)?.sort()).toEqual(['live1', 'live2']);
});

test('early checks take only the spare places, soonest due first', async () => {
  for (let i = 0; i < 49; i++) {
    videos.set(`l${i}`, video(`l${i}`, 'live'));
    mon.state.tracked[`l${i}`] = { channelId: CH, title: '', state: 'live', wasScheduled: false, trackedAt: T0 };
    mon.nextCheck.set(`l${i}`, T0 + (i + 1) * 1000);
  }
  videos.set('p', video('p', 'video'));
  videos.set('q', video('q', 'video'));
  push('p');
  push('q');
  await flush();
  expect(calls.length).toBe(1);
  expect(calls[0]!.length).toBe(50);
  expect(calls[0]).toContain('l0');
  expect(calls[0]).not.toContain('l48'); // due last: no room left
  expect(mon.api.unitsToday).toBe(1);
});

test('checks of a late scheduled stream back off', async () => {
  const start = 20 * MIN; // from T0
  await trackStream('s1', 'upcoming', { scheduledStart: new Date(T0 + start).toISOString() });
  const interval = () => mon.nextCheck.get('s1') - Date.now();
  const checkAt = async (ms: number) => {
    at(ms);
    mon.schedule('s1');
    return interval();
  };
  expect(await checkAt(start - 5 * MIN)).toBe(10_000);
  expect(await checkAt(start + FAST_AFTER_START - 1000)).toBe(10_000);
  expect(await checkAt(start + FAST_AFTER_START + 1000)).toBe(LATE_INTERVAL);
  expect(await checkAt(start + LATE_UNTIL + 1000)).toBe(OVERDUE_INTERVAL);
  expect(await checkAt(start + OVERDUE_SLOWER_AFTER + 1000)).toBe(OVERDUE_SLOW_INTERVAL);
});
