import { readFile } from 'node:fs/promises';
import { defaults, type Config } from './monitor.ts';

/**
 * Reads the config file and applies defaults and env overrides
 * (YOUTUBE_API_KEY, PUBLIC_URL, WEBSUB_SECRET, PORT). Does not check required fields.
 */
export async function loadConfig(path: string): Promise<Config> {
  const fileCfg: Partial<Config> = JSON.parse(await readFile(path, 'utf8'));
  const env = process.env;
  return {
    ...defaults,
    ...fileCfg,
    channels: fileCfg.channels ?? [],
    apiKey: env.YOUTUBE_API_KEY ?? fileCfg.apiKey ?? '',
    publicUrl: env.PUBLIC_URL ?? fileCfg.publicUrl ?? '',
    ...(env.WEBSUB_SECRET && { secret: env.WEBSUB_SECRET }),
    ...(env.PORT && { port: Number(env.PORT) }),
  };
}
