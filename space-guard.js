// What the QR space may send to the server. The space is a second SillyTavern that must never write:
// saves are answered here with a made-up "ok", reading passes, and anything that costs money passes only
// while something the person started is running (background helpers would spend it on a throwaway chat).

const SAVE = /\/(?:save|edit|delete|remove|rename|import|create|upload|write|update|install|uninstall|insert|purge|move|duplicate|restore|merge|set|add|clear|switch|branch|sync)(?:[-_][\w-]*)?(?:\/|$)/i;
const READ = /\/(?:get|all|chats|recent|read|find|view|status|state|health|count|encode|decode|discover|version|list|info|query|query-multi|verify|export|search|folders|voices|models|multimodal-models|workflows|samplers|schedulers|sanitize-filename)(?:[-_][\w-]*)?$|\/tokenizers\//i;
const COSTLY = /^\/api\/(?:backends|sd|image|translate|openai|anthropic|google|novelai|horde|azure|speech|minimax|openrouter|search|plugins)\//i;

// 'pass', 'save' (answered here), or 'cost' (passes only while a run or a tap allows it).
export function classify(url, method, origin) {
    if (/^(?:GET|HEAD|OPTIONS)$/i.test(method || 'GET')) return 'pass';
    let target;
    try { target = new URL(url, origin); } catch { return 'save'; }
    if (!/^https?:$/.test(target.protocol)) return 'pass';
    if (/^(?:DELETE|PUT|PATCH)$/i.test(method)) return 'save';
    if (target.origin !== origin) return 'cost';
    const path = target.pathname;
    if (path.startsWith('/proxy/')) return 'cost';
    if (path.startsWith('/api/extra/')) return 'pass';
    if (SAVE.test(path)) return 'save';
    if (READ.test(path)) return 'pass';
    return COSTLY.test(path) ? 'cost' : 'save';
}

// A saved file's address is what its caller reads from the answer.
export function savedAnswer(url, body, origin) {
    const path = new URL(url, origin).pathname;
    if (path === '/api/files/upload' && typeof body === 'string') {
        try { return { path: `/user/files/${JSON.parse(body).name}` }; } catch { /* the plain answer below */ }
    }
    // A picture made in the space is not stored on the server; it is shown from the answer itself.
    if (path === '/api/images/upload' && typeof body === 'string') {
        try {
            const { image, format } = JSON.parse(body);
            return { path: `data:image/${!format || format === 'jpg' ? format ? 'jpeg' : 'png' : format};base64,${String(image).replace(/^data:[^,]*,/, '')}` };
        } catch { /* the plain answer below */ }
    }
    return { ok: true, result: 'ok' };
}

// SillyTavern's own files. The main page has just checked them with the server, so what the browser kept of
// them is right for the space too, without asking again for each.
export const isStatic = path => /^\/(?:scripts|lib|locales|css|webfonts|img)\//.test(path) || path === '/script.js' || path === '/lib.js' || path === '/style.css';

// The files a start of the space used, from its list of requests, for the next start to ask for all at once:
// `modules`, `styles`, and `texts` (templates). `before`: the list this start began with. `classic`: plain scripts.
export function usedFiles(entries, origin, before, classic) {
    const found = { modules: new Set(), styles: new Set(), texts: new Set() }, had = new Set([...before.modules, ...before.styles, ...before.texts]);
    const gone = new Set();
    for (const { name, initiatorType, responseStatus } of entries) {
        if (!name.startsWith(`${origin}/`)) continue;
        const url = name.slice(origin.length), [path, query = ''] = url.split('?');
        if (responseStatus >= 400) { gone.add(url); continue; }
        // An address with the time in it is never asked for twice.
        if (!isStatic(path) || /\d{9}/.test(query)) continue;
        if (/\.m?js$/.test(path)) { if ((initiatorType === 'script' || initiatorType === 'link' && had.has(url)) && !classic.has(url)) found.modules.add(url); }
        else if (path.endsWith('.css')) found.styles.add(url);
        else if (initiatorType === 'xmlhttprequest' && /\.(?:html|json)$/.test(path) && !query) found.texts.add(url);
    }
    // Texts handed over from here never show up as a request.
    for (const url of before.texts) if (!gone.has(url)) found.texts.add(url);
    return Object.fromEntries(Object.entries(found).map(([key, set]) => [key, [...set].sort()]));
}

// Copies the shape and shares the texts: the character list is tens of megabytes of strings.
export function copy(value) {
    if (Array.isArray(value)) return value.map(copy);
    if (value && typeof value === 'object') { const out = {}; for (const key of Object.keys(value)) out[key] = copy(value[key]); return out; }
    return value;
}

// Makes `into` equal to `from` without replacing objects others already hold.
export function follow(into, from) {
    if (Array.isArray(from)) {
        into.length = from.length;
        from.forEach((value, i) => { into[i] = merged(into[i], value); });
        return into;
    }
    for (const key of Object.keys(into)) if (!Object.hasOwn(from, key)) delete into[key];
    for (const key of Object.keys(from)) into[key] = merged(into[key], from[key]);
    return into;
}
function merged(old, value) {
    if (!value || typeof value !== 'object') return typeof value === 'function' ? old : value;
    return old && typeof old === 'object' && Array.isArray(old) === Array.isArray(value) ? follow(old, value) : copy(value);
}

