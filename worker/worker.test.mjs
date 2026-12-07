import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from './worker.js';

// An R2 bucket in memory: put stamps `uploaded` from a clock that only moves forward.
function bucket(seed = {}) {
  const store = new Map();
  let clock = Date.parse('2026-11-06T00:00:00Z');
  const B = {
    store,
    seed(k, v) { store.set(k, { body: typeof v === 'string' ? v : JSON.stringify(v), uploaded: new Date(clock += 1000) }); },
    async get(k) { const e = store.get(k); return e ? { uploaded: e.uploaded, json: async () => JSON.parse(e.body) } : null; },
    async head(k) { const e = store.get(k); return e ? { uploaded: e.uploaded } : null; },
    async put(k, v) { B.seed(k, v); },
    json(k) { const e = store.get(k); return e && JSON.parse(e.body); },
  };
  for (const [k, v] of Object.entries(seed)) B.seed(k, v);
  return B;
}

const reply = (v, status = 200) => new Response(typeof v === 'string' ? v : JSON.stringify(v), { status });

// Chains report nothing new; the resolver answers from `projects` and `project(address)`.
function stubFetch({ projects = [], project = () => reply('', 404) } = {}) {
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://services.abx.io/')) {
      const { method } = JSON.parse(init.body);
      return reply({ result: method === 'eth_blockNumber' ? '0x1000' : method === 'eth_getLogs' ? [] : '0x' });
    }
    if (u === 'https://resolver.abx.io/api/projects') return reply(projects);
    const m = /\/api\/project\/(0x[0-9a-f]{40})$/.exec(u);
    if (m) return project(m[1]);
    if (u.startsWith('https://api.telegram.org/')) return reply({ ok: true });
    return reply('', 404);
  };
}

async function run(BUCKET, cron) {
  const warn = console.warn;
  console.warn = () => {};
  try { await worker.scheduled({ cron }, { BUCKET, AI: { run: async () => ({ response: '' }) } }); } finally { console.warn = warn; }
}

const QUARTER = '*/15 * * * *', HOURLY = '7 * * * *';
const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40), W1 = '0x' + '1'.repeat(40), W2 = '0x' + '2'.repeat(40);
const nowS = () => Math.floor(Date.now() / 1000);
const live = (chainId, address, owner) => reply({ chainId, address, tokens: [{ tokenId: '0', lifecycle: 'live', owner }] });

test('owner index: generatedAt is the oldest read, so a collection that keeps failing ages the file', async () => {
  const old = nowS() - 3 * 86400;
  const R2 = bucket({
    'state/abx-owners.json': { collections: { [`8453:${A}`]: { fetchedAt: old, owners: { [W1]: 1 } }, [`8453:${B}`]: { fetchedAt: old, owners: {} } } },
  });
  stubFetch({
    projects: [{ chainId: 8453, address: A }, { chainId: 8453, address: B }],
    project: (a) => (a === A ? reply('down', 500) : live(8453, B, W2)),
  });
  await run(R2, QUARTER);
  const ix = R2.json('abx-owners.json');
  assert.equal(ix.generatedAt, new Date(old * 1000).toISOString());
  assert.deepEqual(ix.owners, { [W1]: [[0, 1]], [W2]: [[1, 1]] });
});

test('owner index: one short projects list neither drops a collection nor publishes; two in a row remove it', async () => {
  const t = nowS() - 600;
  const R2 = bucket({
    'state/abx-owners.json': { collections: { [`8453:${A}`]: { fetchedAt: t, owners: { [W1]: 1 } }, [`84532:${B}`]: { fetchedAt: t, owners: { [W2]: 1 } } } },
  });
  stubFetch({ projects: [{ chainId: 8453, address: A }], project: () => live(8453, A, W1) });
  await run(R2, QUARTER);
  assert.equal(R2.json('abx-owners.json'), undefined);
  assert.ok(R2.json('state/abx-owners.json').collections[`84532:${B}`]);
  await run(R2, QUARTER);
  const ix = R2.json('abx-owners.json');
  assert.deepEqual(ix.collections.map((c) => c.address), [A]);
  assert.equal(R2.json('state/abx-owners.json').collections[`84532:${B}`], undefined);
});

const quietNews = (extra = {}) => ({ seenReleases: ['abx-cli@1.0.0'], alerts: { minter: nowS(), refresh: nowS() }, lease: 0, ...extra });
const entry = (title, body) => ({ date: '2026-11-06', tag: 'Release', title, body, sources: [['abx-cli 1.1.0', 'https://github.com/ArtBlocks/abx']] });

