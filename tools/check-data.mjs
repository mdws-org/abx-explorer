#!/usr/bin/env node
/* Checks contracts.json, abx-owners.json and files.json against schema/*.schema.json.

   Usage: node tools/check-data.mjs contracts|owners|files <file or https URL> ...
   Exit 0 when every input passes, 1 when any fails, 2 on a usage or schema error.

   No dependencies: this implements the JSON Schema 2020-12 keywords the two schemas use and
   refuses any other keyword, so a schema edit can never be silently ignored here. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SCHEMAS = {
  contracts: path.join(ROOT, 'schema', 'contracts.schema.json'),
  owners: path.join(ROOT, 'schema', 'abx-owners.schema.json'),
  files: path.join(ROOT, 'schema', 'files.schema.json'),
};

const ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description', '$comment', '$defs']);
const KEYWORDS = new Set(['type', 'enum', 'const', 'pattern', 'minimum', 'maximum', 'minItems', 'maxItems', 'required',
  'properties', 'additionalProperties', 'propertyNames', 'items', 'prefixItems', 'anyOf', '$ref']);

export class SchemaError extends Error {}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function hasType(v, t) {
  switch (t) {
    case 'null': return v === null;
    case 'boolean': return typeof v === 'boolean';
    case 'string': return typeof v === 'string';
    case 'integer': return Number.isInteger(v);
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'array': return Array.isArray(v);
    case 'object': return typeOf(v) === 'object';
    default: throw new SchemaError(`unknown type ${t}`);
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function resolve(root, ref) {
  const m = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(ref);
  if (!m || !root.$defs || !root.$defs[m[1]]) throw new SchemaError(`unresolvable $ref ${ref}`);
  return root.$defs[m[1]];
}

/** Every reason `value` fails `schema`, each as "<json path>: <reason>". Empty when it passes. */
export function validate(schema, value, root = schema, at = '$') {
  for (const k of Object.keys(schema)) {
    if (!KEYWORDS.has(k) && !ANNOTATIONS.has(k)) throw new SchemaError(`unsupported keyword ${k} at ${at}`);
  }
  if (schema.$ref) return validate(resolve(root, schema.$ref), value, root, at);
  const errs = [];
  const fail = (msg) => errs.push(`${at}: ${msg}`);

  if (schema.type !== undefined) {
    const types = [].concat(schema.type);
    if (!types.some((t) => hasType(value, t))) {
      fail(`is ${typeOf(value)}, expected ${types.join(' or ')}`);
      return errs;
    }
  }
  if (schema.enum && !schema.enum.some((e) => same(e, value))) fail(`${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  if ('const' in schema && !same(schema.const, value)) fail(`${JSON.stringify(value)} is not ${JSON.stringify(schema.const)}`);
  if (schema.anyOf) {
    const branches = schema.anyOf.map((s) => validate(s, value, root, at));
    if (!branches.some((b) => b.length === 0)) fail(`matches none of anyOf (${branches.map((b) => b[0]).join('; ')})`);
  }

  if (typeof value === 'string' && schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) {
    fail(`${JSON.stringify(value.slice(0, 80))} does not match ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) fail(`${value} is below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) fail(`${value} is above ${schema.maximum}`);
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail(`has ${value.length} items, fewer than ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail(`has ${value.length} items, more than ${schema.maxItems}`);
    const prefix = schema.prefixItems || [];
    value.forEach((v, i) => {
      const s = i < prefix.length ? prefix[i] : schema.items;
      if (s) errs.push(...validate(s, v, root, `${at}[${i}]`));
    });
  }

  if (typeOf(value) === 'object') {
    for (const r of schema.required || []) if (!(r in value)) fail(`missing ${r}`);
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(value)) {
      if (schema.propertyNames) errs.push(...validate(schema.propertyNames, k, root, `${at} key ${JSON.stringify(k)}`));
      if (k in props) errs.push(...validate(props[k], v, root, `${at}.${k}`));
      else if (schema.additionalProperties === false) fail(`unexpected ${k}`);
      else if (typeOf(schema.additionalProperties) === 'object') errs.push(...validate(schema.additionalProperties, v, root, `${at}.${k}`));
    }
  }
  return errs;
}

/** The owner index's cross-reference rule: every holding names a collection that exists. */
function ownerIndexErrors(ix) {
  if (typeOf(ix) !== 'object' || !Array.isArray(ix.collections) || typeOf(ix.owners) !== 'object') return [];
  const n = ix.collections.length, errs = [];
  for (const [w, holdings] of Object.entries(ix.owners)) {
    for (const h of Array.isArray(holdings) ? holdings : []) {
      if (Array.isArray(h) && Number.isInteger(h[0]) && h[0] >= n) errs.push(`$.owners.${w}: collection index ${h[0]} is past the ${n} collections`);
    }
  }
  return errs;
}

