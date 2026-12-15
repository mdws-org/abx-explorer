/* The Files section: loads files.json when the section comes near the screen, then draws the folder
   catalogue or search results, and checks dropped files against the index. The logic lives in
   files.js (window.abxFiles); the library table in libraries.js (window.abxLibraries).

   A dropped file is matched two ways: keccak256 of its bytes against the outputHash a file stored
   with a codec logs, and its as-stored ABX FS CID (planned here with the abxfs-rs WebAssembly
   planner) against the CID of a file stored as is. The bytes never leave the browser; for a file the
   index does not have, its CID (not its bytes) is sent to public RPC nodes for a fileExists check, in
   case it was stored since the last read. */
import { keccak256 } from './vendor/keccak.js';
import initPlanner, { plan_files_summary } from './vendor/abxfs/abxfs.js';

/* global state */
const F = globalThis.abxFiles;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const short = (h) => `${h.slice(0, 6)}…${h.slice(-4)}`;
const day = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);
const hex = (u8) => '0x' + Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
const chainNames = (ids) => ids.map((c) => F.CHAIN_NAMES[c] || `Chain ${c}`).join(', ');
const EXPLORER = { 1: 'https://etherscan.io', 8453: 'https://basescan.org', 42161: 'https://arbiscan.io' };
const RPC = {
    1: 'https://ethereum-rpc.publicnode.com', 8453: 'https://mainnet.base.org',
    42161: 'https://arb1.arbitrum.io/rpc', 4663: 'https://rpc.mainnet.chain.robinhood.com',
};
const FILE_STORE = '0x8b6077a1d6953d96687005b9408d56a655b4d155', DIR_STORE = '0x4273e4e078f47303ca15b11959eeb61f3fc94c11';
const SEL = { fileExists: '0x0cec5f62', directoryExists: '0x61e699c8' };
const PAGE = 25, MAX_DROP_BYTES = 64_000_000, MAX_DROP_FILES = 2000, MAX_LIVE = 20, MAX_REPLAN_BYTES = 64_000_000;

let model = null, index = null, shown = PAGE, open = new Set(), plannerReady = null;
// What the address asks for (?file=, ?folder= or ?q=); the page keeps the address in step as the view changes.
const ui = { ...F.parseLink(location.search), unnamed: F.wantsUnnamed(location.search), libraries: F.wantsLibraries(location.search) };
if (ui.libraries && !ui.file && !ui.folder) ui.q = ''; // the Libraries view has no search of its own
const PAGE_TITLE = document.title;
const linked = !!(ui.q || ui.file || ui.folder || ui.unnamed || ui.libraries) || location.hash === '#files';
// The catalogue's address is spelled with the path: a bare "#files" would keep the query of the view being left.
const CATALOGUE = `${location.pathname}#files`;
// Browsers limit how often the address may be rewritten; the view is right either way, so a refusal is ignored.
const here = (push) => {
    try { history[push ? 'pushState' : 'replaceState'](null, '', (ui.q.trim() || ui.file || ui.folder || ui.unnamed || ui.libraries) ? F.linkFor(ui) : CATALOGUE); } catch (e) { /* address left as it was */ }
};
const viewLink = (view, text, title) => `<a class="mono" href="${esc(F.linkFor(view))}" title="${esc(title)}">${esc(text)}</a>`;

/* A published folder's collection, as a link the page's own click handling (web/app.js, [data-k]) opens in the
   detail view. Null when there is no key, or the collection list has loaded and does not hold it. */
function collectionLink(key, text) {
    if (!key) return null;
    const all = typeof state === 'object' && state && Array.isArray(state.all) ? state.all : [];
    if (all.length && !all.some((c) => `${c.chainId}:${c.address}` === key)) return null;
    return `<a href="#c-${esc(key.replace(':', '-'))}" data-k="${esc(key)}" title="Open this collection">${esc(text)}</a>`;
}

/* "collection: <its name>" as a link to the collection, or '' when collectionLink has none. `fallback` names it
   when the collection list has no name for it. */
