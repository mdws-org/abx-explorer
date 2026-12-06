#!/usr/bin/env node
/* Checks a files.json against the chain: the `live` cases in tools/files-cases.json, then a sample of
   folders per chain whose entries must equal what abxfs-rs (an independent ABX FS reader, which checks
   every id it reads) returns for the same folder.

   Usage: node tools/check-files.mjs <files.json or https URL> --abxfs-rs <path to the abxfs-rs binary>
   Exit 0 when every check passes, 1 when one fails, 2 when it cannot run (no abxfs-rs, unreadable input). */
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const CHAIN_ARG = { 1: 'ethereum', 8453: 'base', 42161: 'arbitrum-one', 4663: 'robinhood' };
const args = process.argv.slice(2);
const src = args[0];
const bin = args.includes('--abxfs-rs') ? args[args.indexOf('--abxfs-rs') + 1] : null;
if (!src || !bin) { console.error('usage: node tools/check-files.mjs <files.json or URL> --abxfs-rs <binary>'); process.exit(2); }

const index = /^https:\/\//.test(src) ? await (await fetch(src)).json() : JSON.parse(readFileSync(src, 'utf8'));
const cases = JSON.parse(readFileSync(new URL('./files-cases.json', import.meta.url), 'utf8')).live;
let failed = 0, skipped = 0;
const fail = (m) => { failed++; console.log(`FAIL ${m}`); };
const ok = (m) => console.log(`ok   ${m}`);

/** One folder's own entries as abxfs-rs reads them: [{name, cid, dir}] in its listing order. */
function chainEntries(chain, cid) {
  const out = execFileSync(bin, ['read', cid, '--chain', CHAIN_ARG[chain]], { encoding: 'utf8', timeout: 300_000 });
  const rows = [];
  for (const line of out.split('\n')) {
    const m = /^([df]) (0x[0-9a-f]{64})\s+(?:\d+\s+\S+\s+)?(.+)$/.exec(line);
    if (!m || m[3] === '.') continue;
    const name = m[1] === 'd' ? m[3].replace(/\/$/, '') : m[3]; // abxfs-rs writes a folder as "name/"
    if (name.includes('/')) continue; // deeper entries: compared when their own folder is sampled
    rows.push({ name, cid: m[2], dir: m[1] === 'd' });
  }
  return rows;
}

const key = (e) => `${e.dir ? 'd' : 'f'} ${e.cid} ${e.name}`;

for (const c of cases) {
  if (c.names) {
    const d = index.dirs.find((x) => x.chain === c.chain && x.cid === c.cid);
    if (!d || !d.entries) { fail(`${c.name}: folder not in the index or not read`); continue; }
    const got = d.entries.map((e) => e.name).sort(), want = [...c.names].sort();
    JSON.stringify(got) === JSON.stringify(want) ? ok(c.name) : fail(`${c.name}: index has ${JSON.stringify(got)}`);
  } else if (c.fileCid) {
    const f = index.files.find((x) => x.chain === c.chain && x.cid === c.fileCid);
    if (!f) { fail(`${c.name}: file not in the index`); continue; }
    f.codec === c.codec && f.outputHash === c.outputHash ? ok(c.name) : fail(`${c.name}: codec ${f.codec}, outputHash ${f.outputHash}`);
  } else if (c.sample) {
    for (const chain of Object.keys(CHAIN_ARG).map(Number)) {
      const read = index.dirs.filter((d) => d.chain === chain && Array.isArray(d.entries) && d.entries.length);
      // A chain with folders but none read yet would sample nothing and pass: that is a failure of coverage.
      if (!read.length && index.dirs.some((d) => d.chain === chain)) { fail(`chain ${chain}: has folders but none with entries read, so nothing could be compared`); continue; }
      // Spread the sample over the chain's history: first, last and evenly between.
      const pick = [...new Set(Array.from({ length: Math.min(c.sample, read.length) }, (_, i) => Math.round(i * (read.length - 1) / Math.max(1, c.sample - 1))))].map((i) => read[i]);
      for (const d of pick) {
        let want;
        try { want = chainEntries(chain, d.cid); } catch (e) {
          if (/unknown chain/.test(String(e.stderr || e.message))) { skipped++; console.log(`SKIP chain ${chain} folder ${d.cid.slice(0, 10)}: this abxfs-rs build does not know chain ${chain}`); continue; }
          fail(`chain ${chain} folder ${d.cid}: abxfs-rs read failed: ${String(e.message).slice(0, 200)}`); continue; }
        const a = d.entries.map(key).sort(), b = want.map(key).sort();
        JSON.stringify(a) === JSON.stringify(b) ? ok(`chain ${chain} folder ${d.cid.slice(0, 10)}: ${a.length} entries match abxfs-rs`) : fail(`chain ${chain} folder ${d.cid}: index ${a.length} entries, abxfs-rs ${b.length}; first difference ${a.find((x) => !b.includes(x)) || b.find((x) => !a.includes(x))}`);
      }
    }
  }
}
console.log(`${failed ? `${failed} failed` : 'all checked passed'}${skipped ? `, ${skipped} skipped (not checked)` : ''}`);
process.exit(failed ? 1 : 0);
