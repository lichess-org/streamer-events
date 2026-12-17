import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RELOOK_AFTER, RELOOK_MAX_WAIT, YouTubeMonitor } from './youtube.ts';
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
