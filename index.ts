#!/usr/bin/env bun
import { YouTubeMonitor } from './src/youtube.ts';
import { TwitchMonitor } from './src/twitch.ts';
import { EventSink } from './src/events.ts';
import { startServer, type Route } from './src/server.ts';
import { loadConfig, type Config } from './src/config.ts';
import { splitChannels } from './src/channels.ts';
import { errFields, rootLog } from './src/log.ts';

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
  for (const m of [youtube, twitch])
    if (m?.path === '/healthz') throw new Error('/healthz is the health check; use another path for the callback');

  await youtube?.init();
  await twitch?.init();

  let stopping = false;
  const startedAt = Date.now();
  const routes = new Map<string, Route>();
  // For Kubernetes probes: 200 while running, 503 once shutting down. It doesn't fail when a
  // platform's API is down, since restarting wouldn't help; the body says how things are.
  routes.set('/healthz', async req => {
    const body = {
      ok: !stopping,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      youtube: youtube?.health(),
      twitch: twitch?.health(),
      outputs: sink.health(),
    };
    const res = req.method === 'HEAD' ? new Response(null, { status: stopping ? 503 : 200 }) : Response.json(body, { status: stopping ? 503 : 200 });
    return [res, {}];
  });
  if (youtube) routes.set(youtube.path, youtube.route);
  if (twitch) routes.set(twitch.path, twitch.route);
  const server = startServer(cfg.port, routes);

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
