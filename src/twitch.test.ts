import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TwitchMonitor } from './twitch.ts';
import { setLogLevel } from './log.ts';
import type { Config } from './config.ts';
import type { EventSink, MonitorEvent } from './events.ts';
import type { TwitchStream } from './twitch-api.ts';

setLogLevel('error');

const USER = '123';
const T0 = Date.parse('2026-12-22T12:00:00Z');
const MIN = 60_000;

let dir: string;
let events: MonitorEvent[];
let logged: any[];
/** what the fake Get Streams answers */
let streams: TwitchStream[];
/** what the fake channel endpoint answers for a go-live */
let channelInfo: () => Promise<any>;
let mon: any; // the monitor, private parts included

const at = (ms: number) => setSystemTime(new Date(T0 + ms));
const sync = () => mon.syncLive(false) as Promise<void>;
const types = () => events.map(e => e.type);
const online = () =>
  mon.onNotification('stream.online', {
    id: 's1',
    type: 'live',
    broadcaster_user_id: USER,
    broadcaster_user_login: 'example',
    broadcaster_user_name: 'Example',
    started_at: new Date(T0).toISOString(),
  }) as Promise<void>;

function stream(extra: Partial<TwitchStream> = {}): TwitchStream {
  return { id: 's1', userId: USER, login: 'example', name: 'Example', title: 'old', category: 'Chess', language: 'en', type: 'live', startedAt: new Date(T0).toISOString(), ...extra };
}

beforeEach(() => {
  at(0);
  dir = mkdtempSync(join(tmpdir(), 'streamer-events-test-'));
  events = [];
  logged = [];
  streams = [stream()];
  channelInfo = async () => ({ title: 'old', category: 'Chess', language: 'en' });
  const cfg = { publicUrl: 'https://example.test/websub', twitchStateFile: join(dir, 'twitch-state.json') } as Config;
  const sink = {
    emit: async (ev: MonitorEvent, extra: any) => {
      events.push(ev);
      logged.push(extra);
    },
  } as unknown as EventSink;
  mon = new TwitchMonitor(cfg, [], sink);
  mon.channels.set(USER, { login: 'example', name: 'Example', lichess: 'someone' });
  mon.api = { streams: async () => streams, channel: () => channelInfo() };
});

afterEach(() => {
  setSystemTime();
  rmSync(dir, { recursive: true, force: true });
});

test('a changed title is reported once, with the new title', async () => {
  await online();
  at(5 * MIN);
  await sync();
  expect(types()).toEqual(['stream_live']);

  streams = [stream({ title: 'new' })];
  at(10 * MIN);
  await sync();
  at(15 * MIN);
  await sync();
  expect(types()).toEqual(['stream_live', 'stream_updated']);
  expect(events[1]).toMatchObject({ platform: 'twitch', lichess: 'someone', title: 'new', language: 'en', twitch: { streamId: 's1', category: 'Chess' } });
  expect(logged[1]).toEqual({ changed: ['title'], previous_title: 'old', detected_via: 'sync' });
});

test('category and language changes are reported together', async () => {
  await online();
  streams = [stream({ category: 'Music', language: 'fr' })];
  at(5 * MIN);
  await sync();
  expect(types()).toEqual(['stream_live', 'stream_updated']);
  expect(logged[1].changed).toEqual(['category', 'language']);
});

test("a stale stream list right after go-live doesn't undo the title", async () => {
  await online();
  streams = [stream({ title: 'from before' })];
  at(1 * MIN);
  await sync();
  expect(types()).toEqual(['stream_live']);
  expect(mon.state.live[USER].title).toBe('old');
});

test('a title that could not be fetched at go-live is filled in by the next check', async () => {
  channelInfo = async () => {
    throw new Error('down');
  };
  await online();
  at(1 * MIN);
  await sync();
  expect(events.map(e => [e.type, e.title])).toEqual([['stream_live', ''], ['stream_updated', 'old']]);
});

test('no update is sent before the stream_live', async () => {
  let answer!: (v: any) => void;
  channelInfo = () => new Promise(r => (answer = r));
  const going = online();
  await sync();
  expect(types()).toEqual([]);
  answer({ title: 'old', category: 'Chess', language: 'en' });
  await going;
  expect(types()).toEqual(['stream_live']);
});
