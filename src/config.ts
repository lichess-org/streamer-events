import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { defaults, type Config } from './monitor.ts';

/**
 * Reads the config file and the channel list, and applies defaults and env overrides
 * (YOUTUBE_API_KEY, TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, PUBLIC_URL, WEBSUB_SECRET, PORT, CHANNELS_FILE). Does not check required fields.
 *
 * The channel list is a separate JSON file (`channelsFile`, default channels.json, relative to
 * the config file) holding an array of { lichess, channel, type } entries.
 */
export async function loadConfig(path: string): Promise<Config> {
  const fileCfg: Partial<Config> & { channels?: unknown } = JSON.parse(await readFile(path, 'utf8'));
  if (fileCfg.channels !== undefined)
    throw new Error(`${path} has a "channels" list; channels now go in their own file (channels.json by default). Move the list there and remove it from ${path}`);
  const env = process.env;
  const channelsFile = env.CHANNELS_FILE ?? resolve(dirname(path), fileCfg.channelsFile ?? defaults.channelsFile);
  return {
    ...defaults,
    ...fileCfg,
    channelsFile,
    channels: await loadChannels(channelsFile),
    apiKey: env.YOUTUBE_API_KEY ?? fileCfg.apiKey ?? '',
    twitchClientId: env.TWITCH_CLIENT_ID ?? fileCfg.twitchClientId,
    twitchClientSecret: env.TWITCH_CLIENT_SECRET ?? fileCfg.twitchClientSecret,
    publicUrl: env.PUBLIC_URL ?? fileCfg.publicUrl ?? '',
    ...(env.WEBSUB_SECRET && { secret: env.WEBSUB_SECRET }),
    ...(env.PORT && { port: Number(env.PORT) }),
  };
}

async function loadChannels(file: string): Promise<Config['channels']> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(`channel list ${file} not found; copy channels.example.json to channels.json and fill it in`);
    throw e;
  }
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch (e) {
    throw new Error(`channel list ${file} is not valid JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(list)) throw new Error(`channel list ${file} must be a JSON array of { "lichess", "channel", "type" } entries`);
  return list;
}
