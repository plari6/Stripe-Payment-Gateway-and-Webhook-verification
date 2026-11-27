const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 } as const;
export type LogLevel = keyof typeof LEVELS;

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

const SECRET_PATTERNS = [
  /\b(sk|rk)_(test|live)_[A-Za-z0-9]+/g,
  /\bwhsec_[A-Za-z0-9]+/g,
  /\bre_[A-Za-z0-9]{10,}/g,
  /mongodb(\+srv)?:\/\/[^@\s]+@/g,
  /hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g,
];

/** Removes API keys, webhook secrets and DB passwords from any text before it is logged or stored. */
export function redact(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m) => `${m.slice(0, 8)}…[redacted]`);
  return out;
}

export function createLogger(level: LogLevel = 'info', sink: (line: string) => void = (l) => process.stderr.write(l + '\n')): Logger {
  const min = LEVELS[level];
  const write = (lvl: Exclude<LogLevel, 'silent'>, msg: string, data?: Record<string, unknown>) => {
    if (LEVELS[lvl] < min) return;
    const extra = data && Object.keys(data).length ? ' ' + JSON.stringify(data) : '';
    sink(redact(`${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} ${msg}${extra}`));
  };
  return {
    debug: (m, d) => write('debug', m, d),
    info: (m, d) => write('info', m, d),
    warn: (m, d) => write('warn', m, d),
    error: (m, d) => write('error', m, d),
  };
}

export const silentLogger: Logger = createLogger('silent');

export function errMessage(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}
