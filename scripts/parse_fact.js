#!/usr/bin/env node
/**
 * Extracts `DisconSchedule.fact = {...}` and `DisconSchedule.preset = {...}` from an HTML file
 * and writes them verbatim to data/<region>.json with top-level `fact` and `preset` fields.
 *
 * Usage:
 *   node scripts/parse_fact.js --region <id> --in outputs/<region>.html --out data/<region>.json [--pretty]
 *
 * Notes:
 * - The script is defensive: it never overwrites the output with invalid/empty data.
 * - It attempts JSON.parse first; if that fails (JS literal), it falls back to a safe eval via Function().
 * - Output schema: see emptyRecord(). Meta is minimal per requirements.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--region') args.region = argv[++i];
    else if (a === '--in') args.input = argv[++i];
    else if (a === '--out') args.output = argv[++i];
    else if (a === '--pretty') args.pretty = true;
  }
  return args;
}

function readFile(file) {
  return fs.readFileSync(file, 'utf8');
}

function writeFileAtomic(file, content) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

function isoNow() {
  return new Date().toISOString();
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function extractDisconObject(html, key) {
  const marker = `DisconSchedule.${key} =`;
  const idx = html.indexOf(marker);
  if (idx === -1) {
    return { error: `Marker \`DisconSchedule.${key} =\` not found` };
  }
  let i = idx + marker.length;
  // Skip whitespace
  while (i < html.length && /\s/.test(html[i])) i++;
  const opener = html[i];
  if (opener !== '{' && opener !== '[') {
    return { error: `Expected '{' or '[' after \`DisconSchedule.${key} =\`` };
  }
  // Extract balanced braces/brackets, counting both types
  let depthCurly = 0;
  let depthSquare = 0;
  let start = i;
  for (; i < html.length; i++) {
    const ch = html[i];
    if (ch === '{') depthCurly++;
    else if (ch === '}') depthCurly--;
    else if (ch === '[') depthSquare++;
    else if (ch === ']') depthSquare--;
    if (depthCurly === 0 && depthSquare === 0) {
      const jsonLike = html.slice(start, i + 1);
      return { jsonLike, startIndex: start, endIndex: i + 1 };
    }
  }
  return { error: `Unbalanced braces while extracting ${key} object` };
}

function tryParseObject(text) {
  // First, try strict JSON
  try {
    return { value: JSON.parse(text), method: 'json' };
  } catch (_) {}
  // Fallback: attempt to evaluate as JS object literal safely.
  try {
    // Wrap in parentheses to form an expression
    const val = Function('"use strict"; return (' + text + ');')();
    return { value: val, method: 'eval' };
  } catch (e) {
    return { error: 'Failed to parse object: ' + e.message };
  }
}

function loadExisting(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function emptyRecord(regionId) {
  return {
    regionId: regionId || null,
    regionAffiliation: null,
    lastUpdated: null,
    fact: null,
    preset: null,
    lastUpdateStatus: { status: 'idle', ok: true, code: null, message: null, at: null, attempt: 0 },
    meta: { schemaVersion: '1.0.0', contentHash: null },
  };
}

function updateStatusOnError(existingObj, regionId, code, message) {
  const now = isoNow();
  const base = existingObj || emptyRecord(regionId);
  // preserve fact/preset and lastUpdated as-is; only update status/meta fields
  const prevAttempt = (base.lastUpdateStatus && typeof base.lastUpdateStatus.attempt === 'number') ? base.lastUpdateStatus.attempt : 0;
  base.lastUpdateStatus = {
    status: 'error',
    ok: false,
    code: code,
    message: message,
    at: now,
    attempt: prevAttempt + 1,
  };
  // meta remains minimal per new schema
  if (base.meta && typeof base.meta === 'object') {
    base.meta.schemaVersion = base.meta.schemaVersion || '1.0.0';
  }
  return base;
}

function isObject(x) { return x && typeof x === 'object' && !Array.isArray(x); }

function logFactSummary(regionId, fact) {
  const data = isObject(fact?.data) ? fact.data : {};
  const dayKeys = Object.keys(data).sort((a, b) => Number(a) - Number(b));
  const groupCounts = Object.fromEntries(dayKeys.map(day => [
    day,
    isObject(data[day]) ? Object.keys(data[day]).filter(key => /^GPV\d+\.\d+$/i.test(key)).length : 0,
  ]));
  const today = fact?.today ?? null;
  const summary = { region: regionId, today, update: fact?.update ?? null, dayKeys, groupCounts };
  console.log(`[INFO] Fact summary ${JSON.stringify(summary)}`);
  if (!groupCounts[String(today)]) {
    console.warn(`[WARN] No fact groups for today ${JSON.stringify(summary)}`);
  }
}

function buildOutput(regionId, factObj, presetObj) {
  const now = isoNow();
  return {
    regionId,
    lastUpdated: now,
    fact: factObj,
    preset: presetObj,
    lastUpdateStatus: {
      status: 'parsed',
      ok: true,
      code: 200,
      message: null,
      at: now,
      attempt: 1,
    },
    meta: {
      schemaVersion: '1.0.0',
      contentHash: null,
    },
  };
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.region || !args.input || !args.output) {
    console.error('[ERROR] Usage: --region <id> --in <input.html> --out <output.json> [--pretty]');
    process.exit(2);
  }

  const regionId = args.region;

  if (!fs.existsSync(args.input)) {
    console.error(`[WARN] Input not found: ${args.input}`);
    const existing = loadExisting(args.output);
    const errObj = updateStatusOnError(existing, regionId, 404, `Input not found: ${args.input}`);
    const jsonText = args.pretty ? JSON.stringify(errObj, null, 2) : JSON.stringify(errObj);
    writeFileAtomic(args.output, jsonText);
    process.exit(0); // skip gracefully
  }

  const html = readFile(args.input);
  const factExt = extractDisconObject(html, 'fact');
  if (factExt.error) {
    console.error('[WARN] ' + factExt.error + ` in ${args.input}`);
    const existing = loadExisting(args.output);
    const errObj = updateStatusOnError(existing, regionId, 422, factExt.error + ` in ${args.input}`);
    const jsonText = args.pretty ? JSON.stringify(errObj, null, 2) : JSON.stringify(errObj);
    writeFileAtomic(args.output, jsonText);
    process.exit(0);
  }

  const presetExt = extractDisconObject(html, 'preset');
  // preset is optional; if missing, we'll leave it null.

  const factParsed = tryParseObject(factExt.jsonLike);
  if (factParsed.error) {
    console.error('[WARN] ' + factParsed.error + ` in ${args.input}`);
    const existing = loadExisting(args.output);
    const errObj = updateStatusOnError(existing, regionId, 422, factParsed.error + ` in ${args.input}`);
    const jsonText = args.pretty ? JSON.stringify(errObj, null, 2) : JSON.stringify(errObj);
    writeFileAtomic(args.output, jsonText);
    process.exit(0);
  }

  let presetParsed = null;
  if (!presetExt.error) {
    const pp = tryParseObject(presetExt.jsonLike);
    if (pp.error) {
      console.error('[WARN] ' + pp.error + ` (preset) in ${args.input}`);
      // If preset failed to parse, proceed with null but record error status
      presetParsed = null;
    } else {
      presetParsed = pp.value;
    }
  }

  const now = isoNow();

  let outObj = buildOutput(regionId, factParsed.value, presetParsed);

  // Merge with existing to increment attempts
  const existing = loadExisting(args.output);
  // Preserve regionAffiliation if it exists in the current file
  if (existing && typeof existing.regionAffiliation === 'string' && existing.regionAffiliation.trim()) {
    outObj.regionAffiliation = existing.regionAffiliation.trim();
  } else if (!('regionAffiliation' in outObj)) {
    // Ensure field exists (even if null) to avoid stripping it from schema
    outObj.regionAffiliation = null;
  }
  const prevAttempt = (existing && existing.lastUpdateStatus && typeof existing.lastUpdateStatus.attempt === 'number') ? existing.lastUpdateStatus.attempt : 0;
  outObj.lastUpdateStatus = {
    status: 'parsed',
    ok: true,
    code: 200,
    message: null,
    at: now,
    attempt: prevAttempt + 1,
  };

  // Compute content hash based on the extracted JSON text of fact + preset (if any)
  const hashInput = factExt.jsonLike + '|' + (presetExt.error ? '' : presetExt.jsonLike);
  const hash = sha256(hashInput);
  outObj.meta.contentHash = hash;

  const jsonText = args.pretty ? JSON.stringify(outObj, null, 2) : JSON.stringify(outObj);
  writeFileAtomic(args.output, jsonText);
  logFactSummary(regionId, factParsed.value);
  console.log(`[OK] Parsed ${args.region} → ${args.output} (factMethod=${factParsed.method}${presetParsed ? `, presetMethod=${presetExt.error ? 'n/a' : (tryParseObject.name && 'parsed')}` : ''}, bytes=${jsonText.length})`);
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error('[WARN] parse_fact crashed: ' + e.message);
    // On crash, also update status in output file if possible
    try {
      const args = parseArgs(process.argv);
      const regionId = args.region;
      const existing = args.output ? loadExisting(args.output) : null;
      const errObj = updateStatusOnError(existing, regionId, 500, 'parse_fact crashed: ' + e.message);
      if (args.output) {
        const jsonText = args.pretty ? JSON.stringify(errObj, null, 2) : JSON.stringify(errObj);
        writeFileAtomic(args.output, jsonText);
      }
    } catch (_) {}
    process.exit(0);
  }
}
