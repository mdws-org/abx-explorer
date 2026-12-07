/* ABX FS file index: every file and folder stored on ABX FS on the covered chains, the names
   folders give them, the projects published from them, and the Art Blocks dependency
   registry's ABX FS pointers. Published as files.json (schema/files.schema.json).

   Sources, all chain reads:
   - FileCreated and DirectoryCreated logs of the ABX FS stores (same address on every chain);
     a file's name exists only as an entry of a folder, read with DirectoryStore.getEntries.
   - The uploader is the sender of the transaction that logged the creation.
   - Projects: the publish ledger (lens.publishRange), the org's name() and the project's
     "abxfs.name" token parameter.
   - Registry: DependencyRegistryV0 on Ethereum. Before contracts 1.7.0 it has no ABX FS
     pointer and getDependencyAbxfsFileCid reverts, which reads as "points at nothing".

   refreshFiles does the reads through an injected `io`, so this module never fetches or
   stores anything itself. */

export const FILES_VERSION = 1;

export const FILE_STORE = '0x8b6077a1d6953d96687005b9408d56a655b4d155';
export const DIR_STORE = '0x4273e4e078f47303ca15b11959eeb61f3fc94c11';
export const LENS = '0x2ef71c4780e70f64507f04bd1fde35ec3713269e';
export const REGISTRY = '0x37861f95882acdba2ccd84f5bfc4598e2ecdddaf';
export const T_FILE = '0xf724545738e44cca2afa0fcd8e7ed3c6b86a8958788edf2ab2c2c10f8f284650';
export const T_DIR = '0x95a499379308bc77ef96c5f87e26f7ca68d7fff71e0730cfbe6406ccffabb5da';
const SEL = {
  getEntries: '0xd63c1062', publishRange: '0x78b2b594', name: '0x06fdde03', tokenParamData: '0x84f6687f',
  depNames: '0x9532f2f4', depFileCid: '0x26182c51',
  depCount: '0xd90f5df2', depByIndex: '0xcfc59afd', // dependencyCount(), dependencyByIndex(uint256) on a collection
};
const KEY_NAME = '61627866732e6e616d65'.padEnd(64, '0'); // "abxfs.name" as bytes32

/** Covered chains: id, the first block either store has code at, and the confirmation depth. */
export const FS_CHAINS = [
  { id: 1, deploy: 26330982, confirm: 12 },
  { id: 8453, deploy: 53439828, confirm: 30 },
  { id: 42161, deploy: 520735220, confirm: 2400 }, // about 10 minutes of Arbitrum blocks
  { id: 4663, deploy: 111187220, confirm: 30 },
];
export const REGISTRY_CHAIN = 1;

const LOG_SPAN = 2_500_000, MIN_SPAN = 1_000, BATCH = 20, ENTRY_PAGE = 100, PUBLISH_PAGE = 100, MAX_TX_TRIES = 48;
const MAX_NAME = 512, MAX_MIME = 128, MAX_DEPS = 256;
const HASH = /^0x[0-9a-f]{64}$/, ADDR = /^0x[0-9a-f]{40}$/;
const ZERO = '0x' + '0'.repeat(64);

const clean = (s, max) => s.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '').slice(0, max);
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const hex = (n) => `0x${n.toString(16)}`;

/* ── ABI decoding (hex string in, values out; anything malformed throws) ─────── */

class Abi {
  constructor(h) {
    if (typeof h !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(h)) throw new Error('not hex');
    this.h = h.slice(2).toLowerCase();
    this.len = this.h.length / 2;
  }
  word(at) {
    if (at < 0 || at + 32 > this.len) throw new Error(`read past end at ${at}`);
    return this.h.slice(at * 2, at * 2 + 64);
  }
  num(at) {
    const v = BigInt(`0x${this.word(at)}`);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`number too large at ${at}`);
    return Number(v);
  }
  big(at) { return BigInt(`0x${this.word(at)}`).toString(); }
  b32(at) { return `0x${this.word(at)}`; }
  addr(at) { return `0x${this.word(at).slice(24)}`; }
  bytes(at) {
    const n = this.num(at);
    if (at + 32 + n > this.len) throw new Error(`bytes past end at ${at}`);
    return this.h.slice((at + 32) * 2, (at + 32 + n) * 2);
  }
}