test('feed: the hourly run rewrites a feed.xml older than news.json', async () => {
  const R2 = bucket({ 'state/news.json': quietNews() });
  R2.seed('feed.xml', '<feed/>');
  R2.seed('news.json', { entries: [entry('abx-cli 1.1.0 released', 'The command line tool can now upload a folder.')] });
  stubFetch();
  await run(R2, HOURLY);
  assert.match(R2.store.get('feed.xml').body, /abx-cli 1\.1\.0 released/);
});

test('feed: characters XML 1.0 forbids are dropped', async () => {
  const R2 = bucket({ 'state/news.json': quietNews(), 'news.json': { entries: [entry('abx-cli\u000b 1.1.0', 'Uploads\u0001 are checked first.')] } });
  stubFetch();
  await run(R2, HOURLY);
  const feed = R2.store.get('feed.xml').body;
  assert.match(feed, /<title>abx-cli 1\.1\.0<\/title>/);
  assert.doesNotMatch(feed, /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
});

// The hourly run's file index: a run with nothing new keeps what the index held and still passes the schema.
test('published files: an hourly run rewrites files.json that passes the schema and keeps its folders', async () => {
  const { checkData } = await import('../tools/check-data.mjs');
  const seed = JSON.parse(readFileSync(new URL('../tools/files-cases.json', import.meta.url), 'utf8')).index;
  const R2 = bucket({ 'files.json': seed });
  stubFetch();
  await run(R2, HOURLY);
  const out = R2.json('files.json');
  assert.ok(out, 'the run published no files.json');
  assert.deepEqual(checkData('files', out), []);
  assert.equal(out.dirs.length, seed.dirs.length);
  assert.equal(out.files.length, seed.files.length);
  assert.notEqual(out.generatedAt, seed.generatedAt, 'generatedAt was not moved on');
  assert.ok(R2.json('state/files.json'), 'the run saved no state');
});

test('published files: a files.json that cannot be read is left as it was, not replaced by an empty index', async () => {
  const seed = JSON.parse(readFileSync(new URL('../tools/files-cases.json', import.meta.url), 'utf8')).index;
  const R2 = bucket({ 'files.json': seed });
  const get = R2.get;
  R2.get = async (k) => { if (k === 'files.json') throw new Error('R2 is having a moment'); return get(k); };
  stubFetch();
  await run(R2, HOURLY);
  assert.deepEqual(R2.json('files.json'), seed);
});

test('published files: logs that carry no blockTimestamp leave the chain cursor where it was', async () => {
  const seed = JSON.parse(readFileSync(new URL('../tools/files-cases.json', import.meta.url), 'utf8')).index;
  const R2 = bucket({ 'files.json': seed });
  const at = seed.chains['8453'].block;
  const log = {
    address: '0x8b6077a1d6953d96687005b9408d56a655b4d155', blockNumber: '0x' + (at + 5).toString(16), transactionHash: '0x' + 'e'.repeat(64),
    topics: ['0xf724545738e44cca2afa0fcd8e7ed3c6b86a8958788edf2ab2c2c10f8f284650', '0x' + 'c'.repeat(64)], data: '0x',
  };
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://services.abx.io/')) return reply('', 404);
    const body = JSON.parse(init.body);
    const one = (m) => ({ jsonrpc: '2.0', id: m.id, result: m.method === 'eth_blockNumber' ? '0x' + (at + 1000).toString(16) : m.method === 'eth_getLogs' && String(url).endsWith('/8453') ? [log] : m.method === 'eth_getLogs' ? [] : '0x' });
    return reply(Array.isArray(body) ? body.map(one) : one(body));
  };
  await run(R2, HOURLY);
  const out = R2.json('files.json');
  assert.equal(out.chains['8453'].block, at);
  assert.equal(out.files.length, seed.files.length);
});

// The files the page and find3r read must keep the shape in schema/, whatever the run changed.
test('published files: a quarter-hour run writes contracts.json and abx-owners.json that pass the schemas', async () => {
  const { checkData } = await import('../tools/check-data.mjs');
  const fixture = JSON.parse(readFileSync(new URL('../tools/fixtures/contracts.json', import.meta.url), 'utf8'));
  const R2 = bucket({ 'contracts.json': fixture });
  stubFetch({ projects: [{ chainId: 8453, address: A }], project: () => live(8453, A, W1) });
  await run(R2, QUARTER);
  assert.deepEqual(checkData('contracts', R2.json('contracts.json')), []);
  assert.ok(R2.json('abx-owners.json'), 'the run published no owner index');
  assert.deepEqual(checkData('owners', R2.json('abx-owners.json')), []);
});

/* Which libraries each code collection names: worker/uses-cases.json. */
const usesCases = JSON.parse(readFileSync(new URL('./uses-cases.json', import.meta.url), 'utf8'));
const { readUses, decodeDependency } = await import('./files.js');

