// Decide whether data/dnipro.json changed in a way worth committing.
// Usage:
//   node scripts/has_changes.mjs <previous.json> <current.json>
// Prints "true" or "false" and the reason.
// A change counts only if the schedule (meta.contentHash) or the parse outcome (lastUpdateStatus.ok)
// differs. Fields that change on every run (lastUpdated, lastUpdateStatus.at/attempt) are ignored.

import fs from 'node:fs';

function load(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const [prevFile, currFile] = process.argv.slice(2);
const prev = load(prevFile);
const curr = load(currFile);

function verdict(changed, reason) {
  console.log(String(changed));
  console.error(`[INFO] ${reason}`);
  process.exit(0);
}

if (!curr) verdict(false, 'Current file is missing or invalid');
if (!prev) verdict(true, 'No previous version');

const checks = [
  ['schedule', prev.meta?.contentHash, curr.meta?.contentHash],
  ['parse status', prev.lastUpdateStatus?.ok, curr.lastUpdateStatus?.ok],
];
const changed = checks.filter(([, a, b]) => a !== b).map(([name]) => name);

verdict(changed.length > 0, changed.length ? `Changed: ${changed.join(', ')}` : 'Only run metadata changed');
