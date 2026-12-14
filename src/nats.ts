// Publishes events to NATS (core, fire-and-forget) on `<prefix>.<platform>.<type>`,
// e.g. streamer-events.youtube.stream_live. The payload is the event as JSON, the same shape as the webhook body.

import { connect, type NatsConnection } from '@nats-io/transport-node';
import { errFields, rootLog } from './log.ts';
import type { MonitorEvent } from './events.ts';

const log = rootLog.child({ component: 'nats' });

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

  constructor(
    private url: string,
    private prefix: string,
  ) {
    // Doesn't hold up startup: keeps trying in the background until the server answers, then reconnects forever.
    // While disconnected, the client buffers publishes (8 MiB) and sends them on reconnect.
    this.ready = connect({
      servers: url.split(',').map(s => s.trim()),
      name: 'streamer-events',
      waitOnFirstConnect: true,
      maxReconnectAttempts: -1,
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

  private async watch(nc: NatsConnection) {
    for await (const s of nc.status()) {
      if (s.type === 'disconnect') {
        this.connected = false;
        log.warn('disconnected', { server: s.server });
      } else if (s.type === 'reconnect') {
        this.connected = true;
        log.info('reconnected', { server: s.server });
      }
      else if (s.type === 'error') log.warn('server error', { error: String(s.error) });
    }
  }
}
