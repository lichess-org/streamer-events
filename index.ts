#!/usr/bin/env bun
import { readFile } from 'node:fs/promises';
import { defaults, Monitor, type Config } from './src/monitor.ts';

// usage: bun index.ts [config.json] [@extraChannel ...]
const args = process.argv.slice(2);
const configPath = args.find(a => a.endsWith('.json')) ?? 'config.json';
const extraChannels = args.filter(a => !a.endsWith('.json'));

let fileCfg: Partial<Config> = {};
try {
  fileCfg = JSON.parse(await readFile(configPath, 'utf8'));
} catch (e) {
  if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || !extraChannels.length) {
    console.error(`could not read ${configPath}: ${(e as Error).message}`);
    console.error('copy config.example.json to config.json, or pass channels as arguments');
    process.exit(1);
  }
}

const cfg: Config = { ...defaults, ...fileCfg, channels: [...(fileCfg.channels ?? []), ...extraChannels] };
await new Monitor(cfg).start();