function collectionLabel(key, fallback) {
    const all = typeof state === 'object' && state && Array.isArray(state.all) ? state.all : [];
    const c = key ? all.find((x) => `${x.chainId}:${x.address}` === key) : null;
    const link = collectionLink(key, (c && c.name) || fallback || (key ? short(key.split(':')[1]) : ''));
    return link ? `collection: ${link}` : '';
}

/* The collections that name the library a file is (F.usedBy), each a link to its detail view. The line adds
   that the registry points the name at this file when it does. */
const MAX_USED = 6;
/* Collections by key, each its name as a link to its detail view (its short address when the list has no name). */
function collectionList(keys) {
    const all = typeof state === 'object' && state && Array.isArray(state.all) ? state.all : [];
    const one = (key) => {
        const c = all.find((x) => `${x.chainId}:${x.address}` === key);
        const text = c && c.name ? c.name : short(key.split(':')[1]);
        return collectionLink(key, text) || esc(text);
    };
    const more = keys.length - MAX_USED;
    return keys.slice(0, MAX_USED).map(one).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

/* One registry library in the Libraries view. */
function libraryRow(l) {
    const stored = !l.cids.length ? '<span class="dim">not stored</span>'
        : l.cids.length === 1 ? viewLink({ file: l.cids[0] }, short(l.cids[0]), `Link to this file: ${l.cids[0]}`)
        : `<a class="mono" href="${esc(F.linkFor({ q: l.name }))}" title="${l.cids.length} files hold these bytes">${l.cids.length} files</a>`;
    const reg = { here: l.cids.length > 1 ? 'points at one of these files' : 'points at this file', other: 'points at another file', none: 'no file set' }[F.pointerOf(model, l.name)];
    const n = l.collections.length;
    return `<tr>
        <td class="name"><span class="fname">${esc(l.name)}</span></td>
        <td>${stored}</td>
        <td><span class="hint">${reg}</span></td>
        <td>${n ? `${n} collection${n === 1 ? '' : 's'}: ${collectionList(l.collections)}` : '<span class="dim">none</span>'}</td></tr>`;
}

function usedByLine(cid) {
    const u = F.usedBy(model, { cid });
    if (!u.dep || !u.collections.length) return '';
    const n = u.collections.length;
    const list = collectionList(u.collections);
    const lead = `${n} collection${n === 1 ? ' names' : 's name'} it as a dependency${u.loads ? ', and the registry points that name at this file' : ''}`;
    return `<br><span class="hint">${lead}: ${list}.</span>`;
}

function size(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function who(chain, addrs) {
    if (!addrs.length) return '<span class="dim">not read yet</span>';
    const a = addrs[0], base = EXPLORER[chain];
    const t = esc(short(a)) + (addrs.length > 1 ? ` <span class="dim">+${addrs.length - 1}</span>` : '');
    return base ? `<a class="mono" href="${esc(`${base}/address/${a}`)}" target="_blank" rel="noopener" title="${esc(a)}">${t}</a>` : `<span class="mono" title="${esc(a)}">${t}</span>`;
}

function openLinks(chain, root, path) {
    const l = F.links(chain, root, path);
    return `<a href="${esc(l.abx)}" target="_blank" rel="noopener" title="Art Blocks gateway">ABX FS</a>`
        + ` · <a href="${esc(l.mirror)}" target="_blank" rel="noopener" title="Our ABX FS checker">checker</a>`
        + ` · <a href="${esc(l.viewer)}" target="_blank" rel="noopener" title="Read from chain in your browser, no gateway">from chain</a>`;
}

/** One file row: name (with library label and registry line), chains, size, date, the three addresses. */
function fileRow(r) {
    const p = r.paths[0];
    const chain = p ? p.chains[0] : r.chains[0];
    const reg = F.registryFor(model, { cid: r.cid });
    const why = r.lib && r.lib.byRegistry ? 'The Art Blocks dependency registry points this name at this file' : `Same bytes as ${r.lib ? r.lib.source : ''}`;
    const lab = r.label && r.label !== r.name ? ` <span class="tag" title="${esc(why)}">${esc(r.label)}</span>` : (r.label ? ' <span class="tag">library</span>' : '');
    const where = p ? `in folder ${viewLink({ folder: p.root }, short(p.root), `Link to this folder: ${p.root}`)}` + (r.paths.length > 1 ? ` and ${r.paths.length - 1} more` : '') : (r.unnamed ? 'no folder names it' : 'stored on its own');
    const pr = r.projects[0];
    const coll = pr && pr.org ? collectionLabel(pr.collection, pr.org) : '';
    const org = pr && pr.org && !coll ? esc(pr.org) : '';
    const proj = !pr ? '' : (pr.name ? ` · ${esc(pr.name)}${org ? ` (${org})` : ''}` : ` · a project${org ? ` of ${org}` : ''}`) + (coll ? ` · ${coll}` : '');
    return `<tr>
        <td class="name"><span class="fname"${r.unnamed ? ` title="${esc(r.cid)}"` : ''}>${esc(r.unnamed ? `Unnamed file ${short(r.cid)}` : r.name)}</span>${lab}
            <br><span class="hint">${where}${proj} · ${viewLink({ file: r.cid }, short(r.cid), `Link to this file: ${r.cid}`)}${r.codec ? ` · stored ${esc(r.codec)}` : ''}</span>
            ${reg.state ? `<br><span class="hint reg reg-${reg.state}">${esc(reg.text)}</span>` : ''}${usedByLine(r.cid)}</td>
        <td>${esc(chainNames(r.chains))}</td>
        <td class="r">${esc(size(r.size))}</td>
        <td class="r">${esc(day(r.time))}</td>
        <td class="links">${openLinks(chain, p ? p.root : r.cid, p ? p.path : '')}</td>
    </tr>`;
}

function folderRows(f) {
    // A folder published as a project is named by it; any other folder by the first names it holds.
    const list = f.project ? null : F.entries(model, f.cid);
    const peek = list && list.length ? list.slice(0, 3).map((e) => e.name + (e.dir ? '/' : '')).join(', ') + (list.length > 3 ? ` +${list.length - 3}` : '') : 'Folder';
    const title = f.project ? `${esc(f.project)}${f.org ? ` <span class="dim">${esc(f.org)}${f.version > 1 ? `, version ${f.version}` : ''}</span>` : ''}` : esc(peek);
    const isOpen = open.has(f.cid);
    let html = `<tr class="folder${isOpen ? ' is-open' : ''}">
        <td class="name"><button class="fold" type="button" data-cid="${esc(f.cid)}" aria-expanded="${isOpen}">${title}</button>
            <br><span class="hint">${viewLink({ folder: f.cid }, short(f.cid), `Link to this folder: ${f.cid}`)} · ${collectionLabel(f.collection) ? `${collectionLabel(f.collection)} · ` : ''}${openLinks(f.chains[0], f.cid, '')}</span></td>
        <td>${esc(chainNames(f.chains))}</td>
        <td class="r">${f.read ? `${f.fileCount} file${f.fileCount === 1 ? '' : 's'}` : '<span class="dim">reading</span>'}</td>
        <td class="r">${esc(day(f.time))}</td>
    </tr>`;
    if (isOpen) html += `<tr class="entries"><td colspan="4"><p class="hint">Uploaded by ${who(f.chains[0], f.from)}</p>${entriesList(f.cid, f.chains[0], f.cid, '', 0)}</td></tr>`;
    return html;
}

function entriesList(cid, chain, root, prefix, depth) {
    const list = F.entries(model, cid);
    if (!list) return '<p class="hint">Entries not read yet.</p>';
    if (depth > 8) return `<p class="hint">Deeper folders are not shown here: ${openLinks(chain, root, prefix)}</p>`;
    const SHOW = 300;
    return `<ul class="tree">${list.slice(0, SHOW).map((e) => {
        const path = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.dir) return `<li><span class="fname">${esc(e.name)}/</span>${entriesList(e.cid, chain, root, path, depth + 1)}</li>`;
        const f = e.file;
        const lab = f && f.label ? ` <span class="tag">${esc(f.label)}</span>` : '';
        return `<li><span class="fname">${esc(e.name)}</span>${lab} <span class="hint">${f ? esc(size(f.size)) : ''}</span> <span class="hint">${openLinks(chain, root, path)}</span></li>`;
    }).join('')}${list.length > SHOW ? `<li class="hint">and ${list.length - SHOW} more: ${openLinks(chain, root, prefix)}</li>` : ''}</ul>`;
}

const FILE_HEAD = '<tr><th scope="col">File</th><th scope="col">Chain</th><th scope="col" class="r">Size</th><th scope="col" class="r">Created</th><th scope="col">Open</th></tr>';
const LIBRARY_HEAD = '<tr><th scope="col">Library</th><th scope="col">On ABX FS</th><th scope="col">Registry</th><th scope="col">Named by collections</th></tr>';
const FOLDER_HEAD = '<tr><th scope="col">Folder</th><th scope="col">Chain</th><th scope="col" class="r">Files</th><th scope="col" class="r">Created</th></tr>';

function render() {
    if (!model) return;
    // One view at a time: a file or folder view has no switches, and the Libraries view no search or unnamed switch.
    if (ui.file || ui.folder) ui.unnamed = ui.libraries = false;
    else if (ui.libraries) { ui.unnamed = false; ui.q = ''; }
    const head = $('#f-head'), body = $('#f-rows'), more = $('#f-more');
    // When the data was read goes on its own line under the heading, so the count beside the heading stays on one line.
    $('#files-read').textContent = (index.generatedAt ? `index read ${new Date(index.generatedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC · ` : '') + F.usesNote(index.uses);
    const shownItem = ui.file ? F.find(model, ui.file) : ui.folder ? F.folder(model, ui.folder) : null;
    document.title = F.titleFor(ui, !shownItem ? '' : ui.file ? (shownItem.unnamed ? '' : shownItem.name) : (shownItem.project || '')) || PAGE_TITLE;
    const chip = $('#f-unnamed');
    chip.classList.toggle('on', ui.unnamed);
    chip.setAttribute('aria-pressed', String(ui.unnamed));
    const lchip = $('#f-libraries');
    lchip.classList.toggle('on', !!ui.libraries && !ui.file && !ui.folder);
    lchip.setAttribute('aria-pressed', String(!!ui.libraries && !ui.file && !ui.folder));
    const all = `<a href="${esc(CATALOGUE)}" id="f-all">Show all folders</a>`;
    if (ui.file) {
        const r = F.find(model, ui.file);
        head.innerHTML = FILE_HEAD;
        body.innerHTML = r ? fileRow(r) : `<tr><td colspan="5" class="hint">No file <span class="mono">${esc(ui.file)}</span> is in the index. It may be on a chain this page does not read, or stored since the index was last read.</td></tr>`;
        more.hidden = true;
        $('#files-count').innerHTML = `${r ? 'One file' : 'Not found'} · ${all}`;
    } else if (ui.folder) {
        const f = F.folder(model, ui.folder);
        if (f) open.add(f.cid);
        head.innerHTML = FOLDER_HEAD;
        body.innerHTML = f ? folderRows(f) : `<tr><td colspan="4" class="hint">No folder <span class="mono">${esc(ui.folder)}</span> is in the index. It may be on a chain this page does not read, or stored since the index was last read.</td></tr>`;
        more.hidden = true;
        $('#files-count').innerHTML = `${f ? 'One folder' : 'Not found'} · ${all}`;
    } else if (ui.libraries) {
        const l = F.libraries(model);
        head.innerHTML = LIBRARY_HEAD;
        body.innerHTML = l.rows.map(libraryRow).join('') || '<tr><td colspan="4" class="hint">The dependency registry has not been read yet.</td></tr>';
        more.hidden = true;
        $('#files-count').innerHTML = `${l.libraries} registry ${l.libraries === 1 ? 'library' : 'libraries'}, ${l.stored} on ABX FS · ${all}`;
    } else if (ui.q.trim() || ui.unnamed) {
        const rows = ui.q.trim() ? F.search(model, ui.q, { showUnnamed: ui.unnamed }) : F.unnamed(model);
        head.innerHTML = FILE_HEAD;
        body.innerHTML = rows.slice(0, shown).map(fileRow).join('') || `<tr><td colspan="5" class="hint">No file matches “${esc(ui.q.trim())}”${ui.unnamed ? '' : ' among named files. Unnamed files are hidden; show them to search those too'}.</td></tr>`;
        more.hidden = rows.length <= shown;
        $('#files-count').textContent = `${rows.length} ${ui.q.trim() ? 'matching' : 'unnamed'} ${rows.length === 1 ? 'file' : 'files'}`;
    } else {
        const all = F.folders(model);
        head.innerHTML = FOLDER_HEAD;
        body.innerHTML = all.slice(0, shown).map(folderRows).join('');
        more.hidden = all.length <= shown;
        const unnamed = [...model.files.values()].filter((f) => !f.paths.length && !f.lib).length;
        $('#files-count').textContent = `${all.length} folders, ${model.files.size} files (${unnamed} unnamed)`;
    }
    // Only a search view marks its words; every other view clears the marks.
    const searching = !ui.file && !ui.folder && !ui.libraries && ui.q.trim();
    if (globalThis.abxMarkSearch) globalThis.abxMarkSearch('files', [body], searching ? ui.q.trim().split(/\s+/) : []);
}

/* ── drop: is this on chain? ─────────────────────────────────────────────── */

async function readEntry(entry, prefix, out) {
    if (out.length > MAX_DROP_FILES) throw new Error(`more than ${MAX_DROP_FILES} files`);
    if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        out.push({ path: prefix + file.name, file });
    } else if (entry.isDirectory) {
        const reader = entry.createReader();
        for (;;) {
            const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
            if (!batch.length) break;
            for (const e of batch) await readEntry(e, `${prefix}${entry.name}/`, out);
        }
    }
}

const planner = () => (plannerReady ||= initPlanner().then(() => true, () => false));

/** MIME type -> a file name the planner really maps to it, for every type the index holds. */
let mimeCache = null;
function mimeProbe(plan) {
    if (mimeCache) return mimeCache;
    mimeCache = new Map();
    const one = new Uint8Array([0x20]);
    for (const [mime, names] of F.mimeNames(model)) {
        const name = names.find((n) => { const p = plan(n, one); return p && p.mimeType === mime; });
        if (name) mimeCache.set(mime, name);
    }
    return mimeCache;
}

async function liveExists(chainIds, store, sel, cid) {
    const hits = await Promise.all(chainIds.map(async (c) => {
        try {
            const r = await fetch(RPC[c], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: store, data: sel + cid.slice(2) }, 'latest'] }), signal: AbortSignal.timeout(8000) });
            const j = await r.json();
            if (typeof j.result !== 'string') return undefined; // an error reply is "did not answer", not "not there"
            return /^0x0*1$/.test(j.result) ? c : null;
        } catch { return undefined; }
    }));
    return { found: hits.filter((c) => typeof c === 'number'), failed: hits.filter((c) => c === undefined).length };
}