for (const c of usesCases.decode) {
  test(`uses decode: ${c.name}`, () => assert.deepEqual(decodeDependency(c.result), c.dep));
}
for (const c of usesCases.pass) {
  test(`uses: ${c.name}`, async () => {
    let calls = 0, left = c.left ?? 20;
    const NOW = 1796600000;
    const io = {
      left: () => left,
      now: () => NOW,
      isRevert: (e) => e === 'revert',
      batch: async (chain, reqs) => {
        calls++; left--;
        if (c.throws) throw new Error('HTTP 503');
        return reqs.map((r) => {
          const { to, data } = r.params[0];
          const rep = c.replies[to];
          if (!rep) return { error: 'no such collection in this case' };
          if (data.length === 10) {
            if (rep.count === 'revert') return { error: 'revert' };
            if (rep.count === 'error') return { error: 'timeout' };
            return { result: '0x' + rep.count.toString(16).padStart(64, '0') };
          }
          const d = rep.deps[Number(BigInt('0x' + data.slice(10)))];
          return d === 'error' || d === undefined ? { error: 'timeout' } : { result: d };
        });
      },
    };
    const index = { uses: structuredClone(c.uses) }, state = structuredClone(c.state);
    let threw = false;
    try { await readUses(io, index, state, usesCases.collections); } catch { threw = true; }
    assert.equal(threw, !!c.after.threw);
    assert.deepEqual(index.uses.collections, c.after.collections);
    assert.equal(state.usesAt || 0, c.after.usesAt);
    assert.equal(index.uses.checkedAt !== null, c.after.checked);
    if (c.after.checked) assert.equal(index.uses.checkedAt, new Date(NOW * 1000).toISOString());
    if (c.after.calls !== undefined) assert.equal(calls, c.after.calls);
  });
}

test('uses: a collection whose contract no longer answers dependencyCount is removed', async () => {
  const [a] = usesCases.collections;
  const index = { uses: { checkedAt: null, collections: [{ chain: a.chain, address: a.address, deps: [{ name: 'tone@14.8.15' }] }] } }, state = {};
  const io = { left: () => 20, now: () => 1796600000, isRevert: (e) => e === 'revert', batch: async (_, reqs) => reqs.map(() => ({ error: 'revert' })) };
  await readUses(io, index, state, usesCases.collections);
  assert.deepEqual(index.uses.collections, []);
});

/* readUses beyond the case file: budget, failed passes, a list that changes, the dependency cap. */
const regWord = (s) => '0x' + '0'.repeat(64) + Buffer.from(s).toString('hex').padEnd(64, '0');
const addrOf = (n) => '0x' + n.toString(16).padStart(2, '0').repeat(20);
// replies: address -> number of deps (each named dep<i>), 'error' or 'revert'.
function usesIo(replies, left = 20) {
  const io = {
    calls: 0, left: () => left, now: () => 1796600000, isRevert: (e) => e === 'revert',
    batch: async (chain, reqs) => {
      io.calls++; left--;
      return reqs.map((r) => {
        const { to, data } = r.params[0], rep = replies[to];
        if (rep === 'revert') return { error: 'revert' };
        if (rep === 'error' || rep === undefined) return { error: 'timeout' };
        if (data.length === 10) return { result: '0x' + rep.toString(16).padStart(64, '0') };
        return { result: regWord(`dep${Number(BigInt('0x' + data.slice(10)))}`) };
      });
    },
  };
  return io;
}
const col = (n, chain = 1) => ({ chain, address: addrOf(n) });
const emptyUses = () => ({ uses: { checkedAt: null, collections: [] } });

test('uses: when the budget covers only some collections, those are applied and the cursor stops before the rest', async () => {
  const list = [col(1), col(2), col(3)], index = emptyUses(), state = {};
  await readUses(usesIo({ [addrOf(1)]: 30, [addrOf(2)]: 0, [addrOf(3)]: 30 }, 3), index, state, list);
  assert.deepEqual(index.uses.collections.map((u) => [u.address, u.deps.length]), [[addrOf(1), 30]]);
  assert.equal(state.usesAt, 2);
  assert.equal(state.usesKey, `1:${addrOf(2)}`);
  assert.equal(index.uses.checkedAt, null);
  await readUses(usesIo({ [addrOf(3)]: 30 }), index, state, list);
  assert.deepEqual(index.uses.collections.map((u) => u.address), [addrOf(1), addrOf(3)]);
  assert.equal(state.usesAt, 0);
  assert.notEqual(index.uses.checkedAt, null);
});