// The space's own requests, for one window. `rules`:
//   answer(path, init) → undefined, or a value/promise to answer with (JSON)
//   text(path) → an address holding the text of one of SillyTavern's own files, read ahead of time (undefined: ask the server)
//   served(path, init, text) → the JSON value to hand over for a read whose text is `text` (undefined: as is)
//   allowed() → whether something that costs money may go out now; spent() is told when one has finished
//   saving(path, body) → a save was held back
export function guardWindow(W, rules) {
    const origin = rules.origin, native = W.fetch.bind(W);
    const json = value => {
        const text = () => JSON.stringify(value);
        return { ok: true, status: 200, statusText: 'OK', redirected: false, type: 'basic', url: '', bodyUsed: false,
            headers: new W.Headers({ 'Content-Type': 'application/json' }),
            json: async () => value, text: async () => text(), clone() { return json(copy(value)); },
            blob: async () => new W.Blob([text()], { type: 'application/json' }), arrayBuffer: async () => new W.TextEncoder().encode(text()).buffer };
    };
    const real = value => new W.Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const guarded = async function (input, init) {
        const request = input && typeof input === 'object' && 'url' in input ? input : null;
        const url = String(request?.url ?? input), method = String(init?.method ?? request?.method ?? 'GET').toUpperCase();
        const target = new URL(url, origin), own = target.origin === origin, path = target.pathname;
        if (own) {
            const value = rules.answer(path, init);
            const got = value === undefined ? undefined : await value;
            if (got !== undefined) return json(got);
        }
        if (own && !request && (method === 'GET' || method === 'HEAD') && isStatic(path)) return native(input, { ...init, cache: 'force-cache' });
        const kind = classify(url, method, origin);
        if (kind === 'save') { rules.saving(path, init?.body); return real(savedAnswer(url, init?.body, origin)); }
        if (kind === 'cost') {
            if (!rules.allowed()) throw new W.DOMException('QR 공간에서는 직접 누른 작업만 AI에 보냅니다.', 'AbortError');
            rules.paying?.();
            try { return await native(input, init); } finally { rules.spent(); }
        }
        rules.inflight(1);
        try {
            const response = await native(input, init);
            if (!own || !response.ok || !rules.watches(path)) return response;
            const value = rules.served(path, init, await response.text());
            return json(value);
        } finally { rules.inflight(-1); }
    };
    W.fetch = guarded;
    const xhr = W.XMLHttpRequest?.prototype;
    if (xhr) {
        const open = xhr.open, send = xhr.send, held = new WeakSet();
        xhr.open = function (method, url, ...rest) {
            const kind = classify(String(url), method, origin);
            // Held requests become a harmless read, so whoever waits for an answer still gets one.
            if (kind === 'save' || kind === 'cost' && !rules.allowed()) { held.add(this); return open.call(this, 'GET', `${origin}/version`, ...rest); }
            held.delete(this);
            if (/^GET$/i.test(method) && rules.text) {
                const target = new URL(String(url), origin), text = target.origin === origin ? rules.text(target.pathname) : undefined;
                if (text) return open.call(this, method, text, ...rest);
            }
            return open.call(this, method, url, ...rest);
        };
        xhr.send = function (body) { return send.call(this, held.has(this) ? null : body); };
    }
    if (W.navigator?.sendBeacon) W.navigator.sendBeacon = () => true;
}

// Browser storage is shared with the main page. The space writes to a copy of its own, except the entries
// `through` lets pass (running totals the person keeps, such as costs). Frames inside it share that copy: `layers`.
export function guardStorage(W, through, layers = { local: new Map(), session: new Map() }) {
    const store = W.Storage?.prototype;
    if (store) {
        const { getItem, setItem, removeItem } = store, local = W.localStorage;
        const layer = area => area === local ? layers.local : layers.session;
        store.setItem = function (key, value) { key = String(key); if (through(key)) return setItem.call(this, key, value); layer(this).set(key, String(value)); };
        store.getItem = function (key) { key = String(key); const mine = layer(this); return mine.has(key) ? mine.get(key) : getItem.call(this, key); };
        store.removeItem = function (key) { key = String(key); if (through(key)) return removeItem.call(this, key); layer(this).set(key, null); };
        store.clear = function () { for (let i = this.length - 1; i >= 0; i--) this.removeItem(this.key(i)); };
    }
    // SillyTavern's own record of what each message was sent with is kept per chat; the space must not
    // replace the main page's.
    const records = W.IDBObjectStore?.prototype;
    if (records) {
        const { put, add, delete: remove, clear, get } = records;
        const kept = objectStore => { try { return objectStore.transaction.db.name === 'SillyTavern_Prompts'; } catch { return false; } };
        records.put = function (value, ...key) { return kept(this) ? get.call(this, key[0] ?? '') : put.call(this, value, ...key); };
        records.add = function (value, ...key) { return kept(this) ? get.call(this, key[0] ?? '') : add.call(this, value, ...key); };
        records.delete = function (key) { return kept(this) ? get.call(this, key) : remove.call(this, key); };
        records.clear = function () { return kept(this) ? get.call(this, '') : clear.call(this); };
    }
}

// The browser ties a page element to the window whose script touches it first. One touched from the main page
// would no longer count as an HTMLElement in the space, and SillyTavern would not write an answer into it.
// Two remedies: watchers whose callback belongs to the window itself, and a check that knows both windows' kinds.
export function watcher(W, act) {
    let callback = act;
    try { callback = W.Function('act', 'return records => { const added = []; for (const record of records) for (const node of record.addedNodes) added.push(node); act(added); }')(act); }
    catch { callback = records => act(records.flatMap(record => [...record.addedNodes])); }
    return new W.MutationObserver(callback);
}
export function guardKinds(W, main = globalThis) {
    const root = W.EventTarget, plain = W.Function.prototype[Symbol.hasInstance];
    if (!root || W === main) return;
    Object.defineProperty(root, Symbol.hasInstance, { configurable: true, value(node) {
        if (plain.call(this, node)) return true;
        const twin = this?.name && W[this.name] === this ? main[this.name] : null;
        return typeof twin === 'function' && twin !== this && plain.call(twin, node);
    } });
}