async function check(items, label, isFolder = false) {
    const out = $('#f-drop-out');
    if (!model) { out.textContent = 'The file index is still loading; try again in a moment.'; return; }
    const total = items.reduce((n, i) => n + i.bytes.length, 0);
    if (total > MAX_DROP_BYTES) { out.textContent = `That is ${size(total)}; this check reads at most ${size(MAX_DROP_BYTES)}.`; return; }
    out.innerHTML = '<p class="hint">Checking…</p>';
    const canPlan = await planner();
    const plan = (name, bytes) => {
        try { return JSON.parse(plan_files_summary([name], Float64Array.from([bytes.length]), bytes, true, false, [])).files[0]; } catch { return null; }
    };
    const others = canPlan ? mimeProbe(plan) : new Map();
    const rows = [];
    let replanLeft = MAX_REPLAN_BYTES;
    for (const it of items) {
        const k = hex(keccak256(it.bytes));
        const first = canPlan ? plan(it.path.split('/').pop() || 'file', it.bytes) : null;
        const cid = first ? first.cid : null;
        let hits = F.drop(model, { keccak: k, cid }), asMime = null;
        // Not found under the MIME type its name gives: the same bytes may be stored under another type.
        // Each try plans the whole file again, so the tries share one byte budget per drop.
        if (!hits.length && first && it.bytes.length * others.size <= replanLeft) {
            replanLeft -= it.bytes.length * others.size;
            for (const [mime, name] of others) {
                if (mime === first.mimeType) continue;
                const p = plan(name, it.bytes);
                if (!p || p.mimeType !== mime) continue;
                hits = F.drop(model, { cid: p.cid });
                if (hits.length) { asMime = { stored: mime, given: first.mimeType }; break; }
            }
        }
        rows.push({ it, k, cid, hits, asMime });
    }
    const misses = rows.filter((r) => !r.hits.length && r.cid);
    const live = new Map();
    await Promise.all(misses.slice(0, MAX_LIVE).map(async (r) => live.set(r, await liveExists(Object.keys(RPC).map(Number), FILE_STORE, SEL.fileExists, r.cid))));
    let rootLine = '';
    if (isFolder && canPlan) {
        try {
            const paths = items.map((i) => i.path), sizes = Float64Array.from(items.map((i) => i.bytes.length));
            const all = new Uint8Array(total);
            let o = 0;
            for (const i of items) { all.set(i.bytes, o); o += i.bytes.length; }
            let root = null;
            try { root = JSON.parse(plan_files_summary(paths, sizes, all, true, false, [])).rootCid; } catch { root = null; }
            const d = root ? model.dirs.get(root) : null;
            const same = d ? [] : F.folderByContents(model, rows.map((r) => [r.it.path, r.hits.map((h) => h.cid)]));
            const line = (cid, how) => {
                const x = model.dirs.get(cid), chains = [...x.chains];
                return `<p>The whole folder is on ABX FS as <span class="mono" title="${esc(cid)}">${esc(short(cid))}</span> on ${esc(chainNames(chains))}${how}. ${openLinks(chains[0], cid, '')}</p>`;
            };
            rootLine = d ? line(root, '')
                : same.length ? same.map((c) => line(c, ' (its files were compressed when uploaded)')).join('')
                : `<p class="hint">No folder on ABX FS holds exactly these files${root ? ` (planned root <span class="mono">${esc(short(root))}</span>)` : ''}; the files are checked one by one below.</p>`;
        } catch { rootLine = ''; }
    }
    const found = rows.filter((r) => r.hits.length || (live.get(r) && live.get(r).found.length)).length;
    const SHOW = 200;
    const lines = rows.slice(0, SHOW).map((r) => {
        if (r.hits.length) {
            const h = r.hits[0], p = h.paths[0];
            return `<li><span class="fname">${esc(r.it.path)}</span> is on ABX FS${h.label ? ` as <span class="tag">${esc(h.label)}</span>` : ''} on ${esc(chainNames(h.chains))}${h.codec ? `, stored ${esc(h.codec)}` : ''}${r.asMime ? `, stored as ${esc(r.asMime.stored)} (its name here says ${esc(r.asMime.given)})` : ''}. ${openLinks(p ? p.chains[0] : h.chains[0], p ? p.root : h.cid, p ? p.path : '')}</li>`;
        }
        const l = live.get(r);
        if (l && l.found.length) return `<li><span class="fname">${esc(r.it.path)}</span> was stored on ${esc(chainNames(l.found))} after the index was last read. ${openLinks(l.found[0], r.cid, '')}</li>`;
        const note = !r.cid ? ' (only checked against files stored with a codec: the planner could not run in this browser)'
            : !l ? ' as of the index (not checked live: too many files in this drop)'
            : l.failed ? ' as of the index (some chains did not answer the live check)'
            : ' (a compressed copy stored within the last hour would show only after the next index read)';
        return `<li><span class="fname">${esc(r.it.path)}</span> is not on ABX FS on these chains${esc(note)}.</li>`;
    }).join('') + (rows.length > SHOW ? `<li class="hint">and ${rows.length - SHOW} more, not listed</li>` : '');
    // When the whole folder matched, the file-by-file list is the same answer again: fold it away.
    const list = rootLine.startsWith('<p>The whole folder') && found === rows.length
        ? `<details><summary>Every file, one by one</summary><ul class="tree">${lines}</ul></details>` : `<ul class="tree">${lines}</ul>`;
    out.innerHTML = `<p>${esc(label)}: ${found} of ${rows.length} found.</p>${rootLine}${list}`
        + (canPlan ? '' : '<p class="hint">This browser blocked the ABX FS planner, so only files stored with a codec (gzip and the like) can be matched.</p>');
}

