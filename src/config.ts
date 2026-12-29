import { readFile } from 'node:fs/promises';
import type { ChannelConfig } from './channels.ts';

export interface Config {
  /** channels to watch: { lichess: username, channel: UC… id / @handle / URL / Twitch id, type } */
  channels: ChannelConfig[];
  /** where the channel list came from: "CHANNELS" or the file it was read from */
  channelsSource: string;
  /** YouTube Data API v3 key */
  apiKey: string;
  /** public HTTPS URL that reaches this process's server; the hub POSTs notifications here */
  publicUrl: string;
  /** local port the callback server listens on */
  port: number;
  /** local port for /metrics (Prometheus text), kept off the callback port, which is public; 0 disables */
  metricsPort: number;
  /** /metrics answers only with ?key=<this>; without it, /metrics is off */
  metricsKey?: string;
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
  /** publish each event to these NATS servers (comma-separated nats:// URLs) */
  natsUrl?: string;
  /** NATS login, both or neither; the client ignores user:password in natsUrl */
  natsUser?: string;
  natsPassword?: string;
  /** name to check the NATS servers' cert for, instead of the host in natsUrl */
  natsTlsServername?: string;
  /** NATS subjects are `<natsSubject>.<platform>.<type>`, e.g. streamer-events.youtube.stream_live */
  natsSubject: string;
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

type Env = Record<string, string | undefined>;

/** Every environment variable the monitor reads, with its default ("" = none). LOG_LEVEL and LOG_FORMAT are read by log.ts. */
export const envVars = {
  CHANNELS: '',
  CHANNELS_FILE: 'channels.json',
  YOUTUBE_API_KEY: '',
  TWITCH_CLIENT_ID: '',
  TWITCH_CLIENT_SECRET: '',
  PUBLIC_URL: '',
  TWITCH_PUBLIC_URL: '',
  WEBSUB_SECRET: '',
  TWITCH_SECRET: '',
  PORT: '8080',
  METRICS_PORT: '9102',
  METRICS_KEY: '',
  LEASE_SECONDS: '432000',
  UPCOMING_FAST_INTERVAL: '10',
  UPCOMING_FAST_WINDOW: '600',
  UPCOMING_SLOW_INTERVAL: '1800',
  LIVE_CHECK_INTERVAL: '120',
  STARTUP_SWEEP: 'true',
  LOG_UPLOADS: 'true',
  EVENT_FILE: 'events.jsonl',
  STATE_FILE: 'state.json',
  TWITCH_STATE_FILE: 'twitch-state.json',
  TWITCH_SYNC_INTERVAL: '300',
  STATS_INTERVAL: '60',
  WEBHOOK: '',
  NATS_URL: '',
  NATS_USER: '',
  NATS_PASSWORD: '',
  NATS_TLS_SERVERNAME: '',
  NATS_SUBJECT: 'streamer-events',
} as const;
type Var = keyof typeof envVars;

/**
 * Builds the config from environment variables (see `envVars` for names and defaults; Bun also
 * loads a `.env` file from the working directory). Does not check required fields.
 *
 * The channel list is a JSON array of { lichess, channel, type } entries, given inline in CHANNELS
 * or read from CHANNELS_FILE (default channels.json) when CHANNELS is unset.
 */
export async function loadConfig(env: Env = process.env): Promise<Config> {
  const errors: string[] = [];
  const str = (name: Var): string => env[name]?.trim() || envVars[name];
  const opt = (name: Var): string | undefined => str(name) || undefined;
  const int = (name: Var): number => {
    const v = str(name);
    const n = Number(v);
    if (!/^\d+$/.test(v) || !Number.isSafeInteger(n)) errors.push(`${name} must be a whole number of 0 or more, got ${JSON.stringify(v)}`);
    return n;
  };
  const bool = (name: Var): boolean => {
    const v = str(name).toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(v)) return true;
    if (['false', '0', 'no', 'off'].includes(v)) return false;
    errors.push(`${name} must be true or false, got ${JSON.stringify(v)}`);
    return false;
  };

  const cfg: Omit<Config, 'channels' | 'channelsSource'> = {
    apiKey: str('YOUTUBE_API_KEY'),
    twitchClientId: opt('TWITCH_CLIENT_ID'),
    twitchClientSecret: opt('TWITCH_CLIENT_SECRET'),
    publicUrl: str('PUBLIC_URL'),
    twitchPublicUrl: opt('TWITCH_PUBLIC_URL'),
    secret: opt('WEBSUB_SECRET'),
    twitchSecret: opt('TWITCH_SECRET'),
    port: int('PORT'),
    metricsPort: int('METRICS_PORT'),
    metricsKey: opt('METRICS_KEY'),
    leaseSeconds: int('LEASE_SECONDS'),
    upcomingFastInterval: int('UPCOMING_FAST_INTERVAL'),
    upcomingFastWindow: int('UPCOMING_FAST_WINDOW'),
    upcomingSlowInterval: int('UPCOMING_SLOW_INTERVAL'),
    liveCheckInterval: int('LIVE_CHECK_INTERVAL'),
    startupSweep: bool('STARTUP_SWEEP'),
    logUploads: bool('LOG_UPLOADS'),
    // EVENT_FILE="" disables the event file, so an explicit empty value is kept
    eventFile: env.EVENT_FILE !== undefined ? env.EVENT_FILE.trim() : envVars.EVENT_FILE,
    stateFile: str('STATE_FILE'),
    twitchStateFile: str('TWITCH_STATE_FILE'),
    twitchSyncInterval: int('TWITCH_SYNC_INTERVAL'),
    statsInterval: int('STATS_INTERVAL'),
    webhook: opt('WEBHOOK'),
    natsUrl: opt('NATS_URL'),
    natsUser: opt('NATS_USER'),
    natsPassword: opt('NATS_PASSWORD'),
    natsTlsServername: opt('NATS_TLS_SERVERNAME'),
    natsSubject: str('NATS_SUBJECT'),
  };
  if (!cfg.natsUser !== !cfg.natsPassword) errors.push('NATS_USER and NATS_PASSWORD must be set together');
  if (errors.length) throw new Error(`invalid environment: ${errors.join('; ')}`);

  const inline = env.CHANNELS?.trim();
  const channelsSource = inline ? 'CHANNELS' : str('CHANNELS_FILE');
  const channels = parseChannels(inline || (await readChannelsFile(channelsSource)), channelsSource);
  return { ...cfg, channels, channelsSource };
}

async function readChannelsFile(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(`channel list ${file} not found; set CHANNELS, or copy channels.example.json to channels.json and fill it in`);
    throw e;
  }
}

function parseChannels(text: string, source: string): ChannelConfig[] {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch (e) {
    throw new Error(`channel list ${source} is not valid JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(list)) throw new Error(`channel list ${source} must be a JSON array of { "lichess", "channel", "type" } entries`);
  return list;
}
