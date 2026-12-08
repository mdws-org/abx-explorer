/* Runs the cases in tools/files-cases.json against web/files.js, the same file the page loads.
   The `live` cases need the chain and run in tools/check-files.mjs instead. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const cases = JSON.parse(readFileSync(new URL('./files-cases.json', import.meta.url), 'utf8'));
const root = {};
vm.runInNewContext(readFileSync(new URL('../web/files.js', import.meta.url), 'utf8'), { globalThis: root, BigInt, encodeURIComponent, decodeURIComponent });
const { prepare, search, folders, drop, links, registryFor } = root.abxFiles;
const plain = (v) => JSON.parse(JSON.stringify(v)); // values from the page's VM realm, as plain JSON
const model = prepare(cases.index, cases.libraries);
const names = (rows) => plain(rows).map((r) => r.name);

for (const c of cases.search) {
  test(`search: ${c.name}`, () => {
    const got = search(model, c.query, { showUnnamed: !!c.showUnnamed });
    const n = names(got);
    for (const want of c.includes || []) assert.ok(n.includes(want), `"${c.query}" does not list ${want}: ${JSON.stringify(n)}`);
    for (const not of c.excludes || []) assert.ok(!n.includes(not), `"${c.query}" lists ${not}`);
    if (c.first) assert.equal(n[0], c.first, `"${c.query}" lists first ${n[0]}`);
    if (c.firstChains) assert.deepEqual(plain(got[0].chains), c.firstChains);
    if (c.firstLabel) assert.equal(got[0].label, c.firstLabel);
    if (c.count) {
      if (!Object.keys(c.count).length) assert.equal(got.length, 0, `"${c.query}" lists ${got.length}`);
      for (const [name, k] of Object.entries(c.count)) assert.equal(n.filter((x) => x === name).length, k, `${name} listed ${n.filter((x) => x === name).length} times`);
    }
  });
}

for (const c of cases.folders) {
  test(`folders: ${c.name}`, () => {
    const got = folders(model);
    if (c.order) assert.deepEqual(plain(got).map((f) => f.cid), c.order);
    if (c.cid) {
      const f = got.find((x) => x.cid === c.cid);
      assert.ok(f, `no folder ${c.cid}`);
      if (c.chains) assert.deepEqual(plain(f.chains), c.chains);
      if ('fileCount' in c) assert.equal(f.fileCount, c.fileCount);
      if ('project' in c) assert.equal(f.project, c.project);
      if ('org' in c) assert.equal(f.org, c.org);
      if ('version' in c) assert.equal(f.version, c.version);
    }
  });
}

for (const c of cases.drop) {
  test(`drop: ${c.name}`, () => {
    const got = plain(drop(model, { keccak: c.keccak, cid: c.cid })).map((r) => r.cid).sort();
    assert.deepEqual(got, [...c.found].sort());
  });
}

for (const c of cases.links) {
  test(`links: ${c.name}`, () => {
    const got = links(c.chain, c.root, c.path);
    if (c.abx) assert.equal(got.abx, c.abx);
    if (c.mirror) assert.equal(got.mirror, c.mirror);
    if (c.viewer) assert.equal(got.viewer, c.viewer);
    if (c.viewerPrefix) assert.ok(got.viewer.startsWith(c.viewerPrefix), got.viewer);
    if (c.abxSuffix) assert.ok(got.abx.endsWith(c.abxSuffix), got.abx);
  });
}

for (const c of cases.registry) {
  test(`registry: ${c.name}`, () => {
    const m = c.registryUnread ? prepare({ ...cases.index, registry: { checkedAt: null, deps: [] } }, cases.libraries) : model;
    const got = registryFor(m, c.libraryDep ? { dep: c.libraryDep } : { cid: c.cid });
    assert.equal(got.state, c.state, got.text);
    for (const s of c.says || []) assert.ok(got.text.includes(s), `does not say "${s}": ${got.text}`);
  });
}

/* Cases on a small index of their own, for rules files-cases.json has no fixture for: a folder with an unread
   subfolder, a dot path segment, and a file named in two folders. */
