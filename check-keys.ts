#!/usr/bin/env bun
// Checks that the configured credentials work: the YouTube API key and the Twitch client id/secret.
//
// usage: bun check-keys.ts [config.json] [--json]   (default: $STREAMER_EVENTS_CONFIG, else config.json)
//   --json  machine-readable result on stdout
//
// Costs 1 YouTube quota unit (one videos.list call). For Twitch it requests an app access token,
// which costs no rate-limit points. A platform is checked when it has credentials or channels.
//
// exit code: 0 = every checked credential works (a used-up YouTube quota counts as working),
//            1 = a credential is missing, rejected or couldn't be checked, 2 = could not run

import { loadConfig, type Config } from './src/config.ts';
import { splitChannels } from './src/channels.ts';
import { setLogLevel } from './src/log.ts';
import { ApiError, YouTubeApi } from './src/youtube-api.ts';
import { TwitchApi, TwitchApiError } from './src/twitch-api.ts';
import { defaultConfigPath } from './src/util.ts';

type Status = 'ok' | 'quota_exceeded' | 'missing' | 'invalid' | 'api_error' | 'unreachable';

interface Result {
  platform: 'youtube' | 'twitch';
  status: Status;
  ok: boolean;
  /** what was checked, or why it failed; the platform's own message when there is one */
  detail: string;
  duration_ms?: number;
}

const args = process.argv.slice(2);
const json = args.includes('--json');
const configPath = args.find(a => !a.startsWith('--')) ?? defaultConfigPath();
if (!process.env.LOG_LEVEL) setLogLevel('error'); // keep the API clients' warnings out of the report

const useColor = !json && process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const red = c('31'), yellow = c('33'), green = c('32'), dim = c('90'), bold = c('1');

let cfg: Config;
try {
  cfg = await loadConfig(configPath);
} catch (e) {
  const msg = (e as Error).message;
  if (json) console.log(JSON.stringify({ ok: false, fatal: msg }, null, 2));
  else console.error(`${red('error:')} ${msg.includes(configPath) || msg.startsWith('channel list') ? msg : `could not read ${configPath}: ${msg}`}`);
  process.exit(2);
}

const lists = splitChannels(cfg.channels);
const checks: Promise<Result>[] = [];
if (cfg.apiKey || lists.youtube.length) checks.push(checkYouTube());
if (cfg.twitchClientId || cfg.twitchClientSecret || lists.twitch.length) checks.push(checkTwitch());
const results = await Promise.all(checks);
const ok = results.length > 0 && results.every(r => r.ok);

if (json) {
  console.log(JSON.stringify({ ok, config: configPath, results }, null, 2));
} else {
  const out = [bold('Credential check'), dim(`config: ${configPath}`), ''];
  if (!results.length) out.push(red('No credentials and no channels configured, so there is nothing to check.'));
  for (const r of results) {
    const mark = r.status === 'ok' ? green('✓') : r.ok ? yellow('!') : red('✗');
    const color = r.status === 'ok' ? (s: string) => s : r.ok ? yellow : red;
    out.push(`  ${mark} ${r.platform.padEnd(8)} ${color(r.detail)}${r.duration_ms === undefined ? '' : dim(` (${r.duration_ms} ms)`)}`);
  }
  out.push('');
  out.push(ok ? green('✓ credentials work') : red('✗ credentials need attention'));
  console.log(out.join('\n'));
}
process.exit(ok ? 0 : 1);

async function checkYouTube(): Promise<Result> {
  const platform = 'youtube';
  if (!cfg.apiKey)
    return { platform, status: 'missing', ok: false, detail: `YouTube channels are listed (${lists.youtube.length}) but no API key is set (apiKey or YOUTUBE_API_KEY)` };
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  try {
    await new YouTubeApi(cfg.apiKey).videos(['jNQXAC9IVRw']); // any public video; 1 unit
    return { platform, status: 'ok', ok: true, detail: 'API key works', duration_ms: ms() };
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.quotaExceeded)
        return { platform, status: 'quota_exceeded', ok: true, detail: `API key works, but today's quota is used up (resets at midnight Pacific): ${e.message}`, duration_ms: ms() };
      if ([400, 401, 403].includes(e.status))
        return { platform, status: 'invalid', ok: false, detail: `API key rejected: ${e.message.replace(/\.$/, '')}. Check the key, and that YouTube Data API v3 is enabled for it.`, duration_ms: ms() };
      return { platform, status: 'api_error', ok: false, detail: `couldn't check the key: ${e.message}`, duration_ms: ms() };
    }
    return { platform, status: 'unreachable', ok: false, detail: `couldn't reach the YouTube API: ${(e as Error).message}`, duration_ms: ms() };
  }
}

async function checkTwitch(): Promise<Result> {
  const platform = 'twitch';
  const missing = [!cfg.twitchClientId && 'twitchClientId (or TWITCH_CLIENT_ID)', !cfg.twitchClientSecret && 'twitchClientSecret (or TWITCH_CLIENT_SECRET)'].filter(Boolean);
  if (missing.length) return { platform, status: 'missing', ok: false, detail: `not set: ${missing.join(', ')}` };
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  try {
    await new TwitchApi(cfg.twitchClientId!, cfg.twitchClientSecret!).auth();
    return { platform, status: 'ok', ok: true, detail: 'client id and secret work (got an app access token)', duration_ms: ms() };
  } catch (e) {
    if (e instanceof TwitchApiError) {
      if (e.status >= 400 && e.status < 500)
        return { platform, status: 'invalid', ok: false, detail: `client id or secret rejected: ${e.message}`, duration_ms: ms() };
      return { platform, status: 'api_error', ok: false, detail: `couldn't check the credentials: ${e.message}`, duration_ms: ms() };
    }
    return { platform, status: 'unreachable', ok: false, detail: `couldn't reach Twitch: ${(e as Error).message}`, duration_ms: ms() };
  }
}
