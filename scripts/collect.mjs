// Update data/dnipro.json with the current DTEK Dnipro schedule.
// DTEK's own page is not read here: since 2026-12-29 it refuses GitHub's servers.
// Usage:
//   node scripts/collect.mjs [data/dnipro.json]
//
// Env:
//   GITHUB_TOKEN   # optional, only raises the api.github.com rate limit
//
// Sources, in order; the next one is asked only if the previous has nothing usable:
// 1. https://github.com/chaichuk/UA-power-outages-monitor collects the same DTEK schedule
//    and commits it to GitHub every 5 minutes. A region it failed to read is absent from its file, which
//    happens about once an hour, so earlier runs are tried too while they are fresh enough.
// 2. YASNO, the electricity supplier of the DTEK group, serves the operator's schedule as JSON.
//    It has no hours during emergency outages.
//
// Notes:
// - Only `fact` is replaced. The sources have no weekly template, so the last DTEK `preset` is kept.
// - The output has exactly the same format as parse_fact.js gives for the DTEK page, because consumers depend on it.
//   Which source was used is only printed to the log.
// - The sources do not publish DTEK's own update time, so `fact.update` is the time of the source,
//   usually a few minutes later.
// - Nothing is guessed: a stale, incomplete or malformed schedule is rejected. If no source is usable,
//   the stored schedule stays and only `lastUpdateStatus` gets the error.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const REPO = 'chaichuk/UA-power-outages-monitor';
const FILE = 'artifacts/last-message.json';
// The DTEK page first, then YASNO, the supplier's copy of the same operator's schedule
const REGIONS = ['dnipropetrovska-oblast', 'dnipro-dnem'];
// Titles used by the source's main collector and by its cloud standby
const RUN_COMMIT = /^(Update last-message\.json|failover: )/;
const YASNO_URL = 'https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/3/dsos/301/planned-outages';
// YASNO's answers may be cached this long (Cache-Control: max-age=300)
const YASNO_CACHE_MS = 5 * 60_000;
const MAX_AGE_MS = 30 * 60_000;
const TIMEOUT_MS = 20_000;
const ATTEMPTS = 3;

const kyivFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Kyiv', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

