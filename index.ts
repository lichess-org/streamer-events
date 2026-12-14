#!/usr/bin/env bun
import { YouTubeMonitor } from './src/youtube.ts';
import { TwitchMonitor } from './src/twitch.ts';
import { EventSink } from './src/events.ts';
import { startServer, type Route } from './src/server.ts';
import { loadConfig, type Config } from './src/config.ts';
import { splitChannels } from './src/channels.ts';
import { errFields, rootLog, setLogLevel } from './src/log.ts';
import { defaultConfigPath } from './src/util.ts';

// usage: bun index.ts [config.json]   (default: $STREAMER_EVENTS_CONFIG, else config.json)
// The channel list is read from channels.json (or `channelsFile` in the config).
// Env vars override the config file: YOUTUBE_API_KEY, TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET,
// PUBLIC_URL, WEBSUB_SECRET, PORT, CHANNELS_FILE, LOG_LEVEL.
const log = rootLog.child({ component: 'main' });

process.on('unhandledRejection', e => log.error('unhandled promise rejection', errFields(e)));
process.on('uncaughtException', e => {
  log.error('uncaught exception; exiting', { ...errFields(e), stack: e.stack });
  process.exit(1);
});

const configPath = process.argv[2] ?? defaultConfigPath();
let cfg: Config;
try {
  cfg = await loadConfig(configPath);
} catch (e) {
  log.error('could not read config; copy config.example.json to config.json and channels.example.json to channels.json, and fill them in', {
    file: configPath,
    ...errFields(e),
  });
  process.exit(1);
}

if (!process.env.LOG_LEVEL) setLogLevel(cfg.logLevel);

const lists = splitChannels(cfg.channels);
const hasYouTube = lists.youtube.length > 0;
const hasTwitch = lists.twitch.length > 0;

const missing = [
  !cfg.channels.length && `channels (${cfg.channelsFile} is empty)`,
  cfg.channels.length && !hasYouTube && !hasTwitch && `valid channels (none in ${cfg.channelsFile}; run validate)`,
  hasYouTube && !cfg.apiKey && 'apiKey (or YOUTUBE_API_KEY), for the YouTube channels',
  hasTwitch && !cfg.twitchClientId && 'twitchClientId (or TWITCH_CLIENT_ID), for the Twitch channels',
  hasTwitch && !cfg.twitchClientSecret && 'twitchClientSecret (or TWITCH_CLIENT_SECRET), for the Twitch channels',
  !cfg.publicUrl && 'publicUrl (or PUBLIC_URL)',
].filter(Boolean);
if (missing.length) {
  log.error('missing required config', { file: configPath, missing });
  process.exit(1);
}
if (!cfg.publicUrl.startsWith('https://'))
  log.warn('publicUrl is not https; pushes and their signatures will travel in plain text', { public_url: cfg.publicUrl });

const sink = new EventSink(cfg);
for (const s of lists.skipped) log.warn('skipping invalid channel entry', s);
log.info('starting', {
  channels_file: cfg.channelsFile,
  youtube_entries: lists.youtube.length,
  twitch_entries: lists.twitch.length,
  skipped_entries: lists.skipped.length,
  port: cfg.port,
  webhook: !!cfg.webhook,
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
      throw new Error(`publicUrl and the Twitch callback both use the path ${twitch.path}; give them different paths`);
  }

  await youtube?.init();
  await twitch?.init();

  const routes = new Map<string, Route>();
  if (youtube) routes.set(youtube.path, youtube.route);
  if (twitch) routes.set(twitch.path, twitch.route);
  const server = startServer(cfg.port, routes);

  youtube?.run();
  twitch?.run();

  let stopping = false;
  const startedAt = Date.now();
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('shutting down', { signal, uptime_s: Math.round((Date.now() - startedAt) / 1000) });
    server.stop();
    await Promise.all([youtube?.stop(), twitch?.stop()]);
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
} catch (e) {
  log.error('failed to start', { ...errFields(e), stack: (e as Error).stack });
  process.exit(1);
}
