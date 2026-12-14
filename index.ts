#!/usr/bin/env bun
import { readFile } from 'node:fs/promises';
import { defaults, Monitor, type Config } from './src/monitor.ts';

// usage: bun index.ts [config.json]
// YOUTUBE_API_KEY, PUBLIC_URL, WEBSUB_SECRET and PORT env vars override the config file.
const configPath = process.argv[2] ?? 'config.json';

let fileCfg: Partial<Config>;
try {
  fileCfg = JSON.parse(await readFile(configPath, 'utf8'));
} catch (e) {
  console.error(`could not read ${configPath}: ${(e as Error).message}`);
  console.error('copy config.example.json to config.json and fill it in');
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

const missing = [
  !cfg.channels.length && 'channels',
  !cfg.apiKey && 'apiKey (or YOUTUBE_API_KEY)',
  !cfg.publicUrl && 'publicUrl (or PUBLIC_URL)',
].filter(Boolean);
if (missing.length) {
  console.error(`missing config: ${missing.join(', ')}`);
  process.exit(1);
}
if (!cfg.publicUrl.startsWith('https://')) console.error('warning: publicUrl should be https so pushes are not sent in plain text');

await new Monitor(cfg).start();
