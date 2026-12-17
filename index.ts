#!/usr/bin/env bun
import { YouTubeMonitor } from './src/youtube.ts';
import { TwitchMonitor } from './src/twitch.ts';
import { EventSink } from './src/events.ts';
import { startServer, type Route } from './src/server.ts';
import { renderMetrics } from './src/metrics.ts';
import { loadConfig, type Config } from './src/config.ts';
import { splitChannels } from './src/channels.ts';
import { errFields, rootLog } from './src/log.ts';
import { createHash, timingSafeEqual } from 'node:crypto';

// usage: bun index.ts
// Configured by environment variables only (Bun also loads .env): see .env.example and src/config.ts.
// The channel list is CHANNELS (inline JSON), else the file CHANNELS_FILE (default channels.json).
const log = rootLog.child({ component: 'main' });
/** well inside Kubernetes' default 30 s termination grace period */
const SHUTDOWN_TIMEOUT = 10_000;

process.on('unhandledRejection', e => log.error('unhandled promise rejection', errFields(e, { stack: true })));
process.on('uncaughtException', e => {
  log.error('uncaught exception; exiting', errFields(e, { stack: true }));
  process.exit(1);
});

let cfg: Config;
try {
  cfg = await loadConfig();
} catch (e) {
  log.error('could not load config; copy .env.example to .env and fill it in', errFields(e));
  process.exit(1);
}

const lists = splitChannels(cfg.channels);
const hasYouTube = lists.youtube.length > 0;
const hasTwitch = lists.twitch.length > 0;

const missing = [
  !cfg.channels.length && `channels (${cfg.channelsSource} is empty)`,
  cfg.channels.length && !hasYouTube && !hasTwitch && `valid channels (none in ${cfg.channelsSource}; run validate)`,
  hasYouTube && !cfg.apiKey && 'YOUTUBE_API_KEY, for the YouTube channels',
  hasTwitch && !cfg.twitchClientId && 'TWITCH_CLIENT_ID, for the Twitch channels',
  hasTwitch && !cfg.twitchClientSecret && 'TWITCH_CLIENT_SECRET, for the Twitch channels',
  !cfg.publicUrl && 'PUBLIC_URL',
].filter(Boolean);
if (missing.length) {
  log.error('missing required config', { missing });
  process.exit(1);
}
if (!cfg.publicUrl.startsWith('https://'))
  log.warn('PUBLIC_URL is not https; pushes and their signatures will travel in plain text', { public_url: cfg.publicUrl });

const sink = new EventSink(cfg);
for (const s of lists.skipped) log.warn('skipping invalid channel entry', s);
log.info('starting', {
  channels_source: cfg.channelsSource,
  youtube_entries: lists.youtube.length,
  twitch_entries: lists.twitch.length,
  skipped_entries: lists.skipped.length,
  port: cfg.port,
  metrics_port: (cfg.metricsKey && cfg.metricsPort) || undefined,
  webhook: !!cfg.webhook,
  nats: cfg.natsUrl ? `${cfg.natsUrl} ${cfg.natsSubject}.>` : undefined,
  event_file: cfg.eventFile || undefined,
});

try {
  const youtube = hasYouTube ? new YouTubeMonitor(cfg, lists.youtube, sink) : undefined;
  const twitch = hasTwitch ? new TwitchMonitor(cfg, lists.twitch, sink) : undefined;
  if (twitch) {
    const u = new URL(twitch.callback);
    if (u.protocol !== 'https:' || (u.port && u.port !== '443'))
      throw new Error(`Twitch requires an https callback on port 443; got ${twitch.callback}`);
    if (youtube && twitch.path === youtube.path)
      throw new Error(`PUBLIC_URL and the Twitch callback both use the path ${twitch.path}; give them different paths`);
  }
  if (cfg.metricsKey && cfg.metricsKey.length < 16) throw new Error('METRICS_KEY must be at least 16 characters');
  if (cfg.metricsPort === cfg.port) throw new Error(`METRICS_PORT and PORT are both ${cfg.port}; the callback port is public, so give /metrics its own`);
  for (const m of [youtube, twitch])
    if (m && ['/livez', '/readyz'].includes(m.path)) throw new Error(`${m.path} is a probe; use another path for the callback`);

  await youtube?.init();
  await twitch?.init();

  let stopping = false;
  const startedAt = Date.now();
  const routes = new Map<string, Route>();
  // Kubernetes probes. The server starts only once the monitors are initialized, so any answer means started.
  // Neither fails when a platform's API is down: a restart wouldn't help.
  routes.set('/livez', async () => [new Response('ok'), {}]);
  routes.set('/readyz', async () => [new Response(stopping ? 'stopping' : 'ok', { status: stopping ? 503 : 200 }), {}]);
  if (youtube) routes.set(youtube.path, youtube.route);
  if (twitch) routes.set(twitch.path, twitch.route);
  const server = startServer(cfg.port, routes);
  // Prometheus text for telegraf, on a port of its own (the callback port is public), and only with
  // ?key=METRICS_KEY. Hashing both sides first gives timingSafeEqual equal lengths.
  const sha = (s: string) => createHash('sha256').update(s).digest();
  const metricsKey = cfg.metricsKey ? sha(cfg.metricsKey) : undefined;
  const metrics = cfg.metricsPort && metricsKey
    ? startServer(
        cfg.metricsPort,
        new Map<string, Route>([
          [
            '/metrics',
            async (_req, url) => {
              const key = url.searchParams.get('key');
              if (!key || !timingSafeEqual(sha(key), metricsKey)) return [new Response('forbidden', { status: 403 }), {}];
              const text = renderMetrics([...(youtube?.metrics() ?? []), ...(twitch?.metrics() ?? []), ...sink.metrics()]);
              return [new Response(text, { headers: { 'Content-Type': 'text/plain; version=0.0.4' } }), {}];
            },
          ],
        ]),
        'metrics',
      )
    : undefined;

  youtube?.run();
  twitch?.run();

  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('shutting down', { signal, uptime_s: Math.round((Date.now() - startedAt) / 1000) });
    const t0 = Date.now();
    // a hung NATS drain or disk write mustn't keep the process up until SIGKILL
    setTimeout(() => {
      log.error('shutdown timed out; exiting anyway', { timeout_ms: SHUTDOWN_TIMEOUT });
      process.exit(1);
    }, SHUTDOWN_TIMEOUT).unref();
    server.stop();
    metrics?.stop();
    await Promise.all([youtube?.stop(), twitch?.stop()]);
    await sink.close();
    log.info('shut down', { duration_ms: Date.now() - t0 });
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
} catch (e) {
  log.error('failed to start', errFields(e, { stack: true }));
  process.exit(1);
}
