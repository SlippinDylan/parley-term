/**
 * Stderr-only structured logger.
 *
 * MCP stdio servers must never write diagnostic output to stdout because stdout
 * is reserved exclusively for JSON-RPC protocol frames.
 */
export const logger = {
  debug(message: string, meta?: unknown): void {
    if (process.env.PARLEY_DEBUG === '1') {
      writeLog('DEBUG', message, meta);
    }
  },
  warn(message: string, meta?: unknown): void {
    writeLog('WARN', message, meta);
  },
  error(message: string, meta?: unknown): void {
    writeLog('ERROR', message, meta);
  },
};

function writeLog(level: string, message: string, meta?: unknown): void {
  const timestamp = new Date().toISOString();
  if (meta === undefined) {
    process.stderr.write(`[parley-term ${timestamp}] ${level}: ${message}\n`);
    return;
  }
  const serialized =
    meta instanceof Error
      ? meta.stack ?? meta.message
      : typeof meta === 'string'
        ? meta
        : safeJson(meta);
  process.stderr.write(`[parley-term ${timestamp}] ${level}: ${message} ${serialized}\n`);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