function utf8(hexBytes) {
  const u = new Uint8Array(hexBytes.length / 2);
  for (let i = 0; i < u.length; i++) u[i] = parseInt(hexBytes.slice(i * 2, i * 2 + 2), 16);
  return new TextDecoder('utf-8', { fatal: false }).decode(u);
}

const ascii32 = (b32) => {
  const s = utf8(b32.slice(2).replace(/(00)+$/, ''));
  return /^[\x20-\x7e]+$/.test(s) ? s : b32;
};

/** A FileCreated log as a file record (uploader not read yet). */
export function decodeFileLog(log, chain) {
  const a = new Abi(log.data);
  const cid = String(log.topics[1]).toLowerCase();
  if (!HASH.test(cid)) throw new Error('bad file cid');
  const codec = a.b32(64) === ZERO ? null : ascii32(a.b32(64));
  const out = a.b32(96);
  return {
    chain, cid, mime: clean(utf8(a.bytes(a.num(32))), MAX_MIME), size: a.num(160), codec,
    outputHash: out === ZERO ? null : out, block: parseInt(log.blockNumber, 16), time: parseInt(log.blockTimestamp, 16), from: null,
  };
}

/** A DirectoryCreated log as a folder record (entries and uploader not read yet), plus its entry count. */
export function decodeDirLog(log, chain) {
  const a = new Abi(log.data);
  const cid = String(log.topics[1]).toLowerCase();
  if (!HASH.test(cid)) throw new Error('bad folder cid');
  return {
    dir: { chain, cid, block: parseInt(log.blockNumber, 16), time: parseInt(log.blockTimestamp, 16), from: null, entries: null },
    count: a.num(32),
  };
}

/** DirectoryStore.getEntries return data: [(string name, bytes32 cid, bool isDirectory)]. Names are raw bytes on chain. */
export function decodeEntries(h) {
  const a = new Abi(h);
  const A = a.num(0), n = a.num(A), base = A + 32, out = [];
  for (let i = 0; i < n; i++) {
    const t = base + a.num(base + 32 * i);
    out.push({ name: clean(utf8(a.bytes(t + a.num(t))), MAX_NAME), cid: a.b32(t + 32), dir: a.num(t + 64) !== 0 });
  }
  return out;
}

/** lens.publishRange return data: [(address org, (bytes32 cid, address publisher, uint publishedAt, uint version, uint tokenId))]. */
export function decodePublishes(h, chain) {
  const a = new Abi(h);
  const A = a.num(0), n = a.num(A), out = [];
  for (let i = 0; i < n; i++) {
    const r = A + 32 + i * 192;
    out.push({ chain, org: a.addr(r), cid: a.b32(r + 32), publisher: a.addr(r + 64), time: a.num(r + 96), version: a.num(r + 128), token: a.big(r + 160) });
  }
  return out;
}

/** An ABI `string` or `bytes` return as text, or null when there is none. */
export function decodeText(h, max = MAX_NAME) {
  if (!h || h === '0x') return null;
  const a = new Abi(h);
  const s = clean(utf8(a.bytes(a.num(0))), max).trim();
  return s || null;
}

/** An ABI `string[]` return. */
export function decodeStringArray(h) {
  const a = new Abi(h);
  const A = a.num(0), n = a.num(A), base = A + 32, out = [];
  for (let i = 0; i < n; i++) out.push(clean(utf8(a.bytes(base + a.num(base + 32 * i))), 64));
  return out;
}

const bytes32Of = (s) => {
  const h = Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, '0')).join('');
  if (h.length > 64) throw new Error(`dependency name over 32 bytes: ${s}`);
  return h.padEnd(64, '0');
};

