import { afterEach, expect, test } from 'bun:test';
import type { Socket, TCPSocketListener } from 'bun';
import { NatsPublisher } from './nats.ts';
import { loadConfig } from './config.ts';
import { setLogLevel } from './log.ts';
import type { MonitorEvent } from './events.ts';

setLogLevel('error');

const ev = { platform: 'youtube', type: 'stream_live' } as MonitorEvent;

let server: TCPSocketListener<undefined> | undefined;
let publisher: NatsPublisher | undefined;

afterEach(async () => {
  await publisher?.close();
  server?.stop(true);
  publisher = server = undefined;
});

/** Just enough of a NATS server to log in to. It refuses the first `refusals` logins. */
function fakeServer(refusals = 0, info = {}) {
  const logins: any[] = [];
  const dials = { count: 0 };
  const published: string[] = [];
  const received: string[] = [];
  const onLine = (s: Socket<undefined>, line: string) => {
    if (line.startsWith('CONNECT ')) {
      logins.push(JSON.parse(line.slice(8)));
      if (logins.length <= refusals) {
        s.write("-ERR 'Authorization Violation'\r\n");
        s.end();
      }
    } else if (line === 'PING') s.write('PONG\r\n');
    else if (line.startsWith('PUB ')) published.push(line.split(' ')[1]!);
  };
  server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open: s => void (dials.count++, s.write(`INFO ${JSON.stringify({ server_id: 'T', version: '2.15.3', proto: 1, max_payload: 1048576, auth_required: true, ...info })}\r\n`)),
      data: (s, d) => {
        received.push(d.toString('latin1'));
        d.toString().split('\r\n').forEach(line => onLine(s, line));
      },
    },
  });
  return { url: `nats://127.0.0.1:${server.port}`, logins, published, received, dials };
}

async function until(ok: () => boolean) {
  const deadline = Date.now() + 9_000;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await Bun.sleep(10);
  }
}

test('logs in with the user and password', async () => {
  const nats = fakeServer();
  publisher = new NatsPublisher(nats.url, 'x', { user: 'me', pass: 'pw' });
  await until(() => publisher!.connected);
  expect(nats.logins[0]).toMatchObject({ user: 'me', pass: 'pw' });
});

test('sends no login without one', async () => {
  const nats = fakeServer();
  publisher = new NatsPublisher(nats.url, 'x');
  await until(() => publisher!.connected);
  expect(nats.logins[0].user).toBeUndefined();
  expect(nats.logins[0].pass).toBeUndefined();
});

test('keeps retrying a refused login, then publishes what waited', async () => {
  const nats = fakeServer(3); // the client gives up after 2 by default
  publisher = new NatsPublisher(nats.url, 'x', { user: 'me', pass: 'pw' });
  publisher.publish(ev);
  await until(() => nats.published.length > 0);
  expect(nats.logins).toHaveLength(4);
  expect(nats.published).toEqual(['x.youtube.stream_live']);
}, 10_000);

test('tls:// never logs in to a server without TLS, and keeps retrying', async () => {
  const nats = fakeServer();
  publisher = new NatsPublisher(nats.url.replace('nats://', 'tls://'), 'x', { user: 'me', pass: 'pw' });
  await until(() => nats.dials.count > 1);
  expect(nats.logins).toHaveLength(0);
  expect(publisher.connected).toBe(false);
}, 10_000);

test('asks for the cert of NATS_TLS_SERVERNAME, not of the host it dials', async () => {
  const nats = fakeServer(0, { tls_required: true });
  const url = nats.url.replace('nats://127.0.0.1', 'tls://localhost');
  publisher = new NatsPublisher(url, 'x', { user: 'me', pass: 'pw' }, 'nats.example.org');
  await until(() => nats.received.length > 0);
  expect(nats.received[0]).toContain('nats.example.org'); // the TLS hello has the name in the clear
  expect(nats.received[0]).not.toContain('localhost');
  expect(nats.logins).toHaveLength(0);
});

test('NATS_USER and NATS_PASSWORD go together', async () => {
  const base = { CHANNELS: '[]' };
  expect(await loadConfig({ ...base, NATS_USER: 'me', NATS_PASSWORD: 'pw' })).toMatchObject({ natsUser: 'me', natsPassword: 'pw' });
  expect((await loadConfig(base)).natsUser).toBeUndefined();
  await expect(loadConfig({ ...base, NATS_USER: 'me' })).rejects.toThrow('must be set together');
  await expect(loadConfig({ ...base, NATS_PASSWORD: 'pw' })).rejects.toThrow('must be set together');
});