test('uses: a collection that alone needs more than the budget is passed over as unread, and the rest are read', async () => {
  const index = emptyUses(), state = {};
  const known = { chain: 1, address: addrOf(1), deps: [{ name: 'p5@1.9.0' }] };
  index.uses.collections = [known];
  await readUses(usesIo({ [addrOf(1)]: 100, [addrOf(2)]: 1 }, 3), index, state, [col(1), col(2)]);
  assert.deepEqual(index.uses.collections, [known]);
  assert.equal(state.usesAt, 1);
  assert.deepEqual(state.usesUnread, [col(1)]);
  await readUses(usesIo({ [addrOf(2)]: 1 }), index, state, [col(1), col(2)]);
  assert.deepEqual(index.uses.collections.map((u) => u.address), [addrOf(1), addrOf(2)]);
  assert.notEqual(index.uses.checkedAt, null);
  assert.deepEqual(index.uses.unread, [col(1)]);
  assert.deepEqual(state.usesUnread, []);
});

test('uses: a pass in which a collection could not be read is stamped and names it; the next clean pass names none', async () => {
  const list = [col(1), col(2)], index = emptyUses(), state = {};
  await readUses(usesIo({ [addrOf(1)]: 1, [addrOf(2)]: 'error' }), index, state, list);
  assert.notEqual(index.uses.checkedAt, null);
  assert.deepEqual(index.uses.unread, [col(2)]);
  assert.equal(state.usesAt, 0);
  const { checkData } = await import('../tools/check-data.mjs');
  assert.deepEqual(checkData('files', { ...JSON.parse(readFileSync(new URL('../tools/files-cases.json', import.meta.url), 'utf8')).index, uses: index.uses }), []);
  await readUses(usesIo({ [addrOf(1)]: 1, [addrOf(2)]: 0 }), index, state, list);
  assert.deepEqual(index.uses.unread, []);
});

test('uses: a collection that fails on two runs of one pass is listed once', async () => {
  const index = emptyUses(), state = { usesUnread: [col(1)] };
  await readUses(usesIo({ [addrOf(1)]: 'error' }), index, state, [col(1)]);
  assert.deepEqual(index.uses.unread, [col(1)]);
});

test('uses: state left by the earlier counter of failed reads is read as none unread', async () => {
  const index = emptyUses(), state = { usesAt: 0, usesFailed: 2 };
  await readUses(usesIo({ [addrOf(1)]: 0 }), index, state, [col(1)]);
  assert.notEqual(index.uses.checkedAt, null);
  assert.deepEqual(index.uses.unread, []);
  assert.equal('usesFailed' in state, false);
});

test('uses: a collection that is no longer listed is dropped', async () => {
  const index = { uses: { checkedAt: null, collections: [{ chain: 1, address: addrOf(9), deps: [{ name: 'p5@1.9.0' }] }] } };
  await readUses(usesIo({ [addrOf(1)]: 0 }), index, {}, [col(1)]);
  assert.deepEqual(index.uses.collections, []);
});

test('uses: a collection listed before the cursor between runs does not make the next run repeat or skip one', async () => {
  const io = usesIo({ [addrOf(1)]: 0, [addrOf(2)]: 0, [addrOf(5)]: 1, [addrOf(6)]: 1, [addrOf(7)]: 1 });
  const seen = [];
  const batch = io.batch;
  io.batch = async (chain, reqs) => { for (const r of reqs) if (r.params[0].data.length === 10) seen.push(r.params[0].to); return batch(chain, reqs); };
  const index = emptyUses();
  // The last run read up to collection 5 of [5, 6, 7]; collections 1 and 2 are listed since.
  await readUses(io, index, { usesAt: 1, usesKey: `1:${addrOf(5)}` }, [col(1), col(2), col(5), col(6), col(7)]);
  assert.deepEqual(seen, [addrOf(6), addrOf(7)]);
  // The last run read up to collection 6 of [5, 6, 7]; collection 5 is gone since.
  seen.length = 0;
  await readUses(io, index, { usesAt: 2, usesKey: `1:${addrOf(6)}` }, [col(6), col(7)]);
  assert.deepEqual(seen, [addrOf(7)]);
});

test('uses: more dependencies than are read is marked on the collection', async () => {
  const index = emptyUses();
  await readUses(usesIo({ [addrOf(1)]: 300 }, 40), index, {}, [col(1)]);
  assert.equal(index.uses.collections[0].deps.length, 256);
  assert.equal(index.uses.collections[0].truncated, true);
  const { checkData } = await import('../tools/check-data.mjs');
  assert.deepEqual(checkData('files', { ...JSON.parse(readFileSync(new URL('../tools/files-cases.json', import.meta.url), 'utf8')).index, uses: index.uses }), []);
  const small = emptyUses();
  await readUses(usesIo({ [addrOf(1)]: 2 }), small, {}, [col(1)]);
  assert.equal('truncated' in small.uses.collections[0], false);
});
