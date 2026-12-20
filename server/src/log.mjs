// Minimal structured logger: console (best effort) + JSONL file data/server.log.
import fs from 'node:fs';
import { LOG_PATH, ensureDirs } from './config.mjs';

let stream = null;
function fileStream() {
  if (stream) return stream;
  try {
    ensureDirs();
    stream = fs.createWriteStream(LOG_PATH, { flags: 'a' });
  } catch {
    stream = null;
  }
  return stream;
}

export function log(level, scope, message, extra) {
  const entry = { ts: new Date().toISOString(), level, scope, message };
  if (extra !== undefined) entry.extra = extra;
  try {
    fileStream()?.write(JSON.stringify(entry) + '\n');
  } catch { /* ignore log write errors */ }
  const line = `[${entry.ts}] ${level.toUpperCase()} ${scope}: ${message}` + (extra !== undefined ? ' ' + safeJson(extra) : '');
  try {
    if (level === 'error' || level === 'warn') console.error(line);
    else console.log(line);
  } catch { /* console may be broken for cyrillic in some terminals */ }
  return entry;
}

function safeJson(v) {
  try {
    const s = JSON.stringify(v);
    return s.length > 2000 ? s.slice(0, 2000) + '…' : s;
  } catch {
    return String(v);
  }
}

export function createLogger(scope) {
  return {
    debug: (m, e) => log('debug', scope, m, e),
    info: (m, e) => log('info', scope, m, e),
    warn: (m, e) => log('warn', scope, m, e),
    error: (m, e) => log('error', scope, m, e),
  };
}

/** Flush and close the JSONL log stream (used by tests and graceful shutdown). */
export function closeLog() {
  return new Promise((resolve) => {
    if (!stream) {
      resolve();
      return;
    }
    const current = stream;
    stream = null;
    current.end(() => resolve());
    setTimeout(resolve, 500);
  });
}