/* ── state ───────────────────────────────────────────────────────────────── */

export function emptyIndex() {
  return { version: FILES_VERSION, generatedAt: new Date(0).toISOString(), chains: {}, dirs: [], files: [], projects: [], registry: { checkedAt: null, deps: [] }, uses: { checkedAt: null, collections: [] } };
}

/** The refresh's own bookkeeping, kept beside the index. */
export function emptyState() {
  return { span: {}, pendingTx: [], pendingDirs: [], partial: {}, turn: 0, usesAt: 0, usesUnread: [], lease: 0 };
}

/** Coerce a stored index or state back into shape, so a damaged file restarts cleanly instead of throwing every run. */
export function normalize(index, state) {
  const i = index && typeof index === 'object' && index.version === FILES_VERSION ? index : emptyIndex();
  for (const k of ['dirs', 'files', 'projects']) if (!Array.isArray(i[k])) i[k] = [];
  if (!i.chains || typeof i.chains !== 'object') i.chains = {};
  if (!i.registry || !Array.isArray(i.registry.deps)) i.registry = { checkedAt: null, deps: [] };
  if (!i.uses || !Array.isArray(i.uses.collections)) i.uses = { checkedAt: null, collections: [] };
  const s = { ...emptyState(), ...(state && typeof state === 'object' ? state : {}) };
  for (const k of ['pendingTx', 'pendingDirs']) if (!Array.isArray(s[k])) s[k] = [];
  for (const k of ['span', 'partial']) if (!s[k] || typeof s[k] !== 'object' || Array.isArray(s[k])) s[k] = {};
  return { index: i, state: s };
}

const key = (chain, cid) => `${chain}:${cid}`;

/** Add one chain's logs to the index. A CID is created once per chain, so a repeat is ignored. */
export function addLogs(index, state, chain, logs) {
  const seen = new Set([...index.files, ...index.dirs].filter((r) => r.chain === chain).map((r) => key(r.chain, r.cid)));
  const byTx = new Map();
  for (const l of logs) {
    if (l.removed || !Array.isArray(l.topics) || l.topics.length < 2) continue;
    const t0 = String(l.topics[0]).toLowerCase(), addr = String(l.address).toLowerCase();
    let rec;
    try {
      if (t0 === T_FILE && addr === FILE_STORE) rec = { file: decodeFileLog(l, chain) };
      else if (t0 === T_DIR && addr === DIR_STORE) rec = decodeDirLog(l, chain);
    } catch (e) { console.warn('files: skipped a log that does not decode', chain, l.transactionHash, e.message); continue; }
    if (!rec) continue;
    if (rec.file) {
      rec = rec.file;
      if (seen.has(key(chain, rec.cid))) continue;
      index.files.push(rec);
    } else {
      const d = rec;
      rec = d.dir;
      if (seen.has(key(chain, rec.cid))) continue;
      index.dirs.push(rec);
      if (d.count > 0) state.pendingDirs.push([chain, rec.cid, 0, d.count]);
      else rec.entries = [];
    }
    seen.add(key(chain, rec.cid));
    const tx = String(l.transactionHash).toLowerCase();
    if (!byTx.has(tx)) byTx.set(tx, []);
    byTx.get(tx).push(rec.cid);
  }
  for (const [tx, cids] of byTx) state.pendingTx.push([chain, tx, cids]);
}

/** Set the uploader on every record a transaction created. */
export function setSender(index, chain, cids, from) {
  if (!ADDR.test(from)) return;
  const want = new Set(cids);
  for (const r of [...index.files, ...index.dirs]) if (r.chain === chain && want.has(r.cid) && r.from === null) r.from = from;
}

/* ── refresh ─────────────────────────────────────────────────────────────── */

/** Calls in groups of BATCH, one JSON-RPC batch each. `io.batch` returns one entry per call: {result} or {error}. */
async function batched(io, chain, calls, onResult) {
  for (let i = 0; i < calls.length; i += BATCH) {
    if (io.left() < 1) return false;
    const part = calls.slice(i, i + BATCH);
    const res = await io.batch(chain, part.map((c) => c.req));
    part.forEach((c, j) => onResult(c, res[j] || { error: 'missing' }));
  }
  return true;
}

