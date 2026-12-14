#!/usr/bin/env bun
// Checks every entry in the channel list (channels.json) against the YouTube Data API and prints a report.
//
// usage: bun validate.ts [config.json] [--json] [--verbose]
//   --json     machine-readable report on stdout
//   --verbose  also list the valid channels
//
// exit code: 0 = no errors (warnings allowed), 1 = some channels have errors, 2 = could not run

import { ApiError, YouTubeApi, type ChannelInfo } from './src/api.ts';
import { loadConfig } from './src/config.ts';
import { describeEntry, mapConcurrent, parseConfigEntry } from './src/channels.ts';
import { setLogLevel } from './src/log.ts';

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
  invalid_format: 'invalid format',
  not_found: 'not found',
  lookup_failed: 'lookup failed',
  not_checked: 'not checked',
  duplicate_entry: 'duplicate entry',
  duplicate_channel: 'duplicate channel',
  no_videos: 'no public videos',
  other_type: 'not monitored',
};

interface Result {
  /** 1-based position in the channels list */
  index: number;
  /** "lichess → channel" */
  input: string;
  lichess?: string;
  status: 'ok' | 'error' | 'warning';
  problem?: ProblemCode;
  reason?: string;
  channelId?: string;
  channelName?: string;
  handle?: string;
  videoCount?: number;
}

// ---------- args ----------

const args = process.argv.slice(2);
const json = args.includes('--json');
const verbose = args.includes('--verbose');
const configPath = args.find(a => !a.startsWith('--')) ?? 'config.json';
if (!process.env.LOG_LEVEL) setLogLevel('error'); // keep API warnings out of the report

const useColor = !json && process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string | number) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const red = c('31'), yellow = c('33'), green = c('32'), dim = c('90'), bold = c('1');

function fatal(msg: string): never {
  if (json) console.log(JSON.stringify({ ok: false, fatal: msg }, null, 2));
  else console.error(`${red('error:')} ${msg}`);
  process.exit(2);
}

// ---------- load ----------

let cfg;
try {
  cfg = await loadConfig(configPath);
} catch (e) {
  const msg = (e as Error).message;
  // loadConfig's own errors already name the file; JSON parse errors don't
  fatal(msg.includes(configPath) || msg.startsWith('channel list') ? msg : `could not read ${configPath}: ${msg}`);
}
if (!cfg.channels.length) fatal(`no channels listed in ${cfg.channelsFile}`);
if (!cfg.apiKey) fatal('no API key: set apiKey in the config or the YOUTUBE_API_KEY env var');

const api = new YouTubeApi(cfg.apiKey);
const entries: unknown[] = cfg.channels;
const results: Result[] = entries.map((raw, i) => ({ index: i + 1, input: describeEntry(raw), status: 'ok' }));

function flag(r: Result, problem: ProblemCode, reason: string) {
  r.status = severity[problem];
  r.problem = problem;
  r.reason = reason;
}

// ---------- 1. format and duplicate entries ----------

let handleEntries = 0;
const firstByKey = new Map<string, Result>();
const idLookups = new Map<string, Result[]>();
const handleLookups = new Map<string, Result[]>();

