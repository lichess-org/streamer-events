#!/usr/bin/env bun
// Checks every entry in the channel list (CHANNELS or channels.json) against the YouTube Data API and the
// Twitch API, and prints a report.
//
// usage: bun validate.ts [--json | --csv] [--verbose]   (reads the same env vars as the monitor)
//   --json     machine-readable report on stdout
//   --csv      the problem entries as CSV on stdout, one row each
//   --verbose  also list the valid channels
//
// exit code: 0 = no errors (warnings allowed), 1 = some channels have errors, 2 = could not run

import { ApiError, YouTubeApi, type ChannelInfo } from './src/youtube-api.ts';
import { loadConfig } from './src/config.ts';
import { describeEntry, parseConfigEntry } from './src/channels.ts';
import { mapConcurrent } from './src/util.ts';
import { setLogLevel } from './src/log.ts';
import { TwitchApi, TwitchApiError } from './src/twitch-api.ts';

type ProblemCode =
  | 'invalid_format'
  | 'not_found'
  | 'lookup_failed'
  | 'not_checked'
  | 'duplicate_entry'
  | 'duplicate_channel'
  | 'no_videos'
  | 'other_type';

const severity: Record<ProblemCode, 'error' | 'warning'> = {
  invalid_format: 'error',
  not_found: 'error',
  lookup_failed: 'error',
  not_checked: 'error',
  duplicate_entry: 'warning',
  duplicate_channel: 'warning',
  no_videos: 'warning',
  other_type: 'warning',
};

const titles: Record<ProblemCode, string> = {
  invalid_format: 'invalid entry',
  not_found: 'channel not found',
  lookup_failed: 'lookup failed',
  not_checked: 'not checked',
  duplicate_entry: 'entry listed twice',
  duplicate_channel: 'channel listed twice',
  no_videos: 'no public videos',
  other_type: 'unsupported type',
};

const platformName = (p: Result['platform']) => (p === 'twitch' ? 'Twitch' : 'YouTube');

/** the per-entry heading, naming the platform where it matters ("YouTube channel not found") */
function problemTitle(r: Result): string {
  if (r.problem === 'not_found') return r.platform === 'twitch' ? 'Twitch user not found' : 'YouTube channel not found';
  if (r.problem === 'lookup_failed') return `${platformName(r.platform)} lookup failed`;
  return titles[r.problem!];
}

interface Result {
  /** 1-based position in the channels list */
  index: number;
  /** "lichess (channel)" */
  input: string;
  lichess?: string;
  /** the entry's `channel` as written */
  channel?: string;
  platform?: 'youtube' | 'twitch';
  status: 'ok' | 'error' | 'warning';
  problem?: ProblemCode;
  /** what is wrong */
  reason?: string;
  /** what to do about it */
  fix?: string;
  channelId?: string;
  channelName?: string;
  handle?: string;
  /** Twitch login */
  login?: string;
  videoCount?: number;
}

// ---------- args ----------

const args = process.argv.slice(2);
const json = args.includes('--json');
const csv = args.includes('--csv');
const verbose = args.includes('--verbose');
if (!process.env.LOG_LEVEL) setLogLevel('error'); // keep API warnings out of the report

const useColor = !json && process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string | number) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const red = c('31'), yellow = c('33'), green = c('32'), dim = c('90'), bold = c('1');

function fatal(msg: string): never {
  if (json) console.log(JSON.stringify({ ok: false, fatal: msg }, null, 2));
  else console.error(`${red('error:')} ${msg}`);
  process.exit(2);
}

if (json && csv) fatal('use either --json or --csv, not both');

// ---------- load ----------

let cfg;
try {
  cfg = await loadConfig();
} catch (e) {
  fatal((e as Error).message);
}
if (!cfg.channels.length) fatal(`no channels listed in ${cfg.channelsSource}`);
const api = new YouTubeApi(cfg.apiKey);
const entries: unknown[] = cfg.channels;
const results: Result[] = entries.map((raw, i) => ({ index: i + 1, input: describeEntry(raw), status: 'ok' }));

function flag(r: Result, problem: ProblemCode, reason: string, fix: string) {
  r.status = severity[problem];
  r.problem = problem;
  r.reason = reason;
  r.fix = fix;
}

const quotaFix = 'run validate again after midnight Pacific time, when the YouTube quota resets';
const notFoundFix = (r: Result, url?: string) =>
  `${url ? `open ${url} to check it, then correct` : 'correct'} the channel for ${r.lichess} in ${cfg.channelsSource}, or remove the entry (until then the monitor skips it)`;

// ---------- 1. format and duplicate entries ----------