const ethCall = (to, data) => ({ method: 'eth_call', params: [{ to, data }, 'latest'] });

async function readLogs(io, index, state, chain, reserve) {
  const head = parseInt(await io.rpc(chain.id, 'eth_blockNumber', []), 16) - chain.confirm;
  let from = (index.chains[chain.id]?.block ?? chain.deploy - 1) + 1;
  while (from <= head && io.left() > reserve) {
    const span = state.span[chain.id] || LOG_SPAN;
    const to = Math.min(head, from + span - 1);
    let logs;
    try {
      logs = await io.rpc(chain.id, 'eth_getLogs', [{ address: [FILE_STORE, DIR_STORE], topics: [[T_FILE, T_DIR]], fromBlock: hex(from), toBlock: hex(to) }]);
    } catch (e) {
      if (!io.isRangeError(e) || span <= MIN_SPAN) throw e;
      state.span[chain.id] = Math.max(MIN_SPAN, Math.floor(span / 4));
      continue;
    }
    if (!Array.isArray(logs)) throw new Error(`eth_getLogs on ${chain.id}: not a list`);
    // A provider that omits blockTimestamp would give every record a null time; stop before the cursor moves.
    if (logs.some((l) => !l.removed && !/^0x[0-9a-f]+$/i.test(String(l.blockTimestamp)))) throw new Error(`eth_getLogs on ${chain.id}: logs carry no blockTimestamp`);
    addLogs(index, state, chain.id, logs);
    index.chains[chain.id] = { block: to }; // only after the whole range was read and added
    if (span < LOG_SPAN) state.span[chain.id] = Math.min(LOG_SPAN, span * 2); // a passing provider error must not shrink it for good
    from = to + 1;
  }
  return from > head;
}

async function readSenders(io, index, state) {
  for (const chain of FS_CHAINS) {
    const mine = state.pendingTx.filter((p) => p[0] === chain.id);
    if (!mine.length) continue;
    const done = new Set();
    const calls = mine.map((p) => ({ p, req: { method: 'eth_getTransactionByHash', params: [p[1]] } }));
    await batched(io, chain.id, calls, (c, r) => {
      if (r.error || !r.result) { c.p[3] = (c.p[3] || 0) + 1; if (c.p[3] >= MAX_TX_TRIES) done.add(c.p); return; } // retried next run, up to MAX_TX_TRIES
      setSender(index, chain.id, c.p[2], String(r.result.from || '').toLowerCase());
      done.add(c.p);
    });
    state.pendingTx = state.pendingTx.filter((p) => !done.has(p));
  }
}

async function readEntries(io, index, state) {
  const byKey = new Map(index.dirs.map((d) => [key(d.chain, d.cid), d]));
  const failed = new Set(); // folders whose page failed this run: not asked again until the next run
  while (state.pendingDirs.length && io.left() > 0) {
    const before = JSON.stringify(state.pendingDirs);
    await readEntryPages(io, state, byKey, failed);
    if (JSON.stringify(state.pendingDirs) === before) return; // no page succeeded: try again next run
  }
}

async function readEntryPages(io, state, byKey, failed) {
  for (const chain of FS_CHAINS) {
    const mine = state.pendingDirs.filter((p) => p[0] === chain.id && !failed.has(key(p[0], p[1])));
    if (!mine.length) continue;
    const calls = mine.map((p) => {
      const end = Math.min(p[3], p[2] + ENTRY_PAGE);
      return { p, end, req: ethCall(DIR_STORE, SEL.getEntries + p[1].slice(2) + word(p[2]) + word(end)) };
    });
    await batched(io, chain.id, calls, (c, r) => {
      if (r.error || !r.result) { failed.add(key(c.p[0], c.p[1])); return; }
      let got;
      try { got = decodeEntries(r.result); } catch { failed.add(key(c.p[0], c.p[1])); return; }
      if (got.length !== c.end - c.p[2]) { failed.add(key(c.p[0], c.p[1])); return; } // a short page is read again, never counted as the rest
      const k = key(c.p[0], c.p[1]);
      const acc = (state.partial[k] || []).concat(got);
      if (c.end < c.p[3]) { state.partial[k] = acc; c.p[2] = c.end; return; }
      delete state.partial[k];
      const d = byKey.get(k);
      if (d) d.entries = acc;
      c.p[2] = -1;
    });
    state.pendingDirs = state.pendingDirs.filter((p) => p[2] !== -1);
  }
}