/** The file index's cross-reference rule: every folder entry is a file or folder of the same chain in the index. */
function filesIndexErrors(ix) {
  if (typeOf(ix) !== 'object' || !Array.isArray(ix.dirs) || !Array.isArray(ix.files)) return [];
  const has = new Set([...ix.files.map((f) => `f:${f.chain}:${f.cid}`), ...ix.dirs.map((d) => `d:${d.chain}:${d.cid}`)]);
  const errs = [];
  ix.dirs.forEach((d, i) => {
    for (const e of Array.isArray(d.entries) ? d.entries : []) {
      if (!has.has(`${e.dir ? 'd' : 'f'}:${d.chain}:${e.cid}`)) errs.push(`$.dirs[${i}]: entry ${JSON.stringify(String(e.name).slice(0, 60))} names ${e.dir ? 'folder' : 'file'} ${e.cid}, which is not in the index on chain ${d.chain}`);
    }
  });
  return errs;
}

const loaded = {};
export function checkData(kind, value) {
  if (!SCHEMAS[kind]) throw new SchemaError(`unknown kind ${kind}; use ${Object.keys(SCHEMAS).join(' or ')}`);
  loaded[kind] ||= JSON.parse(readFileSync(SCHEMAS[kind], 'utf8'));
  const errs = validate(loaded[kind], value);
  if (kind === 'owners') return errs.concat(ownerIndexErrors(value));
  if (kind === 'files') return errs.concat(filesIndexErrors(value));
  return errs;
}

async function readInput(src) {
  if (/^https:\/\//.test(src)) {
    const r = await fetch(src, { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`${src}: HTTP ${r.status}`);
    return r.json();
  }
  return JSON.parse(readFileSync(src, 'utf8'));
}

/** Limits on freshness. maxUsesUnread: at most that many collections left unread by the last pass.
    Age limits, in hours. maxAge: generatedAt must be set, not in the future and that recent (files.json moves it only when the index is
    current). maxUsesAge: uses.checkedAt, the last finished pass over every collection's dependency list, must
    exist and be that recent and not in the future. Returns the problems found. */
export function ageProblems(value, { maxAge, maxUsesAge, maxUsesUnread } = {}, now = Date.now()) {
  const errs = [];
  // A time up to AHEAD_OK hours ahead of this clock is a difference between two clocks, not a fault.
  const hoursOld = (at) => (typeof at === 'string' ? (now - Date.parse(at)) / 3_600_000 : NaN);
  if (maxAge) {
    const at = value ? value.generatedAt : undefined, hours = hoursOld(at);
    if (typeof at !== 'string') errs.push('generatedAt is not set');
    else if (!(hours >= -AHEAD_OK)) errs.push(`generatedAt ${at} is not a past time`);
    else if (!(hours <= maxAge)) errs.push(`generatedAt ${at} is ${hours.toFixed(1)} hours old, over ${maxAge}`);
  }
  if (maxUsesAge) {
    const at = value && value.uses ? value.uses.checkedAt : undefined, hours = hoursOld(at);
    if (typeof at !== 'string') errs.push('uses: no pass over the collections has finished (uses.checkedAt is not set)');
    else if (!(hours >= -AHEAD_OK)) errs.push(`uses.checkedAt ${at} is not a past time`);
    else if (!(hours <= maxUsesAge)) errs.push(`uses.checkedAt ${at} is ${hours.toFixed(1)} hours old, over ${maxUsesAge}`);
  }
  if (Number.isInteger(maxUsesUnread)) {
    const unread = value && value.uses && Array.isArray(value.uses.unread) ? value.uses.unread.length : 0;
    if (unread > maxUsesUnread) errs.push(`uses: ${unread} collection(s) unread in the last pass, over ${maxUsesUnread}`);
  }
  return errs;
}
const AHEAD_OK = 5 / 60;

/** Take `--name N` out of argv: [the number or null, argv without the pair, whether the flag was given]. */
function takeHours(argv, name) {
  const at = argv.indexOf(name);
  return at < 0 ? [null, argv, false] : [Number(argv[at + 1]), argv.filter((_, i) => i !== at && i !== at + 1), true];
}

async function main(argv) {
  const [maxAge, rest, askedAge] = takeHours(argv, '--max-age-hours');
  const [maxUsesAge, rest2, askedUses] = takeHours(rest, '--max-uses-age-hours');
  const [maxUsesUnread, [kind, ...inputs], askedUnread] = takeHours(rest2, '--max-uses-unread');
  const hours = (n) => n > 0 && Number.isFinite(n);
  if (!kind || !inputs.length || (askedAge && !hours(maxAge)) || (askedUses && !hours(maxUsesAge))
      || (askedUnread && !(Number.isInteger(maxUsesUnread) && maxUsesUnread >= 0))) {
    console.error('usage: node tools/check-data.mjs contracts|owners|files <file or https URL> ... [--max-age-hours N] [--max-uses-age-hours N] [--max-uses-unread N]');
    return 2;
  }
  let failed = 0;
  for (const src of inputs) {
    let errs;
    try {
      const value = await readInput(src);
      errs = checkData(kind, value);
      errs.push(...ageProblems(value, { maxAge, maxUsesAge, maxUsesUnread: askedUnread ? maxUsesUnread : undefined }));
    } catch (e) {
      if (e instanceof SchemaError) { console.error(`schema error: ${e.message}`); return 2; }
      errs = [`could not read: ${e.message}`];
    }
    if (errs.length) {
      failed++;
      console.log(`FAIL ${src}: ${errs.length} problem(s)`);
      for (const e of errs.slice(0, 20)) console.log(`  ${e}`);
      if (errs.length > 20) console.log(`  ... ${errs.length - 20} more`);
    } else {
      console.log(`ok ${src}`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
