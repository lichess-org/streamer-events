// Publishes events to NATS (core, fire-and-forget) on `<prefix>.<platform>.<type>`,
// e.g. streamer-events.youtube.stream_live. The payload is the event as JSON, the same shape as the webhook body.

import { connect, type NatsConnection, type TlsOptions } from '@nats-io/transport-node';
import { errFields, rootLog } from './log.ts';
import type { MonitorEvent } from './events.ts';

const log = rootLog.child({ component: 'nats' });
/** ms before the same connection error is logged again; the client retries every 2 s */
const REPEAT_ERROR = 60_000;

export class NatsPublisher {
  private nc?: NatsConnection;
  /** resolves once the first connection is up; publishes made before then wait on it */
  private ready: Promise<NatsConnection | undefined>;
  /** events waiting for the first connection */
  waiting = 0;
  /** counters since the last takeCounters() */
  private counts = { published: 0, failed: 0 };
  /** connected right now (false while reconnecting) */
  connected = false;
  private lastError = { text: '', at: 0 };

  constructor(
    private url: string,
    private prefix: string,
    login: { user?: string; pass?: string } = {},
    tlsServername?: string,
  ) {
    // Doesn't hold up startup: keeps trying in the background until the server answers, then reconnects forever.
    // While disconnected, the client buffers publishes (8 MiB) and sends them on reconnect.
    this.ready = connect({
      servers: url.split(',').map(s => s.trim()),
      name: 'streamer-events',
      ...(login.user ? login : {}),
      // The client ignores the scheme and takes TLS only if the server offers it, so tls:// has to insist.
      // servername isn't in the client's types, but it passes it on to node:tls, over the host in the URL.
      ...(tlsServername ? { tls: { servername: tlsServername } as TlsOptions } : url.includes('tls://') ? { tls: {} } : {}),
      waitOnFirstConnect: ({ server, error }) => {
        this.logError('could not connect yet; retrying', error, { server });
        return true;
      },
      maxReconnectAttempts: -1,
      // Without it, the client gives up for good when its login is refused twice in a row, such as while the
      // password is being changed on the server.
      ignoreAuthErrorAbort: true,
    }).then(
      nc => {
        this.nc = nc;
        this.connected = true;
        log.info('connected', { server: nc.getServer() });
        this.watch(nc);
        return nc;
      },
      e => {
        log.error('could not connect; events will not be published', { url, ...errFields(e) });
        return undefined;
      },
    );
  }

  subject(ev: MonitorEvent): string {
    return `${this.prefix}.${ev.platform}.${ev.type}`;
  }

  publish(ev: MonitorEvent) {
    const subject = this.subject(ev);
    const send = (nc: NatsConnection | undefined) => {
      if (!nc) {
        this.counts.failed++;
        return log.warn('event not published: no NATS connection', { subject, event_type: ev.type });
      }
      try {
        nc.publish(subject, JSON.stringify(ev));
        this.counts.published++;
        log.debug('published', { subject });
      } catch (e) {
        this.counts.failed++;
        log.warn('publish failed', { subject, ...errFields(e) });
      }
    };
    if (this.nc) return send(this.nc);
    this.waiting++;
    log.info('not connected to NATS yet; event will be published once connected', { subject, waiting: this.waiting });
    void this.ready.then(nc => {
      this.waiting--;
      send(nc);
    });
  }

  /** Sends anything buffered and closes the connection. */
  async close() {
    if (this.waiting) log.warn('closing before NATS ever connected; events not published', { events: this.waiting });
    const nc = this.nc;
    if (!nc || nc.isClosed()) return;
    try {
      await nc.drain();
    } catch (e) {
      log.warn('drain failed', errFields(e));
    }
  }

  /** Publish counts since the last call. Published means handed to the client, which buffers while disconnected. */
  takeCounters() {
    const c = this.counts;
    this.counts = { published: 0, failed: 0 };
    return c;
  }

  private logError(msg: string, e: Error, fields: Record<string, unknown> = {}) {
    const text = `${msg} ${e}`;
    if (text === this.lastError.text && Date.now() - this.lastError.at < REPEAT_ERROR) return;
    this.lastError = { text, at: Date.now() };
    log.warn(msg, { ...fields, ...errFields(e) });
  }

  private async watch(nc: NatsConnection) {
    for await (const s of nc.status()) {
      if (s.type === 'disconnect') {
        this.connected = false;
        log.warn('disconnected', { server: s.server });
      } else if (s.type === 'reconnect') {
        this.connected = true;
        log.info('reconnected', { server: s.server });
      }
      else if (s.type === 'error') this.logError('server error', s.error);
    }
  }
}