async function readProjects(io, index, state) {
  for (const chain of FS_CHAINS) {
    if (io.left() < 2) return;
    // lens keeps an append-only list of publishes, so the index's own count is the cursor: a run whose state
    // save failed reads the same page again without adding its rows twice.
    const cur = index.projects.filter((p) => p.chain === chain.id).length;
    let res;
    try { res = await io.call(chain.id, LENS, SEL.publishRange + word(cur) + word(PUBLISH_PAGE)); } catch (e) { if (io.isFatal(e)) throw e; continue; }
    if (!res) continue;
    const rows = decodePublishes(res, chain.id);
    for (const r of rows) index.projects.push({ ...r, orgName: null, name: null });
  }
  // Names: an org's name is frozen at creation; a project's name can change, so every run reads them again.
  for (const chain of FS_CHAINS) {
    const mine = index.projects.filter((p) => p.chain === chain.id);
    if (!mine.length) continue;
    const orgs = [...new Set(mine.map((p) => p.org))];
    const toks = [...new Map(mine.map((p) => [`${p.org}:${p.token}`, p])).values()];
    const orgName = {}, projName = {};
    const calls = [
      ...orgs.map((o) => ({ kind: 'org', o, req: ethCall(o, SEL.name) })),
      ...toks.map((p) => ({ kind: 'tok', k: `${p.org}:${p.token}`, req: ethCall(p.org, SEL.tokenParamData + word(p.token) + KEY_NAME) })),
    ];
    const complete = await batched(io, chain.id, calls, (c, r) => {
      if (r.error) return;
      let v;
      try { v = decodeText(r.result, 128); } catch { return; } // a reply that does not decode keeps the last known name
      if (c.kind === 'org') orgName[c.o] = v; else projName[c.k] = v;
    });
    for (const p of mine) {
      if (p.org in orgName) p.orgName = orgName[p.org];
      const k = `${p.org}:${p.token}`;
      if (k in projName) p.name = projName[k];
    }
    if (!complete) return;
  }
}

async function readRegistry(io, index) {
  if (io.left() < 2) return;
  const listed = await io.call(REGISTRY_CHAIN, REGISTRY, SEL.depNames);
  if (!listed) return; // the list could not be read: keep the last full read
  const names = decodeStringArray(listed);
  const deps = names.map((name) => ({ name, fileCid: null }));
  const calls = deps.map((d) => ({ d, req: ethCall(REGISTRY, SEL.depFileCid + bytes32Of(d.name)) }));
  const complete = await batched(io, REGISTRY_CHAIN, calls, (c, r) => {
    // A revert means the registry has no ABX FS pointer for it (or is older than contracts 1.7.0).
    if (r.error) { if (!io.isRevert(r.error)) c.failed = true; return; }
    const v = String(r.result || '').toLowerCase();
    c.d.fileCid = HASH.test(v) && v !== ZERO ? v : null;
  });
  if (!complete || calls.some((c) => c.failed)) return; // keep the last full read rather than publish a partial one
  index.registry = { checkedAt: new Date(io.now() * 1000).toISOString(), deps };
}

/** One dependencyByIndex reply, (resolution, ref): a registry name ({ name }) or a contract ({ contract }).
    Null for anything else, which the caller treats as not read. */