async function fromFiles(list, label, isFolder = false) {
    try {
        const total = list.reduce((n, f) => n + ((f.file || f).size || 0), 0);
        if (total > MAX_DROP_BYTES) { $('#f-drop-out').textContent = `That is ${size(total)}; this check reads at most ${size(MAX_DROP_BYTES)}.`; return; }
        if (list.length > MAX_DROP_FILES) { $('#f-drop-out').textContent = `That is ${list.length} files; this check reads at most ${MAX_DROP_FILES}.`; return; }
        const items = [];
        for (const f of list) items.push({ path: f.path || f.webkitRelativePath || f.name, bytes: new Uint8Array(await (f.file || f).arrayBuffer()) });
        if (items.length) await check(items, label, isFolder);
    } catch (e) { $('#f-drop-out').textContent = `Could not read that: ${e.message}`; }
}

function wire() {
    let t = 0;
    $('#fq').value = ui.q;
    $('#fq').addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { ui.q = e.target.value; ui.file = ui.folder = null; ui.libraries = false; shown = PAGE; render(); here(); }, 120); });
    // Links to one file or folder, and the way back, change the view in place instead of loading the page again.
    // Listened for on the whole page: a collection's detail view links its libraries to their files here.
    document.addEventListener('click', (e) => {
        const a = e.target.closest('a[href^="?file="], a[href^="?folder="], a[href^="?q="], a#f-all');
        // Only this section's links and a detail view's, and only a plain click on a link that opens in place.
        if (!a || !a.closest('#files, dialog') || a.target || e.defaultPrevented) return;
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return;
        e.preventDefault();
        const dlg = a.closest('dialog');
        if (dlg) dlg.close();
        ensure().then(render); // the index may still be loading, or need another try
        clearTimeout(t); // a search still waiting to run must not replace the view being opened
        const next = a.id === 'f-all' ? { ...F.parseLink(''), unnamed: false, libraries: false } : { ...F.parseLink(a.getAttribute('href').split('#')[0]), unnamed: false, libraries: false };
        const same = F.sameView(next, ui);
        Object.assign(ui, next);
        $('#fq').value = next.q;
        shown = PAGE; if (!same) here(true); render();
        $('#files').scrollIntoView();
    });
    // Collection names and links come from the page's collection list, which can arrive after the first draw.
    document.addEventListener('abx:collections', () => { if (model) render(); });
    window.addEventListener('popstate', () => {
        clearTimeout(t);
        Object.assign(ui, F.parseLink(location.search), { unnamed: F.wantsUnnamed(location.search), libraries: F.wantsLibraries(location.search) });
        if (ui.libraries && !ui.file && !ui.folder) ui.q = '';
        $('#fq').value = ui.q;
        shown = PAGE; render();
    });
    // The Libraries view is a view of its own: turning it on or off is a step in history.
    $('#f-libraries').addEventListener('click', () => {
        clearTimeout(t);
        ui.libraries = !(ui.libraries && !ui.file && !ui.folder);
        ui.file = ui.folder = null; ui.q = ''; $('#fq').value = '';
        shown = PAGE; render(); here(true);
    });
    $('#f-unnamed').addEventListener('click', (e) => {
        clearTimeout(t);
        ui.libraries = false;
        ui.unnamed = !ui.unnamed;
        // The switch belongs to the list views: from one file or folder it goes back to the list, as a step in history.
        const leaving = !!(ui.file || ui.folder);
        ui.file = ui.folder = null;
        shown = PAGE; render(); here(leaving);
    });
    $('#f-more').addEventListener('click', () => { shown += PAGE; render(); });
    $('#f-rows').addEventListener('click', (e) => {
        const b = e.target.closest('button.fold');
        if (!b) return;
        const c = b.dataset.cid;
        if (open.has(c)) open.delete(c); else open.add(c);
        render();
    });
    const zone = $('#f-drop');
    zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('over'));
    zone.addEventListener('drop', async (e) => {
        e.preventDefault();
        zone.classList.remove('over');
        const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
        try {
            const out = [];
            for (const en of entries) await readEntry(en, '', out);
            const strip = entries.length === 1 && entries[0].isDirectory ? entries[0].name.length + 1 : 0;
            await fromFiles(out.map((o) => ({ path: o.path.slice(strip), file: o.file })), entries.length === 1 ? entries[0].name : 'Dropped files', strip > 0);
        } catch (err) { $('#f-drop-out').textContent = `Could not read that: ${err.message}`; }
    });
    $('#f-file').addEventListener('change', (e) => fromFiles([...e.target.files], 'Chosen files'));
    $('#f-folder').addEventListener('change', (e) => {
        const files = [...e.target.files];
        const top = files[0] ? files[0].webkitRelativePath.split('/')[0] : 'Folder';
        fromFiles(files.map((f) => ({ path: f.webkitRelativePath.split('/').slice(1).join('/'), file: f })), top, true);
    });
    $('#f-url-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const u = $('#f-url').value.trim();
        if (!/^https:\/\//.test(u)) { $('#f-drop-out').textContent = 'Give an https address.'; return; }
        try {
            const r = await fetch(u, { signal: AbortSignal.timeout(20000) });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const len = Number(r.headers.get('content-length') || 0);
            if (len > MAX_DROP_BYTES) throw new Error(`it is ${size(len)}; this check reads at most ${size(MAX_DROP_BYTES)}`);
            const parts = [];
            let got = 0;
            for (const reader = r.body.getReader(); ;) {
                const { done, value } = await reader.read();
                if (done) break;
                got += value.length;
                if (got > MAX_DROP_BYTES) { reader.cancel(); throw new Error(`it is over ${size(MAX_DROP_BYTES)}, the most this check reads`); }
                parts.push(value);
            }
            const bytes = new Uint8Array(got);
            let o = 0;
            for (const v of parts) { bytes.set(v, o); o += v.length; }
            await check([{ path: new URL(u).pathname.split('/').pop() || 'file', bytes }], u);
        } catch (err) {
            $('#f-drop-out').textContent = `Could not fetch that address (${err.message}). Many sites do not let other pages read their files; download it and drop it here instead.`;
        }
    });
}

