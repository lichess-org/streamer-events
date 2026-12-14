// Structured logger: one JSON object per line on stdout, ready for Loki (Promtail/Alloy).
// Keys are snake_case so LogQL's `| json` stage can extract them without renaming.
//
// LOG_LEVEL=debug|info|warn|error (default info)
// LOG_FORMAT=json|pretty           (default json; pretty is for reading in a terminal)

export type Level = 'debug' | 'info' | 'warn' | 'error';
export type Fields = Record<string, unknown>;

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const parseLevel = (level: string | undefined): number | undefined => order[level?.trim().toLowerCase() as Level];
let minLevel: number = parseLevel(process.env.LOG_LEVEL) ?? order.info;
const pretty = process.env.LOG_FORMAT?.trim().toLowerCase() === 'pretty';

export function setLogLevel(level: string | undefined) {
  minLevel = parseLevel(level) ?? minLevel;
}

export interface Logger {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
  child(fields: Fields): Logger;
}

export function createLogger(bound: Fields = {}): Logger {
  const at = (level: Level) => (msg: string, fields?: Fields) => write(level, msg, bound, fields);
  return {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: fields => createLogger({ ...bound, ...fields }),
  };
}

export const rootLog = createLogger({ service: 'streamer-events' });

if (process.env.LOG_LEVEL?.trim() && parseLevel(process.env.LOG_LEVEL) === undefined)
  rootLog.warn('unknown LOG_LEVEL; using info', { log_level: process.env.LOG_LEVEL, valid: Object.keys(order) });
if (process.env.LOG_FORMAT?.trim() && !['json', 'pretty'].includes(process.env.LOG_FORMAT.trim().toLowerCase()))
  rootLog.warn('unknown LOG_FORMAT; using json', { log_format: process.env.LOG_FORMAT, valid: ['json', 'pretty'] });

/**
 * Fields describing an error. Pass as `{ ...errFields(e) }`; `stack` adds the stack trace, for
 * unexpected errors.
 *
 * Network errors from fetch carry `code` (ECONNREFUSED, ENOTFOUND, ECONNRESET…). Their `path`
 * is the request URL, which can hold an API key, so it is never copied.
 */
export function errFields(e: unknown, opts: { stack?: boolean } = {}): Fields {
  if (!(e instanceof Error)) return { error: String(e) };
  const extra: Fields = {};
  for (const k of ['status', 'reason'] as const) if (k in e) extra[`error_${k}`] = (e as any)[k];
  const code = (e as { code?: unknown }).code;
  if (typeof code === 'string') extra.error_code = code;
  if (e.cause !== undefined) extra.error_cause = e.cause instanceof Error ? e.cause.message : String(e.cause);
  if (opts.stack) extra.stack = e.stack;
  return { error: e.message, error_type: e.name, ...extra };
}

function write(level: Level, msg: string, bound: Fields, fields?: Fields) {
  if (order[level] < minLevel) return;
  const rec: Fields = { ts: new Date().toISOString(), level, msg, ...bound, ...fields };
  for (const k of Object.keys(rec)) if (rec[k] === undefined) delete rec[k];
  // stdout only: one stream keeps ordering intact for log shippers
  process.stdout.write((pretty ? formatPretty(rec) : JSON.stringify(rec, replacer)) + '\n');
}

function replacer(_k: string, v: unknown) {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Error) return v.message;
  return v;
}

const colors: Record<Level, string> = { debug: '\x1b[90m', info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m' };

function formatPretty(rec: Fields): string {
  const { ts, level, msg, service, component, ...rest } = rec;
  const time = new Date(ts as string).toLocaleTimeString();
  const kv = Object.entries(rest)
    .map(([k, v]) => `${k}=${typeof v === 'string' && !/\s/.test(v) ? v : JSON.stringify(v)}`)
    .join(' ');
  const lvl = level as Level;
  return `${time} ${colors[lvl]}${lvl.toUpperCase().padEnd(5)}\x1b[0m ${component ? `[${component}] ` : ''}${msg}${kv ? '  \x1b[90m' + kv + '\x1b[0m' : ''}`;
}