export function decodeDependency(h) {
  const x = String(h || '').replace(/^0x/, '').toLowerCase();
  if (x.length < 128 || /[^0-9a-f]/.test(x)) return null;
  const kind = x.slice(0, 64), ref = x.slice(64, 128);
  if (/^0{63}1$/.test(kind)) return { contract: `0x${ref.slice(0, 40)}` };
  if (!/^0{64}$/.test(kind)) return null;
  const name = utf8(ref.replace(/(00)+$/, ''));
  return name && /^[\x21-\x7e]{1,32}$/.test(name) ? { name } : null;
}

/** Which libraries each code collection names. One chain's next BATCH collections a run, so a pass over the
    whole list takes several runs. `collections` is the list of { chain, address } to read; the cursor is
    `usesAt` (a position in that list, sorted) with `usesKey` (the last collection read), so a list that
    grew or shrank between runs continues after that collection instead of skipping or repeating one.

    A collection listed after the cursor passed its place is read on the next pass.

    A collection is kept only while it is listed and names something. A read that fails for one collection
    leaves what was known about it and puts it on the pass's unread list. When a pass finishes,
    `uses.checkedAt` is stamped and `uses.unread` names the collections it could not read. A batch that fails
    throws before anything moves. When the budget cannot cover every dependency read of the batch, the
    collections it does cover are applied and the cursor stops before the first one it does not; a collection
    that alone needs more than the budget left is passed over as unread. */
export async function readUses(io, index, state, collections) {
  const order = (a, b) => a.chain - b.chain || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
  const keyOf = (c) => `${c.chain}:${c.address}`;
  const list = (collections || []).filter((c) => c && Number.isInteger(c.chain) && ADDR.test(c.address)).sort(order);
  if (!list.length) return;
  if (io.left() < 2) { console.warn('files: uses not read, no budget left'); return; }
  const markUnread = (c) => {
    if (!Array.isArray(state.usesUnread)) state.usesUnread = [];
    if (!state.usesUnread.some((u) => keyOf(u) === keyOf(c))) state.usesUnread.push({ chain: c.chain, address: c.address });
  };
  const finishPass = () => {
    const unread = Array.isArray(state.usesUnread) ? state.usesUnread : [];
    if (unread.length) console.warn(`files: uses pass ended with ${unread.length} collection(s) unread`);
    index.uses.checkedAt = new Date(io.now() * 1000).toISOString();
    index.uses.unread = unread;
    state.usesUnread = [];
    delete state.usesFailed;
    state.usesAt = 0;
    delete state.usesKey;
  };
  let at = Number.isInteger(state.usesAt) && state.usesAt >= 0 && state.usesAt < list.length ? state.usesAt : 0;
  // The list changed under the cursor: continue after the last collection read.
  const m = /^(\d+):(0x[0-9a-f]{40})$/.exec(typeof state.usesKey === 'string' ? state.usesKey : '');
  if (m && (at === 0 || keyOf(list[at - 1]) !== state.usesKey)) {
    const last = { chain: Number(m[1]), address: m[2] };
    at = list.findIndex((c) => order(c, last) > 0);
    if (at < 0) { finishPass(); at = 0; }
  }
  const chain = list[at].chain;
  const part = [];
  for (let i = at; i < list.length && part.length < BATCH && list[i].chain === chain; i++) part.push(list[i]);
  const counts = await io.batch(chain, part.map((c) => ethCall(c.address, SEL.depCount)));
  // Per collection, in order: its deps now ([] for none), null to keep what was known, or an entry still to read.
  const got = part.map((c, j) => {
    const r = counts[j] || { error: 'missing' };
    if (r.error) return io.isRevert(r.error) ? [] : null; // a contract without dependencyCount names nothing
    const v = String(r.result || '');
    const n = /^0x[0-9a-f]{64}$/i.test(v) && BigInt(v) <= 100000n ? Number(BigInt(v)) : null;
    if (n === null) return null;
    return n === 0 ? [] : { deps: new Array(Math.min(n, MAX_DEPS)).fill(null), ok: true, truncated: n > MAX_DEPS };
  });
  // How many collections, from the first, the remaining budget can read in full.
  let room = io.left() * BATCH, done = 0;
  for (; done < part.length; done++) {
    const need = Array.isArray(got[done]) || got[done] === null ? 0 : got[done].deps.length;
    if (need > room) break;
    room -= need;
  }
  // A collection that needs more than the whole budget left is passed over as unread, so it cannot hold the rest up.
  if (!done) {
    console.warn(`files: uses of ${keyOf(part[0])} not read, it needs more budget than is left`);
    got[0] = null;
    done = 1;
  }
  const calls = [];
  for (let j = 0; j < done; j++) {
    const e = got[j];
    if (!e || Array.isArray(e)) continue;
    for (let i = 0; i < e.deps.length; i++) calls.push({ entry: e, i, req: ethCall(part[j].address, SEL.depByIndex + i.toString(16).padStart(64, '0')) });
  }
  const complete = await batched(io, chain, calls, (c, r) => {
    const d = r.error ? null : decodeDependency(r.result);
    if (d) c.entry.deps[c.i] = d; else c.entry.ok = false;
  });
  if (!complete) { console.warn('files: uses not read, budget ran out part way'); return; }
  const by = new Map(index.uses.collections.map((u) => [keyOf(u), u]));
  for (let j = 0; j < done; j++) {
    const c = part[j], e = got[j];
    const deps = Array.isArray(e) ? e : e && e.ok ? e.deps : null;
    if (deps === null) {
      markUnread(c);
      console.warn(`files: uses of ${keyOf(c)} not read, kept as they were`);
    } else if (deps.length) by.set(keyOf(c), { chain: c.chain, address: c.address, deps, ...(e.truncated ? { truncated: true } : {}) });
    else by.delete(keyOf(c));
  }
  // A collection that is no longer listed is no longer read, so it is not kept.
  const listed = new Set(list.map(keyOf));
  index.uses.collections = [...by.values()].filter((u) => listed.has(keyOf(u))).sort(order);
  const next = at + done;
  if (next >= list.length) finishPass();
  else { state.usesAt = next; state.usesKey = keyOf(part[done - 1]); }
}