let handleEntries = 0;
const firstByKey = new Map<string, Result>();
const idLookups = new Map<string, Result[]>();
const handleLookups = new Map<string, Result[]>();
const twitchIdLookups = new Map<string, Result[]>();
const twitchLoginLookups = new Map<string, Result[]>();
const add = (map: Map<string, Result[]>, k: string, r: Result) => map.set(k, [...(map.get(k) ?? []), r]);

for (const [i, raw] of entries.entries()) {
  const r = results[i]!;
  const entry = parseConfigEntry(raw);
  r.lichess = entry.lichess;
  r.channel = entry.channel;
  if (entry.kind === 'invalid') {
    flag(r, 'invalid_format', entry.reason,
      `correct this entry in ${cfg.channelsSource}, or remove it (until then the monitor skips it); see channels.example.json for the format`);
    continue;
  }
  if (entry.kind === 'other_type') {
    flag(r, 'other_type', `type "${entry.type}" is not supported, so the monitor skips this entry`,
      `set "type" to "youtube" or "twitch", or remove the entry`);
    continue;
  }
  r.platform = entry.kind === 'twitch' ? 'twitch' : 'youtube';
  if (entry.kind === 'handle') handleEntries++;
  const key =
    entry.kind === 'id' ? `yt:${entry.channelId}`
    : entry.kind === 'handle' ? `yt:${entry.handle.toLowerCase()}`
    : entry.userId ? `tw:${entry.userId}`
    : `tw:@${entry.login}`;
  const first = firstByKey.get(key);
  if (first) {
    const sameUser = first.lichess?.toLowerCase() === r.lichess?.toLowerCase();
    if (sameUser)
      flag(r, 'duplicate_entry', `${r.lichess}'s ${platformName(r.platform)} channel ${r.channel} is already listed at #${first.index}`,
        `delete this entry (#${r.index}); #${first.index} already covers it`);
    else
      flag(r, 'duplicate_entry', `${platformName(r.platform)} channel ${r.channel} is also listed for ${first.lichess} at #${first.index}; its streams are reported only as ${first.lichess}'s`,
        `work out whose channel it is: keep that user's entry and delete the other (#${first.index} or #${r.index})`);
    continue;
  }
  firstByKey.set(key, r);
  if (entry.kind === 'id') add(idLookups, entry.channelId, r);
  else if (entry.kind === 'handle') add(handleLookups, entry.handle, r);
  else if (entry.userId) add(twitchIdLookups, entry.userId, r);
  else add(twitchLoginLookups, entry.login!, r);
}

// entries for a platform without credentials can't be checked
if (!cfg.apiKey)
  for (const r of [...idLookups.values(), ...handleLookups.values()].flat())
    flag(r, 'not_checked', 'no YouTube API key is set, so this channel could not be looked up', 'set YOUTUBE_API_KEY and run validate again');
if (!cfg.twitchClientId || !cfg.twitchClientSecret)
  for (const r of [...twitchIdLookups.values(), ...twitchLoginLookups.values()].flat())
    flag(r, 'not_checked', 'no Twitch credentials are set, so this channel could not be looked up', 'set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET and run validate again');
if (!cfg.apiKey) {
  idLookups.clear();
  handleLookups.clear();
}
if (!cfg.twitchClientId || !cfg.twitchClientSecret) {
  twitchIdLookups.clear();
  twitchLoginLookups.clear();
}

// ---------- 2. look up ----------

let quotaHit = false;
const started = Date.now();
const total = idLookups.size + handleLookups.size;
let done = 0;
const showProgress = !json && process.stderr.isTTY && handleLookups.size > 50;
const progress = () => {
  if (showProgress) process.stderr.write(`\r${dim(`checking ${done}/${total}…`)}`);
};

function onApiError(e: unknown, rs: Result[]) {
  if (e instanceof ApiError && e.quotaExceeded) {
    quotaHit = true;
    for (const r of rs) flag(r, 'not_checked', 'the daily YouTube API quota ran out before this channel was looked up', quotaFix);
    return;
  }
  // a bad or restricted key fails every request: stop rather than blame every channel
  if (e instanceof ApiError && [400, 401, 403].includes(e.status))
    fatal(`the YouTube API rejected the request (${e.message}). Check that the key is valid and YouTube Data API v3 is enabled for it.`);
  for (const r of rs)
    flag(r, 'lookup_failed', `the YouTube API request for ${r.channel} failed: ${(e as Error).message}`,
      'run validate again; if it keeps failing, check this machine can reach googleapis.com');
}

function resolved(r: Result, ch: ChannelInfo) {
  r.channelId = ch.channelId;
  r.channelName = ch.name;
  r.handle = ch.handle;
  r.videoCount = ch.videoCount;
}