function kyivParts(ms) {
  const p = Object.fromEntries(kyivFormat.formatToParts(ms).map(({ type, value }) => [type, value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

// The format of DTEK's own `fact.update`: dd.MM.yyyy HH:mm in Kyiv
function dtekTime(ms) {
  const { date, time } = kyivParts(ms);
  return `${date.split('-').reverse().join('.')} ${time}`;
}

function nextDate(date) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

// Unix seconds of Kyiv midnight, the day key DTEK uses (UTC+2 in winter, UTC+3 in summer)
function kyivMidnight(date) {
  for (const offset of [2, 3]) {
    const ms = Date.parse(`${date}T00:00:00Z`) - offset * 3_600_000;
    const kyiv = kyivParts(ms);
    if (kyiv.date === date && kyiv.time === '00:00') return ms / 1000;
  }
  throw new Error(`Cannot resolve Kyiv midnight for ${date}`);
}

// 48 half-hour slots (1 = on, 2 = off) -> DTEK's 24 hourly values
function toHours(slots, label) {
  const hours = {};
  for (let h = 0; h < 24; h++) {
    const hh = String(h).padStart(2, '0');
    const pair = `${slots?.[`${hh}:00`]}${slots?.[`${hh}:30`]}`;
    const value = { 11: 'yes', 22: 'no', 21: 'first', 12: 'second' }[pair];
    if (!value) throw new Error(`Unknown state for ${label} at ${hh}:00`);
    hours[h + 1] = value;
  }
  return hours;
}

function readDay(schedule, date) {
  const groups = Object.keys(schedule).sort();
  if (!groups.length || !groups.every(g => /^\d+\.\d+$/.test(g))) throw new Error('Unexpected groups');
  return Object.fromEntries(groups.map(g => [`GPV${g}`, toHours(schedule[g][date], `${g} on ${date}`)]));
}

// schedule: { group: { 'YYYY-MM-DD': { 'HH:MM': 1 | 2 } } }
function buildFact(schedule, now, record) {
  // Every group stored so far must be present, or a partial answer would silently drop some
  const stored = Object.values(record.fact?.data ?? {}).flatMap(groups => Object.keys(groups));
  const missing = [...new Set(stored)].filter(g => !Object.hasOwn(schedule, g.replace(/^GPV/, '')));
  if (missing.length) throw new Error(`Missing groups: ${missing.join(', ')}`);

  const today = kyivParts(now).date;
  const tomorrow = nextDate(today);
  const todayKey = kyivMidnight(today);
  const data = { [todayKey]: readDay(schedule, today) };
  if (Object.values(schedule).some(days => Object.hasOwn(days, tomorrow))) {
    try {
      data[kyivMidnight(tomorrow)] = readDay(schedule, tomorrow);
    } catch (e) {
      console.warn(`[WARN] Tomorrow is incomplete and was left out: ${e.message}`);
    }
  }
  return { data, update: null, today: todayKey };
}

async function getJson(url, headers = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        // A refusal will not change in a few seconds, so it is not retried
        throw Object.assign(new Error(`HTTP ${res.status} from ${new URL(url).host}`), { refused: res.status === 403 });
      }
      return await res.json();
    } catch (e) {
      if (e.refused || attempt >= ATTEMPTS) throw e;
      console.warn(`[WARN] Attempt ${attempt}/${ATTEMPTS} failed: ${e.message}`);
      await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
}

// Collector runs that are fresh enough, newest first
async function listRuns(now) {
  // The file has no timestamp and may stay the same for hours, but every collector run leaves
  // a commit (an empty one if nothing changed), so such commits tell how fresh it is.
  const token = process.env.GITHUB_TOKEN;
  const commits = await getJson(
    `https://api.github.com/repos/${REPO}/commits?per_page=20`,
    token ? { Authorization: `Bearer ${token}` } : {},
  );
  return commits
    .filter(c => RUN_COMMIT.test(c.commit.message) && /^[0-9a-f]{40}$/.test(c.sha))
    .map(c => ({ sha: c.sha, updatedAt: Date.parse(c.commit.committer.date) }))
    .filter(run => now - run.updatedAt <= MAX_AGE_MS)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

// Use the newest run that has a complete schedule for today
async function fromCollector(record, now) {
  const runs = await listRuns(now);
  if (!runs.length) throw new Error(`No collector run in the last ${MAX_AGE_MS / 60_000} min`);
  for (const { sha, updatedAt } of runs) {
    // Reading the file at an exact commit also avoids the raw CDN cache
    const body = await getJson(`https://raw.githubusercontent.com/${REPO}/${sha}/${FILE}`);
    try {
      return applyCollector(record, { body, updatedAt }, now);
    } catch (e) {
      console.warn(`[WARN] Run ${new Date(updatedAt).toISOString()} skipped: ${e.message}`);
    }
  }
  throw new Error(`None of ${runs.length} recent runs is usable`);
}

function pickFact(body, now, record) {
  for (const id of REGIONS) {
    const region = body?.regions?.find(r => r.cpu === id);
    if (!region) {
      console.warn(`[WARN] ${id}: not in the source`);
      continue;
    }
    try {
      return { id, fact: buildFact(region.schedule ?? {}, now, record) };
    } catch (e) {
      console.warn(`[WARN] ${id}: ${e.message}`);
    }
  }
  throw new Error('No usable schedule for today');
}

export function applyCollector(record, { body, updatedAt }, now) {
  const age = now - updatedAt;
  if (age > MAX_AGE_MS) throw new Error(`Source is stale: ${Math.round(age / 60_000)} min old`);

  const { id, fact } = pickFact(body, now, record);
  return applyFact(record, fact, { name: REPO, region: id, updatedAt }, now);
}

// YASNO's intervals in minutes of the day -> half-hour slots (1 = on, 2 = off).
// A half hour that is not covered by exactly one interval of a known type stays undefined,
// and toHours() then rejects the day.
function yasnoSlots(intervals) {
  const slots = {};
  for (let m = 0; m < 1440; m += 30) {
    const hits = intervals.filter(s => s.start < m + 30 && s.end > m);
    const whole = hits.length === 1 && hits[0].start <= m && hits[0].end >= m + 30;
    const time = `${String(Math.floor(m / 60)).padStart(2, '0')}:${m % 60 ? '30' : '00'}`;
    slots[time] = whole ? { NotPlanned: 1, Definite: 2 }[hits[0].type] : undefined;
  }
  return slots;
}

export function applyYasno(record, body, now) {
  const schedule = {};
  const statuses = new Set();
  let updatedAt = 0;
  for (const [group, info] of Object.entries(body)) {
    schedule[group] = {};
    updatedAt = Math.max(updatedAt, Date.parse(info.updatedOn));
    // Days are matched by their own date: around midnight "today" may still be yesterday
    for (const day of [info.today, info.tomorrow]) {
      if (!day) continue;
      statuses.add(day.status);
      if (day.status !== 'ScheduleApplies') continue;
      schedule[group][kyivParts(Date.parse(day.date)).date] = yasnoSlots(day.slots);
    }
  }
  if (!updatedAt) throw new Error('YASNO gave no valid update time');

  let fact;
  try {
    fact = buildFact(schedule, now, record);
  } catch (e) {
    throw new Error(`${e.message} (YASNO statuses: ${[...statuses].join(', ') || 'none'})`);
  }
  // The answer is live, so an old update time only means that the schedule has not changed since
  const source = { name: 'YASNO', region: 'dnipro-dnem', updatedAt: Math.min(updatedAt, now), maxLag: YASNO_CACHE_MS };
  return applyFact(record, fact, source, now);
}

async function fromYasno(record, now) {
  return applyYasno(record, await getJson(YASNO_URL), now);
}

export async function collect(record, now) {
  const reasons = [];
  for (const [name, source] of [[REPO, fromCollector], ['YASNO', fromYasno]]) {
    try {
      return await source(record, now);
    } catch (e) {
      console.warn(`[WARN] ${name} not used: ${e.message}`);
      reasons.push(`${name}: ${e.message}`);
    }
  }
  throw new Error(`No usable schedule (${reasons.join('; ')})`);
}

function applyFact(record, fact, source, now) {
  // What is already stored for today and later, so that midnight alone does not look like a new schedule
  const stored = Object.fromEntries(Object.entries(record.fact?.data ?? {}).filter(([day]) => Number(day) >= fact.today));
  const same = isDeepStrictEqual(stored, fact.data);

  // A source older than the stored data may still hold the previous version of the schedule
  if (Object.keys(stored).length && !same && source.updatedAt + (source.maxLag ?? 0) <= Date.parse(record.lastUpdated)) {
    throw new Error('Source is older than the stored data');
  }

  const at = new Date(now).toISOString();
  const result = {
    ...record,
    lastUpdated: at,
    lastUpdateStatus: { ...record.lastUpdateStatus, status: 'parsed', ok: true, code: 200, message: null, at },
  };
  // Same schedule: keep the stored copy and its hash, so nothing is re-committed
  const unchanged = Boolean(record.fact?.update) && isDeepStrictEqual(record.fact.data, fact.data);
  if (unchanged) return { result, source, unchanged };

  result.fact = { ...fact, update: (same && record.fact.update) || dtekTime(source.updatedAt) };
  result.meta = {
    schemaVersion: record.meta.schemaVersion,
    contentHash: crypto.createHash('sha256')
      .update(`${JSON.stringify(result.fact)}|${JSON.stringify(record.preset)}`).digest('hex'),
  };
  return { result, source, unchanged };
}

// The status parse_fact.js writes on an error; the schedule itself is left as it was
export function failed(record, message, now) {
  return {
    ...record,
    lastUpdateStatus: {
      ...record.lastUpdateStatus, status: 'error', ok: false, code: 422, message, at: new Date(now).toISOString(),
    },
  };
}

async function main() {
  const file = process.argv[2] || 'data/dnipro.json';
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.lastUpdateStatus.attempt += 1;
  const now = Date.now();
  let output;
  try {
    const { result, source, unchanged } = await collect(record, now);
    output = result;
    const days = Object.entries(result.fact.data).map(([k, g]) => `${kyivParts(k * 1000).date}: ${Object.keys(g).length} groups`);
    console.log(`[OK] ${source.name} (${source.region}), schedule ${unchanged ? 'unchanged' : 'updated'}; ${days.join(', ')}`);
  } catch (e) {
    console.error(`[ERROR] ${e.message}`);
    output = failed(record, e.message, now);
  }
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(output, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

if (import.meta.main ?? process.argv[1]?.endsWith('collect.mjs')) await main();