const H = (c) => '0x' + c.repeat(64);
const small = {
  dirs: [
    { chain: 8453, cid: H('1'), block: 1, time: 10, from: null, entries: [{ name: 'index.html', cid: H('a'), dir: false }, { name: 'assets', cid: H('2'), dir: true }] },
    { chain: 8453, cid: H('2'), block: 1, time: 9, from: null, entries: null },
    { chain: 8453, cid: H('3'), block: 2, time: 13, from: null, entries: [{ name: 'bundle.js', cid: H('b'), dir: false }] },
    { chain: 8453, cid: H('4'), block: 3, time: 12, from: null, entries: [{ name: 'lib/p5.min.js', cid: H('b'), dir: false }] },
  ],
  files: [
    { chain: 8453, cid: H('a'), mime: 'text/html', size: 1, codec: null, outputHash: null, block: 1, time: 9, from: null },
    { chain: 8453, cid: H('b'), mime: 'application/javascript', size: 1, codec: null, outputHash: null, block: 1, time: 9, from: null },
  ],
  projects: [], registry: { checkedAt: null, deps: [] },
};
const sm = prepare(small, { libraries: [] });

test('folder by contents: a folder with a subfolder not read yet never matches', () => {
  assert.deepEqual(plain(root.abxFiles.folderByContents(sm, [['index.html', [H('a')]]])), []);
});

test('links: a path segment of "." or ".." cannot walk out of the root', () => {
  const l = links(8453, H('1'), '../../etc');
  assert.ok(!l.abx.includes('/../') && !l.viewer.includes('/../'), JSON.stringify(plain(l)));
});

test('search: a file named in two folders is shown by the path that matches', () => {
  assert.equal(plain(search(sm, 'p5.min.js'))[0].name, 'lib/p5.min.js');
});

/* Shareable links: tools/files-links-cases.json. */
const linkCases = JSON.parse(readFileSync(new URL('./files-links-cases.json', import.meta.url), 'utf8'));
const { parseLink, linkFor, find } = root.abxFiles;