if (idLookups.size) {
  try {
    const found = new Map((await api.channelsById([...idLookups.keys()])).map(ch => [ch.channelId, ch]));
    for (const [id, rs] of idLookups) {
      const ch = found.get(id);
      for (const r of rs) {
        if (ch) resolved(r, ch);
        else
          flag(r, 'not_found', `no YouTube channel has the id ${id}: it is mistyped, or the channel was deleted or terminated`,
            notFoundFix(r, `https://www.youtube.com/channel/${id}`));
      }
    }
  } catch (e) {
    onApiError(e, [...idLookups.values()].flat());
  }
  done += idLookups.size;
  progress();
}

await mapConcurrent([...handleLookups], 8, async ([handle, rs]) => {
  if (quotaHit) {
    for (const r of rs) flag(r, 'not_checked', 'the daily YouTube API quota ran out before this channel was looked up', quotaFix);
  } else {
    try {
      const ch = await api.channelByHandle(handle);
      for (const r of rs) {
        if (ch) resolved(r, ch);
        else
          flag(r, 'not_found', `no YouTube channel has the handle ${handle}: it is mistyped, or the channel changed its handle or was deleted`,
            notFoundFix(r, `https://www.youtube.com/${handle.startsWith('@') ? handle : `@${handle}`}`));
      }
    } catch (e) {
      onApiError(e, rs);
    }
  }
  done++;
  if (done % 25 === 0) progress();
});
if (showProgress) process.stderr.write('\r\x1b[K');

let twitchCalls = 0;
if (twitchIdLookups.size || twitchLoginLookups.size) {
  const twitch = new TwitchApi(cfg.twitchClientId!, cfg.twitchClientSecret!);
  try {
    await twitch.auth();
  } catch (e) {
    if (e instanceof TwitchApiError && [400, 401, 403].includes(e.status))
      fatal(`Twitch rejected the client credentials (${e.message}). Check twitchClientId and twitchClientSecret.`);
    throw e;
  }
  const rs = [...twitchIdLookups.values(), ...twitchLoginLookups.values()].flat();
  try {
    const users = await twitch.users([...twitchIdLookups.keys()], [...twitchLoginLookups.keys()]);
    const byId = new Map(users.map(u => [u.id, u]));
    const byLogin = new Map(users.map(u => [u.login.toLowerCase(), u]));
    const found = (r: Result, u: { id: string; login: string; name: string } | undefined, what: 'id' | 'login', value: string) => {
      if (!u)
        return flag(r, 'not_found', `no Twitch user has the ${what} ${value}: it is mistyped, or the user was renamed, banned or deleted`,
          notFoundFix(r, what === 'login' ? `https://www.twitch.tv/${value}` : undefined));
      r.channelId = u.id;
      r.channelName = u.name;
      r.login = u.login;
    };
    for (const [id, list] of twitchIdLookups) for (const r of list) found(r, byId.get(id), 'id', id);
    for (const [login, list] of twitchLoginLookups) for (const r of list) found(r, byLogin.get(login), 'login', login);
  } catch (e) {
    for (const r of rs)
      flag(r, 'lookup_failed', `the Twitch API request for ${r.channel} failed: ${(e as Error).message}`,
        'run validate again; if it keeps failing, check this machine can reach api.twitch.tv');
  }
  twitchCalls = twitch.calls;
}

// ---------- 3. checks on resolved channels ----------

const firstByChannel = new Map<string, Result>();
for (const r of results) {
  if (r.status !== 'ok' || !r.channelId) continue;
  const key = `${r.platform}:${r.channelId}`;
  const first = firstByChannel.get(key);
  if (first) {
    const name = `${platformName(r.platform)} channel ${r.channelName ?? r.channelId}`;
    if (first.lichess?.toLowerCase() === r.lichess?.toLowerCase())
      flag(r, 'duplicate_channel', `${r.channel} is the same ${name} as ${first.channel} at #${first.index}, both for ${r.lichess}`,
        `delete this entry (#${r.index}); #${first.index} already covers it`);
    else
      flag(r, 'duplicate_channel', `${r.channel} is the same ${name} as ${first.channel}, listed for ${first.lichess} at #${first.index}; its streams are reported only as ${first.lichess}'s`,
        `work out whose channel it is: keep that user's entry and delete the other (#${first.index} or #${r.index})`);
    continue;
  }
  firstByChannel.set(key, r);
  if (r.videoCount === 0)
    flag(r, 'no_videos', `the YouTube channel ${r.channelName ?? r.channel} has no public videos yet; it is watched, but nothing will be reported until it posts or streams`,
      `nothing to do if this is ${r.lichess}'s channel; if not, correct the entry`);
}

// ---------- report ----------

const count = (s: Result['status']) => results.filter(r => r.status === s).length;
const byProblem: Partial<Record<ProblemCode, number>> = {};
for (const r of results) if (r.problem) byProblem[r.problem] = (byProblem[r.problem] ?? 0) + 1;

