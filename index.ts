#!/usr/bin/env bun
import { readFile } from 'node:fs/promises';
import { defaults, Monitor, type Config } from './src/monitor.ts';
import { errFields, rootLog, setLogLevel } from './src/log.ts';

// usage: bun index.ts [config.json]
// YOUTUBE_API_KEY, PUBLIC_URL, WEBSUB_SECRET, PORT and LOG_LEVEL env vars override the config file.
const log = rootLog.child({ component: 'main' });

process.on('unhandledRejection', e => log.error('unhandled promise rejection', errFields(e)));
process.on('uncaughtException', e => {
  log.error('uncaught exception; exiting', { ...errFields(e), stack: e.stack });
  process.exit(1);
});

const configPath = process.argv[2] ?? 'config.json';
let fileCfg: Partial<Config>;
try {
  fileCfg = JSON.parse(await readFile(configPath, 'utf8'));
} catch (e) {
  log.error('could not read config; copy config.example.json to config.json and fill it in', { file: configPath, ...errFields(e) });
  process.exit(1);
}

const env = process.env;
const cfg: Config = {
  ...defaults,
  ...fileCfg,
  channels: fileCfg.channels ?? [],
  apiKey: env.YOUTUBE_API_KEY ?? fileCfg.apiKey ?? '',
  publicUrl: env.PUBLIC_URL ?? fileCfg.publicUrl ?? '',
  ...(env.WEBSUB_SECRET && { secret: env.WEBSUB_SECRET }),
  ...(env.PORT && { port: Number(env.PORT) }),
};
if (!env.LOG_LEVEL) setLogLevel(cfg.logLevel);

const missing = [
  !cfg.channels.length && 'channels',
  !cfg.apiKey && 'apiKey (or YOUTUBE_API_KEY)',
  !cfg.publicUrl && 'publicUrl (or PUBLIC_URL)',
].filter(Boolean);
if (missing.length) {
  log.error('missing required config', { file: configPath, missing });
  process.exit(1);
}
if (!cfg.publicUrl.startsWith('https://'))
  log.warn('publicUrl is not https; pushes and their signatures will travel in plain text', { public_url: cfg.publicUrl });

try {
  await new Monitor(cfg).start();
} catch (e) {
  log.error('failed to start', { ...errFields(e), stack: (e as Error).stack });
  process.exit(1);
}