for (const c of linkCases.parse) {
  test(`link parse: ${c.name}`, () => {
    const got = plain(parseLink(c.search));
    if (c.view) assert.deepEqual(got, c.view);
    if (c.qLength) assert.equal(got.q.length, c.qLength);
  });
}
for (const c of linkCases.build) test(`link build: ${c.name}`, () => assert.equal(linkFor(c.view), c.link));
for (const c of linkCases.roundTrip) {
  test(`link: ${c.name}`, () => {
    for (const v of c.views) assert.deepEqual(plain(parseLink(linkFor(v).replace(/#files$/, ''))), v);
  });
}
for (const c of linkCases.find) {
  test(`link find: ${c.name}`, () => {
    if (c.which === 'everyFile') {
      for (const f of cases.index.files) assert.equal(find(model, f.cid)?.cid, f.cid, `no row for ${f.cid}`);
    } else assert.equal(find(model, c.cid) !== null, c.found);
  });
}

/* A published folder's collection: tools/files-collection-cases.json. */
const collCases = JSON.parse(readFileSync(new URL('./files-collection-cases.json', import.meta.url), 'utf8'));
const pub = collCases.published;
for (const c of collCases.cases) {
  test(`collection: ${c.name}`, () => {
    const F = root.abxFiles;
    if (c.via === 'folders') assert.equal(F.folders(model).find((f) => f.cid === pub.cid).collection, pub.collection);
    else if (c.via === 'folder') assert.equal(F.folder(model, pub.cid).collection, pub.collection);
    else if (c.via === 'foldersUnpublished') {
      const rest = F.folders(model).filter((f) => f.cid !== pub.cid);
      assert.ok(rest.length > 0);
      for (const f of rest) assert.equal(f.collection, null);
    } else if (c.via === 'search') {
      const rows = F.search(model, c.query, {});
      assert.ok(rows.length > 0);
      for (const r of rows) assert.equal(r.projects[0].collection, pub.collection);
    } else if (c.via === 'upperOrg') {
      const idx = JSON.parse(JSON.stringify(cases.index));
      for (const p of idx.projects) p.org = '0x' + p.org.slice(2).toUpperCase();
      assert.equal(F.folders(F.prepare(idx, cases.libraries)).find((f) => f.cid === pub.cid).collection, pub.collection);
    } else assert.fail(`unknown case kind ${c.via}`);
  });
}

/* Which collections name a library file: tools/files-usedby-cases.json. */
const usedCases = JSON.parse(readFileSync(new URL('./files-usedby-cases.json', import.meta.url), 'utf8'));
for (const c of usedCases.cases) {
  test(`used by: ${c.name}`, () => {
    const F = root.abxFiles;
    const m = F.prepare(c.noUses ? cases.index : { ...cases.index, uses: usedCases.uses }, cases.libraries);
    const got = plain(F.usedBy(m, { cid: c.cid }));
    assert.equal(got.dep, c.dep);
    assert.equal(got.loads, c.loads);
    assert.deepEqual(got.collections, c.collections);
    assert.equal(got.read, c.read === undefined ? true : c.read);
  });
}

test('used by: a registry that points the name at another file does not make this file the loaded one', () => {
  const F = root.abxFiles;
  const c = usedCases.cases[0];
  const other = '0x' + '77'.repeat(32);
  const registry = { ...cases.index.registry, deps: cases.index.registry.deps.map((d) => (d.name === c.dep ? { ...d, fileCid: other } : d)) };
  const got = F.usedBy(F.prepare({ ...cases.index, registry, uses: usedCases.uses }, cases.libraries), { cid: c.cid });
  assert.equal(got.loads, false);
  assert.deepEqual(plain(got.collections), c.collections);
});

test('links: a long search with a character pair at the limit is cut whole, in the address and read back', () => {
  const q = 'a'.repeat(199) + '\u{1F50E}' + 'b';
  const link = linkFor({ q, file: null, folder: null });
  const back = parseLink(link.split('#')[0]).q;
  assert.equal(back, 'a'.repeat(199) + '\u{1F50E}');
  assert.equal(parseLink('?q=' + encodeURIComponent(q)).q, back);
});

/* View state beyond the links: tools/files-view-cases.json. */
const viewCases = JSON.parse(readFileSync(new URL('./files-view-cases.json', import.meta.url), 'utf8'));
const { wantsUnnamed, sameView, titleFor, usesNote } = root.abxFiles;
for (const c of viewCases.unnamed) test(`view unnamed: ${c.name}`, () => assert.equal(wantsUnnamed(c.search), c.on));
for (const c of viewCases.build) test(`view build: ${c.name}`, () => assert.equal(linkFor(c.view), c.link));
for (const c of viewCases.spaces) test(`view spaces: ${c.name}`, () => assert.equal(parseLink(c.search).q, c.q));
for (const c of viewCases.same) test(`view same: ${c.name}`, () => { assert.equal(sameView(c.a, c.b), c.same); assert.equal(sameView(c.b, c.a), c.same); });
for (const c of viewCases.title) test(`view title: ${c.name}`, () => assert.equal(titleFor(c.view, c.label), c.title));
for (const c of viewCases.usesNote) test(`view uses note: ${c.name}`, () => assert.equal(usesNote(c.uses), c.note));

/* The libraries one collection names: tools/files-libs-cases.json. */
const libCases = JSON.parse(readFileSync(new URL('./files-libs-cases.json', import.meta.url), 'utf8'));
for (const c of libCases.cases) {
  test(`libs of: ${c.name}`, () => {
    const idx = c.noUses ? { ...cases.index } : { ...cases.index, uses: usedCases.uses };
    if (c.truncated) idx.uses = { ...idx.uses, collections: idx.uses.collections.map((u) => (`${u.chain}:${u.address}` === c.key ? { ...u, truncated: true } : u)) };
    if (c.registryPoints) idx.registry = { ...idx.registry, deps: idx.registry.deps.map((d) => (d.name === c.registryPoints.name ? { ...d, fileCid: c.registryPoints.cid } : d)) };
    assert.deepEqual(plain(root.abxFiles.libsOf(prepare(idx, cases.libraries), c.key)), { read: c.read, truncated: c.truncated, libs: c.libs });
  });
}

/* The Libraries view: tools/files-libraries-cases.json. */
const lvCases = JSON.parse(readFileSync(new URL('./files-libraries-cases.json', import.meta.url), 'utf8'));
test('libraries view: every registry library, most collections first', () => {
  const got = plain(root.abxFiles.libraries(prepare({ ...cases.index, uses: usedCases.uses }, cases.libraries)));
  assert.deepEqual(got.rows, lvCases.rows);
  assert.deepEqual({ libraries: got.libraries, stored: got.stored }, lvCases.counts);
});
test('libraries view: without the dependency data, by name with no collections', () => {
  const got = plain(root.abxFiles.libraries(prepare(cases.index, cases.libraries)));
  assert.deepEqual(got.rows.map((r) => r.name), lvCases.noUses.names);
  assert.ok(got.rows.every((r) => r.collections.length === 0));
});
for (const c of lvCases.wants) test(`libraries view wants: ${c.name}`, () => assert.equal(root.abxFiles.wantsLibraries(c.search), c.on));
for (const c of lvCases.build) test(`libraries view build: ${c.name}`, () => assert.equal(linkFor(c.view), c.link));
for (const c of lvCases.same) test(`libraries view same: ${c.name}`, () => { assert.equal(sameView(c.a, c.b), c.same); assert.equal(sameView(c.b, c.a), c.same); });
for (const c of lvCases.title) test(`libraries view title: ${c.name}`, () => assert.equal(titleFor(c.view, c.label), c.title));

test('libraries view: a registry entry pointing at a file that is not this library here does not count as pointing', () => {
  const registry = { ...cases.index.registry, deps: cases.index.registry.deps.map((d) => (d.name === 'p5@1.0.0' ? { ...d, fileCid: '0x' + '77'.repeat(32) } : d)) };
  const got = root.abxFiles.libraries(prepare({ ...cases.index, registry }, cases.libraries));
  assert.equal(got.rows.find((r) => r.name === 'p5@1.0.0').points, false);
});

/* Cases added after the third review: tools/files-r3-cases.json. */
const r3 = JSON.parse(readFileSync(new URL('./files-r3-cases.json', import.meta.url), 'utf8'));
for (const c of r3.pointer) {
  test(`registry pointer: ${c.name}`, () => {
    const registry = c.registryPoints ? { ...cases.index.registry, deps: cases.index.registry.deps.map((d) => (d.name === c.lib ? { ...d, fileCid: c.registryPoints } : d)) } : cases.index.registry;
    assert.equal(root.abxFiles.pointerOf(prepare({ ...cases.index, registry }, cases.libraries), c.lib), c.state);
  });
}
for (const c of r3.usesNote) test(`view uses note: ${c.name}`, () => assert.equal(usesNote(c.uses), c.note));

/* Library files named by the registry's own pointer: tools/files-registry-cases.json. */
const regCases = JSON.parse(readFileSync(new URL('./files-registry-cases.json', import.meta.url), 'utf8'));
const pointed = (points) => ({ ...cases.index.registry, deps: cases.index.registry.deps.map((d) => (d.name in points ? { ...d, fileCid: points[d.name] } : d)) });
for (const c of regCases.cases) {
  test(`registry names: ${c.name}`, () => {
    const m = prepare({ ...cases.index, registry: pointed(c.points) }, cases.libraries);
    const f = m.files.get(c.file);
    assert.equal(f.lib ? f.lib.dep : null, c.dep);
    assert.equal(!!(f.lib && f.lib.byRegistry), c.byRegistry);
    assert.equal(root.abxFiles.pointerOf(m, c.lib), c.pointer);
    assert.equal(plain(root.abxFiles.search(m, c.file)).find((r) => r.cid === c.file)?.label ?? null, c.label);
  });
}
for (const c of regCases.usedBy) {
  test(`registry names, used by: ${c.name}`, () => {
    const uses = c.uses ? { checkedAt: usedCases.uses.checkedAt, collections: c.uses } : usedCases.uses;
    const got = plain(root.abxFiles.usedBy(prepare({ ...cases.index, registry: pointed(c.points), uses }, cases.libraries), { cid: c.file }));
    assert.equal(got.dep, c.dep);
    assert.equal(got.loads, c.loads);
    assert.deepEqual(got.collections, c.collections);
  });
}

test('registry names: a scoped package name keeps its leading @ and splits at the last', () => {
  const registry = { ...cases.index.registry, deps: [...cases.index.registry.deps, { name: '@scope/lib@2.0.0', fileCid: '0xd51a97d197e052299e2ef11718c4185435ea3d14ec04ec3276c807dc5d1654d0' }] };
  const f = prepare({ ...cases.index, registry }, cases.libraries).files.get('0xd51a97d197e052299e2ef11718c4185435ea3d14ec04ec3276c807dc5d1654d0');
  assert.deepEqual([f.lib.name, f.lib.version, f.lib.dep], ['@scope/lib', '2.0.0', '@scope/lib@2.0.0']);
});