const summary = {
  channels_source: cfg.channelsSource,
  entries: results.length,
  youtube_entries: results.filter(r => r.platform === 'youtube').length,
  twitch_entries: results.filter(r => r.platform === 'twitch').length,
  valid: count('ok'),
  errors: count('error'),
  warnings: count('warning'),
  unique_channels: firstByChannel.size,
  problems_by_type: byProblem,
  api_units_used: api.unitsToday,
  twitch_api_calls: twitchCalls,
  quota_exhausted: quotaHit,
  duration_ms: Date.now() - started,
};

if (json) {
  console.log(JSON.stringify({ ok: summary.errors === 0, summary, results: verbose ? results : results.filter(r => r.problem) }, null, 2));
  process.exit(summary.errors ? 1 : 0);
}

if (csv) {
  const columns: [string, (r: Result) => string | number | undefined][] = [
    ['index', r => r.index],
    ['lichess', r => r.lichess],
    ['platform', r => r.platform],
    ['channel', r => r.channel],
    ['status', r => r.status],
    ['problem', r => r.problem],
    ['reason', r => r.reason],
    ['fix', r => r.fix],
    ['channel_id', r => r.channelId],
    ['channel_name', r => r.channelName],
    ['handle', r => r.handle],
    ['login', r => r.login],
    ['video_count', r => r.videoCount],
  ];
  const field = (v: string | number | undefined) => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const rows = verbose ? results : results.filter(r => r.problem);
  console.log([columns.map(([name]) => name), ...rows.map(r => columns.map(([, get]) => field(get(r))))].map(r => r.join(',')).join('\n'));
  process.exit(summary.errors ? 1 : 0);
}

const out: string[] = [];
const line = (s = '') => out.push(s);
const row = (label: string, value: string | number) => line(`  ${label.padEnd(20)}${value}`);

line(bold('Channel validation'));
line(dim(`channels: ${cfg.channelsSource}`));
line();
line(bold('Summary'));
row('entries checked', `${results.length} (${summary.youtube_entries} YouTube, ${summary.twitch_entries} Twitch)`);
row('valid', green(summary.valid));
row('errors', summary.errors ? red(summary.errors) : summary.errors);
row('warnings', summary.warnings ? yellow(summary.warnings) : summary.warnings);
row('unique channels', summary.unique_channels);
row('YouTube API units', summary.api_units_used);
if (summary.twitch_entries) row('Twitch API calls', summary.twitch_api_calls);
if (Object.keys(byProblem).length) {
  line();
  line(bold('Problems by type'));
  for (const [code, n] of Object.entries(byProblem) as [ProblemCode, number][])
    row(titles[code], severity[code] === 'error' ? red(n) : yellow(n));
}

const width = String(results.length).length + 1;
const list = (title: string, rs: Result[], color: (s: string) => string) => {
  if (!rs.length) return;
  line();
  line(bold(`${title} (${rs.length})`));
  const pad = ' '.repeat(width + 1);
  for (const r of rs) {
    const what = r.platform && r.channel ? `${r.lichess}: ${platformName(r.platform)} ${r.channel}` : r.input;
    line(`  ${dim(`#${r.index}`.padEnd(width + 1))} ${what}`);
    line(`  ${pad} ${color(problemTitle(r))}: ${r.reason}`);
    line(`  ${pad} ${dim('fix:')} ${r.fix}`);
  }
};
list('Errors', results.filter(r => r.status === 'error'), red);
list('Warnings', results.filter(r => r.status === 'warning'), yellow);

if (verbose) {
  const ok = results.filter(r => r.status === 'ok');
  if (ok.length) {
    line();
    line(bold(`Valid (${ok.length})`));
    for (const r of ok) {
      const detail =
        r.platform === 'twitch' ? `Twitch ${r.channelId} twitch.tv/${r.login}`
        : `YouTube ${r.channelId}${r.handle ? ` ${r.handle}` : ''}, ${r.videoCount ?? '?'} videos`;
      line(`  ${dim(`#${r.index}`.padEnd(width + 1))} ${r.input}  ${dim('→')} ${r.channelName} ${dim(detail)}`);
    }
  }
}

line();
if (quotaHit) line(red('The daily API quota ran out, so some entries were not checked. Run again after midnight Pacific time.'));
if (summary.errors) line(red(`✗ ${summary.errors} ${summary.errors === 1 ? 'entry has' : 'entries have'} errors. The monitor skips invalid and not-found entries.`));
else line(green(`✓ all channels are valid${summary.warnings ? ` (${summary.warnings} warning${summary.warnings === 1 ? '' : 's'})` : ''}`));
if (handleEntries > 50)
  line(dim(`Tip: ${handleEntries} entries are @handles, which cost 1 API unit each to resolve. Ids are resolved 50 per unit; run with --json --verbose to get every channel's id.`));

console.log(out.join('\n'));
process.exit(summary.errors ? 1 : 0);