async function load() {
    $('#files-count').textContent = 'Loading…';
    $('#files-read').textContent = '';
    try {
        const r = await fetch('files.json', { cache: 'no-cache' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        index = await r.json();
        if (!index || index.version !== 1) throw new Error('unknown format');
        model = F.prepare(index, globalThis.abxLibraries);
        render();
        // An address that named more than the view uses (a switch beside a file, say) is rewritten to match the view.
        if (ui.q.trim() || ui.file || ui.folder || ui.unnamed || ui.libraries || /[?&](q|file|folder|unnamed|view)=/.test(location.search)) here();
        if (linked) $('#files').scrollIntoView();
    } catch (e) {
        $('#files-count').textContent = '';
        $('#f-rows').innerHTML = `<tr><td class="hint">The file index could not be loaded (${esc(e.message)}).</td></tr>`;
    }
}

// The index is loaded once, by whichever asks first: the section coming near the screen, a link, or a detail view.
// A load that failed is forgotten, so the next one to ask tries again.
let loading = null;
const ensure = () => loading || (loading = load().then(() => { if (!model) loading = null; }));
/* For the collection detail view (web/app.js): the libraries a collection names and their files here, or null
   when the index could not be loaded. */
window.abxFilesLibs = (key) => ensure().then(() => (model ? { ...F.libsOf(model, key), linkFor: F.linkFor } : null));
document.dispatchEvent(new Event('abx:files-ready')); // for a detail view opened before this module ran

wire();
const sec = $('#files');
if (linked) { ensure(); planner(); } else if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((es) => { if (es.some((x) => x.isIntersecting)) { io.disconnect(); ensure(); planner(); } }, { rootMargin: '800px 0px' });
    io.observe(sec);
} else ensure();