/** One refresh pass. Mutates `index` and `state` as it goes, so whatever was read before the budget ran out is kept.
    `collections` is the code collections whose dependency lists are read (readUses). */
export async function refreshFiles(io, index, state, collections = []) {
  let current = true;
  // The first chain read rotates each run, so a short budget cannot leave the same chains behind every hour.
  const turn = Number.isInteger(state.turn) ? state.turn % FS_CHAINS.length : 0;
  state.turn = turn + 1;
  for (const chain of [...FS_CHAINS.slice(turn), ...FS_CHAINS.slice(0, turn)]) {
    if (io.left() < 6) { current = false; break; }
    try { current = (await readLogs(io, index, state, chain, 5)) && current; } catch (e) { if (io.isFatal(e)) throw e; current = false; console.warn('files: logs', chain.id, e.message); }
  }
  try { await readEntries(io, index, state); } catch (e) { if (io.isFatal(e)) throw e; console.warn('files: entries', e.message); }
  try { await readSenders(io, index, state); } catch (e) { if (io.isFatal(e)) throw e; console.warn('files: senders', e.message); }
  try { await readProjects(io, index, state); } catch (e) { if (io.isFatal(e)) throw e; console.warn('files: projects', e.message); }
  try { await readRegistry(io, index); } catch (e) { if (io.isFatal(e)) throw e; console.warn('files: registry', e.message); }
  try { await readUses(io, index, state, collections); } catch (e) { if (io.isFatal(e)) throw e; console.warn('files: uses', e.message); }
  // generatedAt is when every chain's logs were last read up to its confirmed head, so its age is how far
  // behind the index is: a stalled chain leaves it where it was, and the daily live check reports the age.
  if (current) index.generatedAt = new Date(io.now() * 1000).toISOString();
}
