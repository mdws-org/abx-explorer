/* The Files section's logic: search, the folder catalogue, matching a dropped file, the three
   addresses for a result, and what the Art Blocks dependency registry says about a library.
   Pure functions over files.json (schema/files.schema.json) and libraries.json; web/app.js does
   the fetching and the drawing. Cases: tools/files-cases.json.

   A file's name exists only as an entry of a folder, so a file is named by its path inside a top
   folder (one that is no other folder's entry). A file that also matches a known library release
   carries that library as a label; a file with neither is "unnamed" and hidden unless asked for.
   The same CID on several chains is one file. */
(function (root) {
    'use strict';

    const CHAIN_ORDER = [1, 8453, 42161, 4663];
    const CHAIN_NAMES = { 1: 'Ethereum', 8453: 'Base', 42161: 'Arbitrum', 4663: 'Robinhood Chain' };
    const MAX_DEPTH = 32, MAX_PATHS = 20, MAX_VISITS = 20000;
    const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

    const byChain = (a, b) => {
        const i = CHAIN_ORDER.indexOf(a), j = CHAIN_ORDER.indexOf(b);
        return (i < 0 ? 99 : i) - (j < 0 ? 99 : j) || a - b;
    };
    const sortedChains = (set) => [...set].sort(byChain);

    /** Everything the section needs, built once from the two files. */
    function prepare(index, libraries) {
        const libs = (libraries && Array.isArray(libraries.libraries)) ? libraries.libraries : [];
        const libBy = new Map();
        for (const l of libs) {
            if (l.keccak) libBy.set(String(l.keccak).toLowerCase(), l);
            if (l.cid) libBy.set(String(l.cid).toLowerCase(), l);
        }

        // Files, one per CID.
        const files = new Map();
        for (const f of index.files || []) {
            let x = files.get(f.cid);
            if (!x) {
                x = { cid: f.cid, chains: new Set(), mime: f.mime, size: f.size, codec: f.codec, outputHash: f.outputHash, time: f.time, from: new Set(), paths: [], projects: new Set(), lib: null };
                files.set(f.cid, x);
            }
            x.chains.add(f.chain);
            if (f.from) x.from.add(f.from);
            if (f.time < x.time) x.time = f.time;
            x.lib = x.lib || (f.outputHash && libBy.get(f.outputHash)) || libBy.get(f.cid) || null;
        }
        // The registry's own pointer names the file it points at, for a copy whose bytes differ from the registry's
        // CDN copy (another build of the same version). A file the bytes already identify keeps that identity.
        for (const d of (index.registry && Array.isArray(index.registry.deps)) ? index.registry.deps : []) {
            const x = d && d.fileCid ? files.get(String(d.fileCid).toLowerCase()) : null;
            const at = d && typeof d.name === 'string' ? d.name.lastIndexOf('@') : -1;
            if (x && !x.lib && at > 0) x.lib = { name: d.name.slice(0, at), version: d.name.slice(at + 1), dep: d.name, byRegistry: true };
        }

        // Folders, one per CID; projects published from them.
        const dirs = new Map();
        for (const d of index.dirs || []) {
            let x = dirs.get(d.cid);
            if (!x) { x = { cid: d.cid, chains: new Set(), time: d.time, from: new Set(), entries: d.entries, project: null }; dirs.set(d.cid, x); }
            x.chains.add(d.chain);
            if (d.from) x.from.add(d.from);
            if (d.time < x.time) x.time = d.time;
            if (!x.entries && d.entries) x.entries = d.entries;
        }
        for (const p of index.projects || []) {
            const d = dirs.get(p.cid);
            if (d && (!d.project || p.version > d.project.version)) d.project = { name: p.name, org: p.orgName, version: p.version, chain: p.chain, collection: collectionKey(p) };
        }

        const child = new Set();
        for (const d of dirs.values()) for (const e of d.entries || []) if (e.dir) child.add(e.cid);
        const tops = [...dirs.values()].filter((d) => !child.has(d.cid)).sort((a, b) => b.time - a.time || (a.cid < b.cid ? -1 : 1));

        // Walk each top folder: give every file its paths, and count files per folder.
        for (const top of tops) {
            top.fileCount = 0;
            // The same subfolder may appear twice in one tree (two entries, one CID): both paths count. A visit budget
            // bounds a tree built to repeat one subfolder many times over.
            let budget = MAX_VISITS;
            const walk = (d, prefix, depth) => {
                if (!d || depth > MAX_DEPTH || budget-- <= 0) return;
                for (const e of d.entries || []) {
                    const path = prefix ? `${prefix}/${e.name}` : e.name;
                    if (e.dir) { walk(dirs.get(e.cid), path, depth + 1); continue; }
                    top.fileCount++;
                    const f = files.get(e.cid);
                    if (!f) continue;
                    if (f.paths.length < MAX_PATHS) f.paths.push({ root: top.cid, path, chains: top.chains });
                    if (top.project) f.projects.add(top.project);
                    for (const a of top.from) f.from.add(a);
                }
            };
            walk(top, '', 0);
        }

        for (const f of files.values()) f.hay = haystack(f);
        // Library name -> the collections that name it (index.uses), each once, Ethereum first then by address.
        const uses = new Map();
        const read = index.uses && Array.isArray(index.uses.collections) ? index.uses : null;
        for (const c of (read ? read.collections : []).slice().sort((a, b) => a.chain - b.chain || (a.address < b.address ? -1 : 1))) {
            for (const name of new Set((c.deps || []).map((d) => d.name).filter(Boolean))) {
                if (!uses.has(name)) uses.set(name, []);
                uses.get(name).push(`${c.chain}:${c.address}`);
            }
        }
        // Collection -> the library names it gives, in its own order, and whether its list was cut short.
        const usesOf = new Map();
        for (const c of (read ? read.collections : [])) {
            usesOf.set(`${c.chain}:${c.address}`, { names: [...new Set((c.deps || []).map((d) => d.name).filter(Boolean))], truncated: c.truncated === true });
        }
        return { files, dirs, tops, registry: index.registry || { checkedAt: null, deps: [] }, uses, usesOf, usesRead: !!read };
    }

    const label = (f) => (f.lib ? `${f.lib.name} ${f.lib.version}` : null);
    const named = (f) => f.paths.length > 0 || !!f.lib;

    function row(f, best = 0) {
        const first = f.paths[best] || f.paths[0];
        return {
            cid: f.cid, name: first ? first.path : (label(f) || f.cid), path: first ? first.path : '', root: first ? first.root : f.cid,
            label: label(f), lib: f.lib, chains: sortedChains(f.chains), mime: f.mime, size: f.size, codec: f.codec, time: f.time,
            from: [...f.from], paths: [first, ...f.paths.filter((p) => p !== first)].filter(Boolean).map((p) => ({ root: p.root, path: p.path, chains: sortedChains(p.chains) })),
            projects: [...f.projects], unnamed: !named(f),
        };
    }

    function haystack(f) {
        const parts = [f.cid, f.mime, label(f) || '', f.lib ? f.lib.dep || '' : ''];
        for (const p of f.paths) parts.push(p.path, p.root);
        for (const p of f.projects) parts.push(p.name || '', p.org || '');
        for (const a of f.from) parts.push(a);
        for (const c of f.chains) parts.push(CHAIN_NAMES[c] || '');
        return parts.join('\n').toLowerCase();
    }

    /** Files matching every word of `query`, best first. An empty query matches nothing. */
    function search(model, query, opts) {
        const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
        if (!words.length) return [];
        const q = words.join(' ');
        const showUnnamed = !!(opts && opts.showUnnamed);
        const out = [];
        for (const f of model.files.values()) {
            if (!showUnnamed && !named(f)) continue;
            const hay = f.hay || haystack(f);
            if (!words.every((w) => hay.includes(w))) continue;
            // A name someone gave (a path) ranks above a library label, which ranks above any other match.
            // A file named in several folders is scored and shown by its best-matching path.
            const nameScore = (name) => {
                const base = name.split('/').pop();
                if (base === q || name === q) return 8;
                if (base.startsWith(q)) return 7;
                if (words.every((w) => name.includes(w))) return 6;
                return 0;
            };
            let best = 0, score = 0;
            f.paths.forEach((p, i) => { const s = nameScore(p.path.toLowerCase()); if (s > score) { score = s; best = i; } });
            const lab = (label(f) || '').toLowerCase();
            if (f.cid.startsWith(q)) score = 9;
            else if (!score && lab && (lab === q || lab.startsWith(q))) score = 3;
            else if (!score && lab && words.every((w) => lab.includes(w))) score = 2;
            else if (!score) score = 1;
            out.push({ f, score, best });
        }
        out.sort((a, b) => b.score - a.score || b.f.time - a.f.time || (a.f.cid < b.f.cid ? -1 : 1));
        return out.map((x) => row(x.f, x.best));
    }

    /** A publish record's org is the collection's contract: the key the collection list uses for it, or null. */
    const collectionKey = (p) => (/^0x[0-9a-fA-F]{40}$/.test(p.org || '') ? `${p.chain}:${p.org.toLowerCase()}` : null);

    const folderRow = (d, fileCount) => ({
        cid: d.cid, chains: sortedChains(d.chains), time: d.time, from: [...d.from], fileCount,
        project: d.project ? d.project.name : null, org: d.project ? d.project.org : null, version: d.project ? d.project.version : null,
        collection: d.project ? d.project.collection : null,
        read: !!d.entries,
    });

    /** The catalogue: top folders, newest first. */
    function folders(model) {
        return model.tops.map((d) => folderRow(d, d.fileCount));
    }

    /** One folder by its CID, top or nested, as a catalogue row; null when the index does not have it. */
    function folder(model, cid) {
        const d = model.dirs.get(String(cid || '').toLowerCase());
        if (!d) return null;
        if (typeof d.fileCount === 'number') return folderRow(d, d.fileCount);
        let n = 0, budget = MAX_VISITS;
        const walk = (x, depth) => {
            if (!x || depth > MAX_DEPTH || budget-- <= 0) return;
            for (const e of x.entries || []) { if (e.dir) walk(model.dirs.get(e.cid), depth + 1); else n++; }
        };
        walk(d, 0);
        return folderRow(d, n);
    }

    /** A folder's own entries, folders first, for expanding a catalogue row. */
    function entries(model, cid) {
        const d = model.dirs.get(cid);
        if (!d || !d.entries) return null;
        return d.entries
            .map((e) => ({ name: e.name, cid: e.cid, dir: e.dir, file: e.dir ? null : (model.files.get(e.cid) ? row(model.files.get(e.cid)) : null) }))
            .sort((a, b) => (b.dir - a.dir) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }

    /** Files a dropped file is: by keccak256 of its bytes (a file stored with a codec logs that as outputHash),
        or by its as-stored CID (a file stored as is). Distinct CIDs, as result rows. */
    function drop(model, got) {
        const k = String(got.keccak || '').toLowerCase(), c = String(got.cid || '').toLowerCase();
        const out = [];
        for (const f of model.files.values()) if ((k && f.outputHash === k) || (c && f.cid === c)) out.push(row(f));
        return out;
    }

    function rootToBase32(rootHex) {
        let bits = BigInt(rootHex) << 4n;
        let out = '';
        for (let i = 0; i < 52; i++) { out = B32[Number(bits & 31n)] + out; bits >>= 5n; }
        return out;
    }

    // "." and ".." are encoded too: a folder entry named ".." must not walk a link out of its root.
    const segment = (s) => (s === '.' || s === '..' ? s.replace(/\./g, '%2E') : encodeURIComponent(s));
    const encodePath = (path) => (path ? '/' + path.split('/').map(segment).join('/') : '');

    /** The three addresses for a file at `path` inside `rootCid` (or the file itself, with no path). */
    function links(chain, rootCid, path) {
        return {
            abx: `https://fs.abx.io/g/cid/${chain}/${rootCid}${encodePath(path)}`,
            mirror: `https://fs.abx.thebenmeadows.com/?chain=${chain}&root=${rootCid}`,
            viewer: `https://r${chain}-${rootToBase32(rootCid)}.fromchain.dynv6.net${encodePath(path) || '/'}`,
        };
    }

    /** What the Art Blocks dependency registry says about a library file: state is points, listed,
        absent or unknown; null for a file that is no known library. */
    function registryFor(model, file) {
        const lib = file.dep ? { dep: file.dep } : (file.cid && model.files.get(file.cid) ? model.files.get(file.cid).lib : null);
        if (!lib || !lib.dep) return { state: null, text: '' };
        const reg = model.registry;
        if (!reg || !reg.checkedAt) return { state: 'unknown', text: `The Art Blocks dependency registry has not been read yet.` };
        const dep = (reg.deps || []).find((d) => d.name === lib.dep);
        if (!dep) return { state: 'absent', text: `The Art Blocks dependency registry does not list ${lib.dep}.` };
        if (dep.fileCid && file.cid && dep.fileCid === file.cid) return { state: 'points', text: `The Art Blocks dependency registry points ${lib.dep} at this file.` };
        if (dep.fileCid) return { state: 'listed', text: `The Art Blocks dependency registry lists ${lib.dep}, but points it at another ABX FS file.` };
        return { state: 'listed', text: `The Art Blocks dependency registry lists ${lib.dep}, but does not point it at any ABX FS file yet.` };
    }

    /** Which listed collections name the library this file is. `dep` is the registry name (null when the file
        is no library), `collections` their keys, `read` whether the index holds those reads at all, and
        `loads` whether the registry points that name at this very file: only then does a collection that
        names the library get this file. */
    function usedBy(model, file) {
        const f = file.cid ? model.files.get(file.cid) : null;
        const dep = f && f.lib && f.lib.dep ? f.lib.dep : null;
        if (!dep) return { dep: null, loads: false, collections: [], read: model.usesRead };
        const reg = ((model.registry && model.registry.deps) || []).find((d) => d.name === dep);
        return { dep, loads: !!(reg && reg.fileCid && reg.fileCid === file.cid), collections: [...(model.uses.get(dep) || [])], read: model.usesRead };
    }

    /** The registry libraries one collection names (key "<chain>:<address>"), each with the ABX FS files that
        hold its bytes: the one the registry points at first, then by CID. `read` is whether the index holds the
        dependency reads at all; `truncated` whether this collection's list was cut short when read. */
    function libsOf(model, key) {
        const k = typeof key === 'string' ? key.toLowerCase() : '';
        const u = model.usesOf.get(k);
        const out = { read: model.usesRead, truncated: !!(u && u.truncated), libs: [] };
        if (!u) return out;
        for (const name of u.names) out.libs.push({ name, cids: filesOf(model, name) });
        return out;
    }

    /** The ABX FS files holding a registry library's bytes: the one the registry points at first, then by CID. */
    function filesOf(model, name) {
        const reg = ((model.registry && model.registry.deps) || []).find((d) => d.name === name);
        return [...model.files.values()].filter((f) => f.lib && f.lib.dep === name).map((f) => f.cid)
            .sort((a, b) => (reg && reg.fileCid === b ? 1 : 0) - (reg && reg.fileCid === a ? 1 : 0) || (a < b ? -1 : 1));
    }

    /** Every library the registry lists, for the Libraries view: its files here, whether the registry points the
        name at one of them, and the collections naming it. Most collections first, then by name. `stored` counts
        the libraries with a file here. */
    function libraries(model) {
        const rows = ((model.registry && model.registry.deps) || []).map((d) => {
            const cids = filesOf(model, d.name);
            return { name: d.name, cids, points: !!(d.fileCid && cids.includes(d.fileCid)), collections: [...(model.uses.get(d.name) || [])] };
        }).sort((a, b) => b.collections.length - a.collections.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        return { rows, libraries: rows.length, stored: rows.filter((r) => r.cids.length).length };
    }

    const MIME_EXT = {
        'application/javascript': 'js', 'text/javascript': 'js', 'text/html': 'html', 'text/css': 'css', 'text/plain': 'txt',
        'text/markdown': 'md', 'application/json': 'json', 'application/xml': 'xml', 'text/xml': 'xml', 'image/svg+xml': 'svg',
        'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif',
        'font/woff2': 'woff2', 'font/woff': 'woff', 'font/ttf': 'ttf', 'font/otf': 'otf', 'application/pdf': 'pdf',
        'application/wasm': 'wasm', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'video/mp4': 'mp4', 'application/octet-stream': 'bin',
    };

    /** For each MIME type the index holds, file names that may plan as that type, best guess first: an
        as-stored CID covers the MIME type, which the planner takes from the name, so a dropped file is planned
        again under each. The caller keeps the first name the planner really maps to that type. */
    function mimeNames(model) {
        const out = new Map();
        const add = (mime, name) => { if (!out.has(mime)) out.set(mime, []); const l = out.get(mime); if (!l.includes(name) && l.length < 4) l.push(name); };
        for (const f of model.files.values()) {
            if (MIME_EXT[f.mime]) add(f.mime, `file.${MIME_EXT[f.mime]}`);
            for (const p of f.paths) { const b = p.path.split('/').pop(); if (/\.[A-Za-z0-9]+$/.test(b)) add(f.mime, b); }
        }
        return out;
    }

    /** Folders holding exactly the dropped files: the same paths, each pointing at a file the dropped bytes
        matched; any folder, not only a top one. `dropped` maps a path inside the dropped folder to the CIDs its bytes matched. A folder whose files
        are stored with a codec has another root than planning the plain files gives, so this is how it is found. */
    function folderByContents(model, dropped) {
        const want = new Map(dropped);
        const out = [];
        for (const top of model.dirs.values()) {
            if (!top.entries) continue;
            const have = new Map();
            let complete = true;
            // A folder with a subfolder not read yet is skipped: its known part could match by accident.
            const walk = (d, prefix, depth) => {
                if (!d || !d.entries || depth > MAX_DEPTH) { complete = false; return; }
                for (const e of d.entries) {
                    const path = prefix ? `${prefix}/${e.name}` : e.name;
                    if (e.dir) walk(model.dirs.get(e.cid), path, depth + 1); else have.set(path, e.cid);
                    if (!complete || have.size > want.size) return;
                }
            };
            walk(top, '', 0);
            if (!complete || have.size !== want.size) continue;
            if ([...have].every(([p, c]) => want.has(p) && want.get(p).includes(c))) out.push(top.cid);
        }
        return out;
    }

    /** Files no folder names and no library matches, newest first: what "Show unnamed files" lists with no query. */
    function unnamed(model) {
        return [...model.files.values()].filter((f) => !named(f)).sort((a, b) => b.time - a.time || (a.cid < b.cid ? -1 : 1)).map((f) => row(f));
    }

    /* Shareable links. A view is what the section shows: one file, one folder, or a search (in that order
       of precedence); the address carries it as ?file=, ?folder= or ?q=, so a link opens on the same thing. */
    const CID = /^0x[0-9a-f]{64}$/;
    const MAX_Q = 200;

    /** Search text at its length limit, counted in whole characters so a pair is never split. */
    const cut = (q) => (q.length > MAX_Q ? Array.from(q).slice(0, MAX_Q).join('') : q);

    /** The view an address asks for. Anything that is not a CID, or cannot be decoded, is ignored. */
    function parseLink(search) {
        const view = { q: '', file: null, folder: null };
        const got = {};
        for (const part of String(search || '').replace(/^\?/, '').split('&')) {
            const i = part.indexOf('=');
            if (i < 1) continue;
            const k = part.slice(0, i);
            if (k !== 'q' && k !== 'file' && k !== 'folder') continue;
            try { got[k] = decodeURIComponent(part.slice(i + 1).replace(/\+/g, ' ')); } catch (e) { /* not decodable: ignored */ }
        }
        const cid = (v) => { const c = String(v || '').toLowerCase(); return CID.test(c) ? c : null; };
        view.file = cid(got.file);
        if (!view.file) view.folder = cid(got.folder);
        if (!view.file && !view.folder && got.q && got.q.trim()) view.q = cut(got.q);
        return view;
    }

    /** The address for a view, relative to the page: its query and the section's anchor. */
    function linkFor(view) {
        const v = view || {};
        if (v.file && CID.test(v.file)) return `?file=${v.file}#files`;
        if (v.folder && CID.test(v.folder)) return `?folder=${v.folder}#files`;
        if (v.libraries) return '?view=libraries#files';
        const q = cut(String(v.q || '').trim());
        const parts = [q ? `q=${encodeURIComponent(q).replace(/%20/g, '+')}` : '', v.unnamed ? 'unnamed=1' : ''].filter(Boolean);
        return parts.length ? `?${parts.join('&')}#files` : '#files';
    }

    /** Whether an address asks for unnamed files to be shown (unnamed=1). */
    function wantsUnnamed(search) {
        return String(search || '').replace(/^\?/, '').split('&').includes('unnamed=1');
    }

    /** Whether an address asks for the Libraries view (view=libraries). */
    function wantsLibraries(search) {
        return String(search || '').replace(/^\?/, '').split('&').includes('view=libraries');
    }

    /** Whether two views show the same thing, so opening one from the other is no step in history. */
    function sameView(a, b) {
        const k = (v) => { const x = v || {}; return x.file ? `f${x.file}` : x.folder ? `d${x.folder}` : x.libraries ? 'libraries' : `q${String(x.q || '').trim()}|${x.unnamed ? 1 : 0}`; };
        return k(a) === k(b);
    }

    /** The tab title for a view; null for the catalogue, which keeps the page's own. `label` is the name of the
        file or folder shown, when it has one. */
    const MAX_TITLE = 64;
    function titleFor(view, label) {
        const v = view || {};
        const cid = v.file || v.folder;
        let what = cid ? (label || `${cid.slice(0, 6)}…${cid.slice(-4)}`) : v.libraries ? 'Libraries' : String(v.q || '').trim();
        if (!what) return null;
        if (Array.from(what).length > MAX_TITLE) what = `${Array.from(what).slice(0, MAX_TITLE - 1).join('')}…`;
        return `${what} - Files - ABX Explorer`;
    }

    /** When the last pass over every collection's dependency list finished, as the header's note. */
    function usesNote(uses) {
        const t = uses && typeof uses.checkedAt === 'string' ? Date.parse(uses.checkedAt) : NaN;
        if (!Number.isFinite(t)) return 'dependencies not read yet';
        const n = Array.isArray(uses.unread) ? uses.unread.length : 0;
        return `dependencies read ${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC${n ? `, ${n} collection${n === 1 ? '' : 's'} unread` : ''}`;
    }

    /** What the registry says about a library's file: 'none' when it sets no file, 'here' when it sets one of the
        files holding the library's bytes in this index, 'other' when it sets a file that is not one of them. */
    function pointerOf(model, name) {
        const reg = ((model.registry && model.registry.deps) || []).find((d) => d.name === name);
        if (!reg || !reg.fileCid) return 'none';
        return filesOf(model, name).includes(reg.fileCid) ? 'here' : 'other';
    }

    /** One file by its CID as a result row, named or not; null when the index does not have it. */
    function find(model, cid) {
        const f = model.files.get(String(cid || '').toLowerCase());
        return f ? row(f) : null;
    }

    root.abxFiles = { prepare, search, unnamed, parseLink, linkFor, wantsUnnamed, wantsLibraries, libraries, pointerOf, sameView, titleFor, usesNote, find, folder, folders, entries, drop, links, registryFor, usedBy, libsOf, mimeNames, folderByContents, CHAIN_NAMES };
})(typeof globalThis !== 'undefined' ? globalThis : this);