for (const [i, raw] of entries.entries()) {
  const r = results[i]!;
  const entry = parseConfigEntry(raw);
  r.lichess = entry.lichess;
  if (entry.kind === 'invalid') {
    flag(r, 'invalid_format', entry.reason);
    continue;
  }
  if (entry.kind === 'other_type') {
    flag(r, 'other_type', `type "${entry.type}" is not monitored; only "youtube" entries are`);
    continue;
  }
  if (entry.kind === 'handle') handleEntries++;
  const key = entry.kind === 'id' ? entry.channelId : entry.handle.toLowerCase();
  const first = firstByKey.get(key);
  if (first) {
    flag(r, 'duplicate_entry', `listed again; first listed at #${first.index}`);
    continue;
  }
  firstByKey.set(key, r);
  const map = entry.kind === 'id' ? idLookups : handleLookups;
  const k = entry.kind === 'id' ? entry.channelId : entry.handle;
  map.set(k, [...(map.get(k) ?? []), r]);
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
    for (const r of rs) flag(r, 'not_checked', 'daily API quota ran out before this entry was checked');
    return;
  }
  // a bad or restricted key fails every request: stop rather than blame every channel
  if (e instanceof ApiError && [400, 401, 403].includes(e.status))
    fatal(`the YouTube API rejected the request (${e.message}). Check that the key is valid and YouTube Data API v3 is enabled for it.`);
  for (const r of rs) flag(r, 'lookup_failed', (e as Error).message);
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
        else flag(r, 'not_found', 'no channel has this id (mistyped, deleted or terminated)');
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
    for (const r of rs) flag(r, 'not_checked', 'daily API quota ran out before this entry was checked');
  } else {
    try {
      const ch = await api.channelByHandle(handle);
      for (const r of rs) {
        if (ch) resolved(r, ch);
        else flag(r, 'not_found', `no channel has the handle ${handle}`);
      }
    } catch (e) {
      onApiError(e, rs);
    }
  }
  done++;
  if (done % 25 === 0) progress();
});
if (showProgress) process.stderr.write('\r\x1b[K');

// ---------- 3. checks on resolved channels ----------

const firstByChannel = new Map<string, Result>();
for (const r of results) {
  if (r.status !== 'ok' || !r.channelId) continue;
  const first = firstByChannel.get(r.channelId);
  if (first) {
    flag(r, 'duplicate_channel', `same channel as #${first.index} (${first.input})`);
    continue;
  }
  firstByChannel.set(r.channelId, r);
  if (r.videoCount === 0) flag(r, 'no_videos', 'the channel has no public videos, so there will be nothing to report until it posts');
}

// ---------- report ----------

const count = (s: Result['status']) => results.filter(r => r.status === s).length;
const byProblem: Partial<Record<ProblemCode, number>> = {};
for (const r of results) if (r.problem) byProblem[r.problem] = (byProblem[r.problem] ?? 0) + 1;

const summary = {
  config: configPath,
  channels_file: cfg.channelsFile,
  entries: results.length,
  valid: count('ok'),
  errors: count('error'),
  warnings: count('warning'),
  unique_channels: firstByChannel.size,
  problems_by_type: byProblem,
  api_units_used: api.unitsToday,
  quota_exhausted: quotaHit,
  duration_ms: Date.now() - started,
};

if (json) {
  console.log(JSON.stringify({ ok: summary.errors === 0, summary, results: verbose ? results : results.filter(r => r.problem) }, null, 2));
  process.exit(summary.errors ? 1 : 0);
}

const out: string[] = [];
const line = (s = '') => out.push(s);
const row = (label: string, value: string | number) => line(`  ${label.padEnd(20)}${value}`);

line(bold('YouTube channel validation'));
line(dim(`channels: ${cfg.channelsFile}`));
line();
line(bold('Summary'));
row('entries checked', results.length);
row('valid', green(summary.valid));
row('errors', summary.errors ? red(summary.errors) : summary.errors);
row('warnings', summary.warnings ? yellow(summary.warnings) : summary.warnings);
row('unique channels', summary.unique_channels);
row('API units used', summary.api_units_used);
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
  for (const r of rs) {
    line(`  ${dim(`#${r.index}`.padEnd(width + 1))} ${r.input}`);
    line(`  ${' '.repeat(width + 1)} ${color(titles[r.problem!])}: ${r.reason}`);
  }
};
list('Errors', results.filter(r => r.status === 'error'), red);
list('Warnings', results.filter(r => r.status === 'warning'), yellow);

if (verbose) {
  const ok = results.filter(r => r.status === 'ok');
  if (ok.length) {
    line();
    line(bold(`Valid (${ok.length})`));
    for (const r of ok)
      line(`  ${dim(`#${r.index}`.padEnd(width + 1))} ${r.input}  ${dim('→')} ${r.channelName} ${dim(`${r.channelId}${r.handle ? ` ${r.handle}` : ''}, ${r.videoCount ?? '?'} videos`)}`);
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
