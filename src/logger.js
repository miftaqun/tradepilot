import fs from 'node:fs';
import path from 'node:path';

// Structured logging: human-readable console lines + JSONL files.
export function logEvent(file, event) {
  const row = { ts: new Date().toISOString(), ...event };
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
  }
  const summary = Object.entries(event)
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(' ');
  console.log(`[${row.ts}] ${summary}`);
  return row;
}
