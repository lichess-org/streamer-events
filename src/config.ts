import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { ChannelConfig } from './channels.ts';

export interface Config {
  /** channels to watch, loaded from `channelsFile`: { lichess: username, channel: UC… id / @handle / URL, type: "youtube" } */
  channels: ChannelConfig[];
  /** JSON file with the channel list; relative paths are relative to the config file */
  channelsFile: string;
  /** YouTube Data API v3 key */
  apiKey: string;
  /** public HTTPS URL that reaches this process's server; the hub POSTs notifications here */
  publicUrl: string;
  /** local port the callback server listens on */
  port: number;
  /** HMAC secret for push signatures; generated and saved in the state file if unset */
  secret?: string;
  /** subscription lease requested from the hub */
  leaseSeconds: number;
  /** seconds between checks of a scheduled stream inside the fast window */
  upcomingFastInterval: number;
  /** seconds before scheduled start at which fast checks begin */
  upcomingFastWindow: number;
  /** seconds between checks of a scheduled stream before the fast window */
  upcomingSlowInterval: number;
  /** seconds between checks of a live stream, to detect when it ends */
  liveCheckInterval: number;
  /** on startup, read each channel's feed to catch anything missed while not running */
  startupSweep: boolean;
  /** emit video_uploaded for regular uploads */
  logUploads: boolean;
  /** events as JSON lines (camelCase, same shape as the webhook body); "" disables */
  eventFile: string;
  stateFile: string;
  /** POST each event as JSON to this URL */
  webhook?: string;
  /** debug | info | warn | error (LOG_LEVEL env var wins) */
  logLevel?: string;
  /** seconds between `stats` log lines; 0 disables */
  statsInterval: number;

  /** Twitch app credentials (dev.twitch.tv/console); needed only for twitch entries */
  twitchClientId?: string;
  twitchClientSecret?: string;
  /** public HTTPS URL (port 443) for Twitch EventSub; default: `/eventsub` on publicUrl's host */
  twitchPublicUrl?: string;
  /** HMAC secret for EventSub (10–100 chars); generated and saved in the Twitch state file if unset */
  twitchSecret?: string;
  twitchStateFile: string;
  /** seconds between checks of every Twitch channel's live status, to catch missed notifications; 0 disables */
  twitchSyncInterval: number;
}

export const defaults: Omit<Config, 'channels' | 'apiKey' | 'publicUrl'> = {
  channelsFile: 'channels.json',
  port: 8080,
  leaseSeconds: 432000,
  upcomingFastInterval: 10,
  upcomingFastWindow: 600,
  upcomingSlowInterval: 1800,
  liveCheckInterval: 120,
  startupSweep: true,
  logUploads: true,
  eventFile: 'events.jsonl',
  stateFile: 'state.json',
  statsInterval: 60,
  twitchStateFile: 'twitch-state.json',
  twitchSyncInterval: 300,
};

/**
 * Reads the config file and the channel list, and applies defaults and env overrides
 * (YOUTUBE_API_KEY, TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, PUBLIC_URL, WEBSUB_SECRET, PORT, CHANNELS_FILE). Does not check required fields.
 *
 * The channel list is a separate JSON file (`channelsFile`, default channels.json, relative to
 * the config file) holding an array of { lichess, channel, type } entries.
 */
export async function loadConfig(path: string): Promise<Config> {
  const fileCfg: Partial<Config> = JSON.parse(await readFile(path, 'utf8'));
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
