import { copy, follow, guardKinds, guardStorage, guardWindow, usedFiles, watcher } from './space-guard.js';
import { installQrSource } from './qr-source.js';
import { gatherExtensions, gatherSettings, gatherVersion, openModules } from './space-settings.js';

// The QR space: a second SillyTavern in a frame, opened on any bot's chat. Quick replies, regex, lorebooks,
// Tavern Helper and message buttons run there exactly as on the main page, but nothing it saves reaches the
// server (see space-guard.js), so the chat file and the main page stay as they are.

const ROOT = new URL('../../../../', import.meta.url);
const at = path => new URL(path, ROOT).href;
const PASS = '__sideleafSpace';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const BOOT_LIMIT = 120_000, SETTLE_LIMIT = 15_000, QUIET = 1_800;

// Extensions the space starts without: management screens, page decoration and tools of the main page.
// None of them adds to a prompt or to a message. Whatever is not named here is loaded as usual.
const SKIP = new Set(['gallery', 'assets', 'token-counter', 'sillytavern-sideleaf', 'sillytavern-sideleaf-test',
    'text-to-image-converter', 'SillyTavern-CharacterTools', 'PerformanceOptimizer', 'CardUpdater', 'ST-DialogueGacha',
    'Extension-TopInfoBar', 'ST-Batch-Manager', 'ST-Character-Forge', 'ST-Crossover', 'cvm-extension', 'ST-Prompt-Restorer',
    'SillyTavern-CustomThemeStyleInputs', 'kkang_Recap', 'quiet-notes', 'ST-Ko-Localizer']);
// Only a runner for scripts of the person's own: without any switched on there is nothing to run.
const RUNNER = 'SillyTavernExtension-JsRunner';
const FILES = 'sideleaf.spaceFiles';
// Running totals kept in browser storage that a run in the space should add to.
const SHARED_STORAGE = key => key.startsWith('gemini_cost_');

// Classes on the page that say how a chat looks; a theme brings its own set of them.
const LOOKS = ['bubblechat', 'documentstyle', 'no-blur', 'noShadows', 'reduced-motion', 'big-avatars', 'square-avatars', 'rounded-avatars',
    'no-timer', 'no-timestamps', 'no-modelIcons', 'no-tokenCount', 'no-mesIDDisplay', 'expandMessageActions'];

// Quick replies that begin by asking the person something. That needs nothing of the chat, so the question shows
// at once, and what the answer is used for waits until the chat is ready.
const ASKS = /^(?:[\s|]|\/#[^|]*\||\/parser-flag\b[^|]*\||\/echo\b[^|{}]*\||\/\/[^|\n]*\n)*\/(?:input|prompt|buttons|popup)\b/;
const ASKING = ['input', 'buttons', 'popup'];
// null: it does not begin with a question. `reads`: the question itself shows something of the chat (a variable, the last message).
export function question(message) {
    const start = ASKS.exec(message ?? '');
    return start && { reads: /\{\{(?!(?:user|char)\}\})/i.test(message.slice(start[0].length).split('|')[0]) };
}
// Values that go with the window or with the bot in it: the frame has its own.
const OWN = /^--(?:doc-height|eb-auto-)/;

// Only the results show: the chat before them, and the bars, panels and input around them belong to the main page.
const STYLE = `
#top-bar, #top-settings-holder, #form_sheld, #left-nav-panel, #right-nav-panel, #expression-wrapper, #visual-novel-wrapper, #loader, #preloader,
body.sideleaf-fold #chat > .mes.sideleaf-old, body.sideleaf-fold #show_more_messages, html body #chat#chat .mes .avatar { display: none !important; }
#sheld { position: fixed !important; inset: 0 auto auto 0 !important; width: 100vw !important; max-width: none !important; height: 100vh !important; min-height: 0 !important; max-height: none !important; margin: 0 !important; padding: 0 !important; transform: none !important; }
#chat { flex: 1 1 auto !important; height: 100% !important; max-height: none !important; border-radius: 0 !important; margin: 0 !important; }
/* Room for what floats over the end of the results. Named twice: themes set their own padding as important. */
#chat#chat { padding-bottom: calc(66px + var(--sideleaf-dock, 0px)) !important; }
/* SillyTavern waits for its loading screen to fade, which it never does unseen. */
#load-spinner { transition: none !important; }
body:not(.sideleaf-space) dialog.popup[closing] { animation: none !important; }
.sideleaf-space-star { opacity: .55; }
.sideleaf-space-star.sideleaf-kept { opacity: 1; color: var(--SmartThemeQuoteColor, currentColor); }
`;

// Asked for ahead of time: SillyTavern's own files first, then those of the extensions, and all of them behind
// what the main page asks for meanwhile (a bot's chats): the browser sends only a few requests at a time.
const links = ({ modules, styles }) => {
    const safe = url => url.replace(/&/g, '&amp;').replace(/"/g, '&quot;'), late = url => /^\/scripts\/extensions\/third-party\//.test(url);
    return [...modules].sort((a, b) => late(a) - late(b)).map(url => `<link rel="modulepreload" href="${safe(url)}" fetchpriority="low">`).join('')
        + styles.map(url => `<link rel="preload" as="style" href="${safe(url)}" fetchpriority="low">`).join('');
};
// Answers right for the start only: later on these are asked for anew.
const ONCE = new Set(['/api/secrets/read', '/api/extensions/discover', '/api/backgrounds/all', '/api/backgrounds/folders', '/api/image-metadata/all']);

export const targetKey = target => target ? JSON.stringify([target.avatar, target.chat]) : '';

export class QrSpace {
    // context(): the main page's SillyTavern context. changed(): something to show has changed.
    // star(target, message, kept, body): keep a result (gives its id) or drop the kept one (gives '').
    // notes(avatar): the texts to add to what a quick reply sends, { end, start, four }.
    // keeps(target, there, regexed): the kept results the AI is to read, as one text; `there`: ids of those still in the space.
    // choice(target): what was picked for a chat, { profile, preset, toggles, persona }; what is missing is as on the main page. touched(): a tap in the frame.
    constructor({ context, changed, star, notes, keeps, choice, touched }) {
        this.context = context; this.changed = changed; this.star = star; this.notes = notes; this.keeps = keeps; this.choice = choice; this.touched = touched;
        this.applied = ''; this.keys = {}; this.fitting = false; this.room = 0;
        // asking: a popup is open in the frame.
        this.asking = false;
        this.host = null; this.frame = null; this.target = null; this.state = 'off'; this.error = '';
        this.running = null; this.waiting = null; this.writing = null; this.preparing = false; this.tap = { from: 0, until: 0 }; this.reads = 0;
        this.old = new WeakSet(); this.tail = Promise.resolve(); this.opening = null;
        this.results = new Map(); this.synced = {}; this.settled = false; this.epoch = 0; this.absent = '';
        this.up = false; this.heard = null; this.emitted = null; this.release = null; this.files = null; this.texts = new Map();
        try { this.results = new Map(JSON.parse(sessionStorage.getItem('sideleaf.space') || '[]')); } catch { /* start empty */ }
    }
    get quick() { return !this.context().extensionSettings.disabledExtensions?.includes('quick-reply'); }
    get alive() { return Boolean(this.frame); }
    get window() { return this.frame?.contentWindow; }
    get inner() { return this.window.SillyTavern.getContext(); }
    get mine() { return this.results.get(targetKey(this.target)) ?? []; }
    showing(target) { return this.state === 'ready' && targetKey(target) === targetKey(this.target); }

    // One thing at a time: opening a chat, then a run, in the order asked for.
    queue(task) {
        const next = this.tail.then(task, task);
        this.tail = next.catch(() => {});
        return next;
    }
    set(state, error = '') { this.state = state; this.error = error; this.changed(); }

    open(target) {
        if (this.opening && targetKey(this.wanted) === targetKey(target)) return this.opening;
        if (this.showing(target) && !this.opening && !this.stale(target)) return Promise.resolve();
        this.wanted = target;
        const opening = this.queue(async () => {
            // Asked for another chat meanwhile: only the last one asked for is opened.
            if (targetKey(this.wanted) !== targetKey(target)) return;
            try {
                if (!this.alive || this.stale(target)) await this.boot();
                if (!this.showing(target)) await this.show(target);
            } catch (error) {
                console.error('[Sideleaf] QR space', error);
                if (this.state !== 'error' && (!this.alive || this.state !== 'ready')) this.fail(error);
                throw error;
            }
        }).finally(() => { if (this.opening === opening) this.opening = null; });
        opening.catch(() => {});
        return this.opening = opening;
    }

    // Starts the second SillyTavern before a chat for it is picked.
    warm() {
        if (this.alive || this.opening || this.warming) return;
        this.warming = this.queue(async () => {
            if (this.alive) return;
            try { await this.boot(); this.release?.(); this.set('off'); } catch (error) { console.warn('[Sideleaf] QR space', error); this.drop(); }
        }).finally(() => { this.warming = null; });
    }
    fail(error) { this.drop(); this.set('error', error.message || String(error)); }
    // Waits for something in the frame, but no longer than the frame is there: what a removed page promised never comes.
    inside(promise) { return Promise.race([promise, this.gone]); }

    // ---- Starting the second SillyTavern ----
    async boot() {
        this.drop(); this.set('opening');
        this.gone = new Promise((_, reject) => { this.cut = reject; });
        this.gone.catch(() => {});
        const epoch = this.epoch, coming = fetch(at(''), { cache: 'force-cache' }).then(response => {
            if (!response.ok) throw new Error('QR 공간을 열지 못했습니다.');
            return response.text();
        });
        coming.catch(() => {});
        const ctx = this.context(), headers = ctx.getRequestHeaders();
        const ask = (path, init) => fetch(path, init).then(response => { if (!response.ok) throw new Error(`${path} ${response.status}`); return response.json(); });
        const read = (path, body) => ask(path, { method: 'POST', headers, body: JSON.stringify(body) }).catch(() => undefined);
        const M = await (this.modules ??= openModules(at, this.quick));
        if (this.epoch !== epoch) throw new Error('QR 공간이 닫혔습니다.');
        this.mainWorld = M.world; this.mainPersonas = M.personas;
        // Where SillyTavern itself reads only the presets and themes in use (it leaves this mark), so does the space;
        // the whole of them can be tens of megabytes, and the server answers nothing else while it gathers them.
        const light = '__startupQuickReplyPresets' in globalThis;
        const here = light ? gatherSettings(M, { themes: [...document.querySelectorAll('#themes option')].map(option => option.value).filter(Boolean), swipes: document.querySelector('#swipes-checkbox')?.checked ?? true }) : null;
        const settings = here ? this.trim(here.all, here.own)
            : ask('/api/settings/get', { method: 'POST', headers, body: JSON.stringify(light ? { lazyThemes: true, lazyPresets: true } : {}), cache: 'no-cache' }).then(all => this.trim(all, JSON.parse(all.settings)));
        const listed = gatherExtensions(M);
        // SillyTavern asks for these one after another while it starts. They are fetched together, ahead of time;
        // what this page already has (token, characters) or the space does not show (recent chats) is not asked for at all.
        const found = (listed ? Promise.resolve(listed) : ask('/api/extensions/discover')).then(list => this.wanting(list));
        this.given = {
            '/csrf-token': { token: headers['X-CSRF-Token'] },
            '/version': gatherVersion(M) ?? ask('/version'),
            '/api/secrets/read': Object.keys(M.secrets.secret_state ?? {}).length ? copy(M.secrets.secret_state) : ask('/api/secrets/read', { method: 'POST', headers, body: '{}' }),
            '/api/extensions/discover': found.then(list => list.map(({ name, type }) => ({ name, type }))),
            '/api/characters/all': () => copy(this.context().characters).map(character => character.avatar === this.target?.avatar ? { ...character, chat: this.target.chat } : character),
            '/api/chats/recent': [],
            '/api/settings/get': settings,
            '/api/groups/all': () => copy(this.context().groups ?? []),
            '/api/avatars/get': read('/api/avatars/get', {}),
            '/api/backgrounds/all': read('/api/backgrounds/all', {}),
            '/api/backgrounds/folders': read('/api/backgrounds/folders', {}),
            '/api/image-metadata/all': read('/api/image-metadata/all', { prefix: 'backgrounds/' }),
        };
        for (const value of Object.values(this.given)) value.catch?.(() => {});
        const files = this.files = this.known();
        for (const url of files.texts) fetch(url, { cache: 'force-cache' }).then(async response => { if (response.ok && this.epoch === epoch) this.texts.set(url, URL.createObjectURL(await response.blob())); }).catch(() => {});
        if (!headers['X-CSRF-Token']) delete this.given['/csrf-token'];
        found.then(list => { for (const { name, manifest } of list) this.given[`/scripts/extensions/${name}/manifest.json`] ??= manifest ?? ask(`/scripts/extensions/${name}/manifest.json`); }).catch(() => {});
        const page = await coming;
        const head = /<head[^>]*>/i;
        if (!head.test(page)) throw new Error('이 실리태번에서는 QR 공간을 열 수 없습니다.');
        this.note();
        if (!this.host?.isConnected) throw new Error('QR 공간이 닫혔습니다.');
        const frame = document.createElement('iframe');
        frame.className = 'cd-space-frame'; frame.title = 'QR';
        this.frame = frame; this.host.append(frame);
        window[PASS] = W => this.guard(W);
        const doc = frame.contentDocument;
        doc.open();
        doc.write(page.replace(head, tag => `${tag}<script>parent.${PASS}(window)</script><style id="sideleaf-space-style">${STYLE}</style>${links(files)}`));
        doc.close();
        await this.started(epoch);
        const W = this.window;
        [this.core, this.world, this.personas, this.qr, this.commands, this.openai, this.secrets] = await this.inside(Promise.all(
            ['script.js', 'scripts/world-info.js', 'scripts/personas.js', 'scripts/extensions/quick-reply/src/QuickReplySet.js', 'scripts/slash-commands.js', 'scripts/openai.js', 'scripts/secrets.js']
                .map(path => path.includes('/quick-reply/') && !this.quick ? null : W.eval(`import(${JSON.stringify(at(path))})`))));
        // The theme helpers that fill in a theme's own values are not loaded here.
        this.paint(); this.dress(); this.watch();
    }
    // The files SillyTavern and the extensions will ask for one by one, known from the last start. The first time,
    // the main page tells the first file of each extension.
    known() {
        let files = null;
        try { files = JSON.parse(localStorage.getItem(FILES)); } catch { /* as the first time */ }
        if (!files?.modules?.length) {
            const path = value => new URL(value, location.origin).pathname;
            files = { modules: ['/script.js', '/lib.js', ...[...document.querySelectorAll('script[type="module"][src*="/scripts/extensions/"]')].map(node => path(node.src))],
                styles: [...document.querySelectorAll('link[rel="stylesheet"][href*="/scripts/extensions/"]')].map(node => path(node.href)), texts: [] };
        }
        const off = new Set(this.context().extensionSettings.disabledExtensions || []), idle = this.unneeded();
        const wanted = url => {
            const folder = /^\/scripts\/extensions\/((?:third-party\/)?[^/]+)\//.exec(url)?.[1], full = folder && decodeURIComponent(folder);
            return !full || !off.has(full) && !idle.has(full.replace(/^third-party\//, ''));
        };
        return Object.fromEntries(['modules', 'styles', 'texts'].map(key => [key, (files[key] ?? []).filter(wanted)]));
    }
    learn() {
        try {
            const W = this.window, plain = new Set([...W.document.scripts].filter(node => node.src && node.type !== 'module').map(node => node.src.replace(location.origin, '')));
            const next = JSON.stringify(usedFiles(W.performance.getEntriesByType('resource'), location.origin, this.files, plain));
            if (next !== localStorage.getItem(FILES)) localStorage.setItem(FILES, next);
        } catch { /* only makes the next start slower */ }
    }
    unneeded() {
        const scripts = this.context().extensionSettings[RUNNER]?.javascripts;
        return Array.isArray(scripts) && scripts.some(script => script?.enabled) ? SKIP : new Set([...SKIP, RUNNER]);
    }
    // The extensions the space loads: those switched on, without the ones it does not need.
    wanting(list) {
        const off = new Set(this.context().extensionSettings.disabledExtensions || []), idle = this.unneeded();
        return list.filter(({ name }) => !off.has(name) && !idle.has(name.replace(/^third-party\//, '')));
    }
    // `own`: the settings file. Its parts may be the main page's: they are replaced here, never changed.
    trim(all, own) {
        const ctx = this.context();
        // The main page's settings as they are now, which may not have been saved yet.
        own.main_api = ctx.mainApi;
        own.user_avatar = this.mainPersonas?.user_avatar ?? own.user_avatar;
        for (const [key, live] of [['oai_settings', ctx.chatCompletionSettings], ['textgenerationwebui_settings', ctx.textCompletionSettings], ['power_user', ctx.powerUserSettings], ['extension_settings', ctx.extensionSettings]]) if (live ?? own[key]) own[key] = { ...(live ?? own[key]) };
        const ext = own.extension_settings ??= {};
        const named = name => name.startsWith('third-party/') ? name.slice(12) : name;
        const idle = this.unneeded(), names = new Set([...idle].flatMap(name => [name, `third-party/${name}`]));
        ext.disabledExtensions = [...new Set([...(ext.disabledExtensions || []), ...[...names].filter(name => idle.has(named(name)))])];
        ext.notifyUpdates = false;
        if (own.power_user) own.power_user.auto_load_chat = false;
        // The lists of bots and personas are out of sight: one entry each instead of a page of pictures.
        own.accountStorage = { ...own.accountStorage, Characters_PerPage: '1', Personas_PerPage: '1' };
        own.firstRun = false;
        return { ...all, enable_extensions_auto_update: false, settings: JSON.stringify(own) };
    }
    async started(epoch) {
        const W = this.window, from = Date.now();
        let context = null, ready = false;
        while (!ready) {
            if (this.epoch !== epoch) throw new Error('QR 공간이 닫혔습니다.');
            if (Date.now() - from > BOOT_LIMIT) throw new Error('QR 공간을 여는 데 너무 오래 걸립니다.');
            // Until its modules have run, asking for the context throws.
            if (!context) {
                try { context = W.SillyTavern?.getContext?.(); } catch { context = null; }
                if (context) {
                    // Everything is in place by APP_INITIALIZED. What the extensions do on APP_READY goes on while
                    // the chat opens, as when SillyTavern opens the last chat by itself; a run waits for it.
                    const { eventSource: bus, eventTypes: types } = context, early = Boolean(types.APP_INITIALIZED);
                    const done = new Promise(resolve => {
                        const first = () => {
                            ready = true; resolve();
                            if (!early) { this.up = true; return undefined; }
                            // The welcome page would write its greeting into the chat being opened.
                            for (const type of [types.APP_READY, types.CHAT_CHANGED]) for (const listener of [...(bus.events?.[type] ?? [])]) if (listener.name === 'openWelcomeScreen') bus.removeListener(type, listener);
                            bus.on(types.APP_READY, () => this.catchUp(bus, types));
                            // SillyTavern goes on once the chat has begun to open.
                            return Promise.race([new Promise(go => { this.release = go; }), wait(5_000)]);
                        };
                        bus[bus.makeFirst ? 'makeFirst' : 'on'](early ? types.APP_INITIALIZED : types.APP_READY, first);
                    });
                    await this.inside(Promise.race([done, wait(BOOT_LIMIT)]));
                    continue;
                }
            }
            await wait(20);
        }
    }
    // Leave for paid requests: 20 seconds from a tap, longer while what it started goes on.
    leave(ms) { this.tap = { from: Date.now(), until: Date.now() + ms }; }
    // Taps in the page and in the frames its messages hold. Swiping with a finger makes no click.
    hear(doc) {
        let from = null;
        doc.addEventListener('click', event => { if (event.isTrusted) this.leave(20_000); }, true);
        doc.addEventListener('pointerdown', () => this.touched?.(), { capture: true, passive: true });
        doc.addEventListener('touchstart', event => { from = event.isTrusted && event.touches.length === 1 ? event.touches[0] : null; }, { capture: true, passive: true });
        doc.addEventListener('touchend', event => {
            const to = event.changedTouches[0];
            if (from && to && event.isTrusted && Math.abs(to.clientX - from.clientX) > 30 && Math.abs(to.clientX - from.clientX) > Math.abs(to.clientY - from.clientY)) this.leave(20_000);
            from = null;
        }, { capture: true, passive: true });
    }
    guard(W) {
        this.layers = { local: new Map(), session: new Map() };
        const rules = {
            origin: location.origin,
            answer: (path) => {
                const value = this.given?.[path];
                if (value === undefined) return undefined;
                if (ONCE.has(path)) delete this.given[path];
                return typeof value === 'function' ? value() : Promise.resolve(value).then(copy);
            },
            text: path => this.texts.get(path),
            watches: path => path === '/api/chats/get' || path === '/api/characters/get',
            served: (path, init, text) => this.served(W, path, init, text),
            // A run, what follows it at once (an automatic translation), or a tap in the frame (translate, swipe).
            allowed: () => Boolean(this.running) && !this.preparing || Date.now() < this.tap.until,
            // A tap that sends several requests in turn (a long translation) keeps its leave while they follow each other.
            spent: () => { if (!this.running && Date.now() < this.tap.from + 300_000) this.tap.until = Math.max(this.tap.until, Date.now() + 6_000); },
            // An answer that streams for longer than the leave lasts: what follows it still belongs to the tap.
            paying: () => {
                if (this.running || this.holding) return;
                const { from } = this.tap;
                this.holding = setInterval(() => {
                    if (this.busy && Date.now() < from + 300_000) this.tap.until = Math.max(this.tap.until, Date.now() + 6_000);
                    else { clearInterval(this.holding); this.holding = null; }
                }, 1_000);
            },
            inflight: step => { this.reads += step; },
            saving: (path, body) => {
                if (path === '/api/chats/save') this.collect();
                if (path === '/api/secrets/rotate') try { const { key, id } = JSON.parse(body); this.keys[key] = id; } catch { /* not ours */ }
            },
        };
        guardKinds(W); guardWindow(W, rules);
        guardStorage(W, SHARED_STORAGE, this.layers);
        // An extension that looks for SillyTavern in the page above would work on the main page's chat.
        Object.defineProperty(W, 'parent', { value: W, configurable: true, writable: true });
        W.performance.setResourceTimingBufferSize?.(3000);
        // SillyTavern starts only once every picture and sheet of its page is there. None of them is needed for that.
        const D = W.document, parsed = () => {
            if (D.readyState !== 'interactive') return;
            D.removeEventListener('readystatechange', parsed);
            Object.defineProperty(D, 'readyState', { configurable: true, get: () => 'complete' });
            W.addEventListener('load', () => { delete D.readyState; }, { once: true, capture: true });
        };
        D.addEventListener('readystatechange', parsed);
        // A reload inside the frame would come back without the guard, so the frame goes instead.
        W.addEventListener('pagehide', () => { if (this.window === W) { this.drop(); this.set('error', 'QR 공간이 새로고침되었습니다.'); } });
        this.watchPage(W, rules);
    }
    watchPage(W, rules) {
        const doc = W.document, inside = node => { if (node.nodeName === 'IFRAME') this.guardInner(node, rules); };
        this.hear(doc);
        doc.querySelectorAll('iframe').forEach(inside);
        watcher(W, nodes => { for (const node of nodes) { inside(node); node.querySelectorAll?.('iframe').forEach(inside); } })
            .observe(doc, { childList: true, subtree: true });
    }
    // Scripts in message frames have a fetch of their own.
    guardInner(frame, rules) {
        let page = null, tries = 0;
        const apply = () => {
            try {
                const W = frame.contentWindow;
                if (!W?.document) return;
                if (!W.__sideleafGuard) { W.__sideleafGuard = true; guardKinds(W); guardWindow(W, rules); guardStorage(W, SHARED_STORAGE, this.layers); }
                if (W.document !== page) { page = W.document; this.watchPage(W, rules); }
            } catch { /* another origin: it cannot reach this server's data */ }
        };
        apply(); frame.addEventListener('load', apply);
        const timer = setInterval(() => { apply(); if (++tries > 60 || !frame.isConnected) clearInterval(timer); }, 15);
    }

    // ---- The chat ----
    // Reads of the opened chat end with the results made here, so a chat redrawn or reloaded by an
    // extension still has them, and the next quick reply reads them like any other message.
    served(W, path, init, text) {
        const value = W.JSON.parse(text);
        let asked = {};
        try { asked = JSON.parse(init?.body ?? '{}'); } catch { /* not ours */ }
        if (path === '/api/characters/get') {
            if (this.target && value?.avatar === this.target.avatar) value.chat = this.target.chat;
            return value;
        }
        if (!this.target || asked.avatar_url !== this.target.avatar || String(asked.file_name) !== this.target.chat) return value;
        this.raw = text;
        if (!Array.isArray(value)) return value;
        for (const message of value.slice(1)) this.old.add(message);
        if (value.length) value.push(...W.JSON.parse(JSON.stringify(this.mine)));
        return value;
    }
    async show(target) {
        if (this.state === 'ready') { await this.idle(); this.collect(); }
        this.set('opening');
        // The chat before this one may still be going round the extensions.
        await this.inside(this.emitted);
        const parent = this.context(), fresh = parent.characters.find(character => character.avatar === target.avatar);
        if (!fresh) throw new Error('봇을 찾지 못했습니다.');
        this.target = { avatar: target.avatar, chat: target.chat, name: fresh.name };
        this.raw = null; this.settled = false;
        this.sync();
        const list = this.inner.characters;
        let index = list.findIndex(character => character.avatar === target.avatar);
        if (index < 0) index = list.push(copy(fresh)) - 1; else Object.assign(list[index], copy(fresh));
        this.card = JSON.stringify(fresh);
        list[index].chat = target.chat;
        const print = this.printed();
        const opened = Promise.resolve(String(this.inner.characterId) === String(index) ? this.inner.reloadCurrentChat() : this.inner.selectCharacterById(index, { switchMenu: false }));
        this.emitted = opened.catch(() => {}); this.release?.();
        // The messages are on the page before the extensions are told of the chat; a run waits for those (settle).
        try { await this.inside(Promise.race([print.done, opened])); } finally { print.stop(); }
        // A failed read leaves only the greeting: a run there would be sent without the chat.
        if (this.raw === null) throw new Error('채팅을 읽지 못했습니다.');
        if (!this.there()) throw new Error('채팅을 열지 못했습니다.');
        // Results put back behind a greeting are drawn anew, which must not cross what the extensions draw.
        if (this.mine.length && !this.inner.chat.some(message => message?.extra?.sideleafSpace)) await this.inside(opened);
        await this.adopt();
        this.set('ready'); this.mark();
        this.settling = this.emitted.then(() => this.wear()).then(() => this.adapt()).catch(error => console.warn('[Sideleaf] QR space', error)).then(() => this.settle());
    }
    // SillyTavern is up. Listeners made only now missed a chat that is already open.
    catchUp(bus, types) {
        this.up = true;
        if (!this.heard) return;
        for (const listener of [...(bus.events?.[types.CHAT_CHANGED] ?? [])]) {
            if (!this.heard.has(listener)) (async () => listener(this.inner.chatId))().catch(error => console.warn('[Sideleaf] QR space', error));
        }
    }
    // Comes true once the chat asked for is on the page.
    printed() {
        const { eventSource: bus, eventTypes: { CHAT_CHANGED: type } } = this.inner;
        let tell;
        const done = new Promise(resolve => { tell = resolve; });
        const heard = () => { if (this.raw === null || !this.there()) return; this.heard = new Set(bus.events?.[type] ?? []); tell(); };
        bus[bus.makeFirst ? 'makeFirst' : 'on'](type, heard);
        return { done, stop: () => bus.removeListener(type, heard) };
    }
    // Whether the frame still has the chat it was opened for: something in it may have gone elsewhere.
    there() {
        const inner = this.inner;
        return Boolean(this.target) && inner.chatId === this.target.chat && inner.characters[inner.characterId]?.avatar === this.target.avatar;
    }
    // Right after a chat was read: everything but the results made here belongs to the chat. A chat without a
    // file has only its greeting, and its results are put back behind it.
    async adopt() {
        const chat = this.inner.chat, ours = message => Boolean(message?.extra?.sideleafSpace);
        for (const message of chat) if (!ours(message)) this.old.add(message);
        if (!this.mine.length || chat.some(ours)) return;
        chat.push(...this.window.JSON.parse(JSON.stringify(this.mine)));
        await this.inside(this.inner.printMessages());
    }
    async reload() {
        await this.inside(this.emitted);
        this.collect(); this.reloading = true; this.settled = false; this.raw = null;
        try {
            await this.inside(this.inner.reloadCurrentChat());
            if (this.raw === null) throw new Error('채팅을 읽지 못했습니다.');
            await this.adopt();
        } catch (error) { if (this.state !== 'error') this.fail(error); throw error; }
        this.reloading = false;
        this.mark(); this.settling = this.settle();
    }
    // Extensions add their part of the prompt a few seconds after a chat opens (long-term memory, shared
    // prompts). A run waits until that has come to rest.
    async settle() {
        const epoch = this.epoch, from = Date.now();
        let last = '', since = Date.now();
        while (this.epoch === epoch && Date.now() - from < SETTLE_LIMIT) {
            const inner = this.inner, ready = this.prepared(inner), now = `${inner.chatId}|${inner.chat.length}|${Object.entries(inner.extensionPrompts ?? {}).map(([key, prompt]) => `${key}:${String(prompt?.value ?? '').length}`).join()}`;
            if (now !== last || this.reads > 0 || !ready) { last = now; since = Date.now(); }
            else if (Date.now() - since >= QUIET) break;
            await wait(120);
        }
        if (this.epoch !== epoch) return;
        this.settled = true; this.learn();
        // The list of personas was right for the start.
        if (this.given) delete this.given['/api/avatars/get'];
    }
    // SillyTavern has told every extension that it is up, the ones it loads late are there, and it is connected.
    prepared(inner) {
        if (!this.up) return false;
        try { if (this.window.__breezeExtensionTimes?.().waiting > 0) return false; } catch { /* not this SillyTavern */ }
        return inner.onlineStatus !== 'no_connection' || this.context().onlineStatus === 'no_connection';
    }
    // Messages that are not from the chat file are the space's results.
    collect() {
        if (this.state !== 'ready' || this.reloading || !this.target || !this.window?.SillyTavern) return;
        let chat;
        try { if (!this.there()) return; chat = this.inner.chat; } catch { return; }
        const key = targetKey(this.target);
        // Between two reads the chat is empty, or only has a new greeting: nothing was deleted.
        if (this.results.has(key) && !chat.some(message => this.old.has(message))) return;
        const found = chat.filter(message => message && !this.old.has(message));
        for (const message of found) { message.extra ??= {}; message.extra.sideleafSpace = true; }
        this.results.delete(key);
        if (found.length) this.results.set(key, JSON.parse(JSON.stringify(found)));
        this.store();
    }
    store() {
        // Kept for a reloaded page. When the browser has no room, the oldest chats' results go first.
        const all = [...this.results];
        while (true) {
            try { sessionStorage.setItem('sideleaf.space', JSON.stringify(all)); return; } catch { if (!all.length) return; all.shift(); }
        }
    }
    async clear() {
        if (this.working) return;
        await this.queue(async () => {
            await this.idle();
            const chat = this.inner.chat;
            for (let i = chat.length - 1; i >= 0; i--) if (!this.old.has(chat[i])) chat.splice(i, 1);
            await this.reload(); this.changed();
        });
    }

    // ---- Following the main page ----
    // Only something the frame cannot take over while open asks for a new one.
    stale(target = this.target) {
        if (this.synced.api !== this.context().mainApi) return true;
        // Back from a profile of another kind of API, or one that could not connect.
        if (!this.alive || !this.applied || this.wantedProfile(target)) return false;
        try { return this.inner.mainApi !== this.context().mainApi || this.inner.onlineStatus === 'no_connection' && this.context().onlineStatus !== 'no_connection'; } catch { return false; }
    }
    // The profile picked for a chat, if the main page still has it.
    wantedProfile(target = this.target) {
        const id = this.choice(target).profile;
        return id && this.context().extensionSettings.connectionManager?.profiles?.find(profile => profile.id === id) || null;
    }
    // Puts the space on what was picked for its chat, over the main page's settings: the connection profile, then
    // the prompt, then its parts switched on or off. Returns whether anything changed.
    async adapt() {
        const profile = this.wantedProfile(), { preset = '', toggles = {} } = this.choice(this.target);
        const text = preset ? await this.presetText(preset) : '', base = profile || preset ? JSON.stringify([profile, preset, text]) : '';
        const sign = base || Object.keys(toggles).length ? JSON.stringify([base, toggles]) : '';
        if (sign === this.applied) return false;
        // Only the switches differ from what is in place.
        if (this.applied && this.applied !== '?' && base === this.base) { this.flip(toggles); this.applied = sign; return true; }
        const epoch = this.epoch, from = Date.now();
        while (!this.prepared(this.inner) && Date.now() - from < 10_000) { await wait(100); if (this.epoch !== epoch) return false; }
        if (this.applied) this.rebase();
        this.applied = '';
        if (!sign) return true;
        if (!base) { this.based(''); this.flip(toggles); this.applied = sign; return true; }
        this.fitting = true; this.changed();
        try {
            // Until all of it is in place, the next run starts over from the main page's settings.
            this.applied = '?';
            if (profile && !await this.connect(profile, epoch)) return false;
            if (preset) await this.inside(this.prompt(preset, text));
            this.based(base); this.flip(toggles);
            this.applied = sign;
        } finally { this.fitting = false; this.changed(); }
        return true;
    }
    async connect(profile, epoch) {
        const id = profile.id, W = this.window;
        const select = W.document.getElementById('connection_profiles'), manager = this.inner.extensionSettings.connectionManager;
        if (!select || !manager?.profiles) throw new Error('연결 프로필을 쓸 수 없습니다.');
        const at = manager.profiles.findIndex(one => one.id === id);
        if (at < 0) manager.profiles.push(copy(profile)); else manager.profiles[at] = copy(profile);
        if (![...select.options].some(option => option.value === id)) select.append(new W.Option(profile.name, id));
        this.models();
        const { eventSource: bus, eventTypes: types } = this.inner;
        const done = new Promise(resolve => bus.once(types.CONNECTION_PROFILE_LOADED, () => resolve(true)));
        select.value = id; select.dispatchEvent(new W.Event('change'));
        if (!await this.inside(Promise.race([done, wait(30_000)]))) throw new Error('연결 프로필을 바꾸지 못했습니다.');
        for (const since = Date.now(); this.inner.onlineStatus === 'no_connection' && Date.now() - since < 8_000;) { await wait(100); if (this.epoch !== epoch) return false; }
        // SillyTavern settles for a name that looks alike when it does not find the model.
        const model = profile.mode === 'cc' && this.inner.mainApi === 'openai' ? this.openai.getChatCompletionModel?.() : '';
        if (profile.model && model && model !== profile.model) throw new Error(`QR 공간에서 ${profile.model} 모델을 찾지 못했습니다.`);
        return true;
    }
    // The order and switches of the prompt's parts before any was switched here.
    based(base) { this.base = base; this.order = JSON.stringify(this.inner.chatCompletionSettings.prompt_order ?? []); }
    flip(toggles) {
        const order = this.window.JSON.parse(this.order), id = this.openai.promptManager?.configuration.promptOrder.dummyId ?? 100001;
        for (const part of order.find(one => String(one.character_id) === String(id))?.order ?? []) if (part.identifier in toggles) part.enabled = toggles[part.identifier];
        this.inner.chatCompletionSettings.prompt_order = order;
    }
    // A saved prompt as the main page has it now: it may have been changed there since the frame opened.
    async presetText(name) {
        const { openai } = await this.modules, at = openai.openai_setting_names?.[name];
        return at === undefined ? '' : JSON.stringify(openai.openai_settings[at]);
    }
    async prompt(name, text) {
        const inner = this.inner, W = this.window, manager = inner.getPresetManager?.();
        if (inner.mainApi === 'openai' && text) {
            const { openai_setting_names: names, openai_settings: list } = this.openai;
            if (names[name] === undefined) { names[name] = list.length; list.push(null); W.document.getElementById('settings_preset_openai').append(new W.Option(name, names[name])); }
            list[names[name]] = W.JSON.parse(text);
        }
        const value = manager?.findPreset(name);
        if (value === undefined) throw new Error(`「${name}」 프롬프트를 찾지 못했습니다.`);
        // The prompt alone: the connection and model saved in it stay out.
        const settings = inner.chatCompletionSettings, bound = settings.bind_preset_to_connection;
        const told = new Promise(resolve => inner.eventSource.once(inner.eventTypes.PRESET_CHANGED, () => resolve(true)));
        settings.bind_preset_to_connection = false;
        try {
            await manager.selectPreset(value);
            if (!await Promise.race([told, wait(10_000)])) throw new Error('프롬프트를 바꾸지 못했습니다.');
        } finally { settings.bind_preset_to_connection = bound; }
    }
    // Models an extension added to the main page's lists, which the space may start without.
    models() {
        const D = this.window.document;
        for (const from of document.querySelectorAll('select[id^="model_"]')) {
            const to = D.getElementById(from.id), had = new Set([...to?.options ?? []].map(option => option.value));
            if (to) for (const option of from.options) if (option.value && !had.has(option.value)) to.append(new this.window.Option(option.text, option.value));
        }
    }
    // The main page's settings again, without what a profile changed.
    rebase() {
        Object.assign(this.synced, { oai: '', text: '', power: '' });
        delete this.synced.ext.regex; delete this.synced.ext.connectionManager;
        this.keys = {}; this.sync();
    }
    // Something else was picked for the chat. During a run it waits for the next one.
    use() {
        if (!this.alive || this.state !== 'ready' || this.working) return Promise.resolve();
        if (this.stale()) return this.open(this.target);
        return this.queue(async () => {
            await this.inside(this.settling);
            if (this.state === 'ready' && await this.inside(this.adapt())) { this.settled = false; this.settling = this.settle(); }
        });
    }
    // The server keeps one key in use for each service, and the main page's stays. A key chosen here goes with the request instead.
    // Vertex AI signs in with the key in use whatever the request names, so there the main page's is used.
    sign(data) {
        const source = data?.chat_completion_source;
        if (!data || data.secret_id || source === 'vertexai' || source && source !== this.inner.chatCompletionSettings.chat_completion_source) return;
        const key = this.keys[this.secrets?.resolveSecretKey?.()];
        if (key) data.secret_id = key;
    }
    // The persona in use here, and what chose it.
    persona() {
        if (this.state !== 'ready') return null;
        try {
            const inner = this.inner, avatar = this.personas.user_avatar, power = inner.powerUserSettings;
            if (!avatar) return null;
            const how = inner.chatMetadata?.persona === avatar ? 'chat' : power.persona_descriptions?.[avatar]?.connections?.some(one => one.id === this.target.avatar) ? 'bot' : power.default_persona === avatar ? 'default' : '';
            return { avatar, name: power.personas?.[avatar] || inner.name1, how };
        } catch { return null; }
    }
    // Another persona for this chat, in the space only.
    pickPersona() {
        if (!this.alive || this.state !== 'ready' || this.working) return Promise.resolve();
        return this.queue(async () => {
            await this.inside(this.settling);
            if (this.state !== 'ready') return;
            const again = this.sync(), own = !this.choice(this.target).persona;
            if (again || own) { await this.reload(); await this.inside(this.settling); }
            // SillyTavern looks for the persona tied to a chat only when it goes from one chat to another.
            if (own && this.tied() && this.tied() !== this.personas.user_avatar) await this.inside(this.personas.setUserAvatar(this.tied(), { toastPersonaNameChange: false }));
            if (await this.inside(this.wear()) || own) { this.settled = false; this.settling = this.settle(); this.changed(); }
        });
    }
    // The persona SillyTavern would pick for the chat: its own, its bot's, the default one, or the main page's.
    tied() {
        const { chatMetadata: chat, powerUserSettings: power } = this.inner;
        const all = [chat?.persona, ...Object.entries(power.persona_descriptions ?? {}).filter(([, one]) => one?.connections?.some(link => link.id === this.target.avatar)).map(([avatar]) => avatar), power.default_persona, this.mainPersonas?.user_avatar];
        return all.find(avatar => avatar && power.personas?.[avatar]);
    }
    // SillyTavern goes back to the persona tied to a chat whenever it opens one.
    async wear() {
        const avatar = this.choice(this.target).persona;
        if (!avatar || avatar === this.personas.user_avatar || !this.inner.powerUserSettings.personas?.[avatar]) return false;
        await this.personas.setUserAvatar(avatar, { toastPersonaNameChange: false });
        return true;
    }
    // Room at the end of the results for what covers them.
    pad(height = this.room) {
        this.room = height;
        try { this.window?.document?.documentElement?.style.setProperty('--sideleaf-dock', `${height}px`); } catch { /* not there yet */ }
    }
    note() {
        const ctx = this.context();
        this.synced = { api: ctx.mainApi, oai: JSON.stringify(ctx.chatCompletionSettings), text: JSON.stringify(ctx.textCompletionSettings), power: JSON.stringify(ctx.powerUserSettings), ext: {}, world: null, avatar: this.mainPersonas?.user_avatar, books: new Set() };
        for (const [key, value] of Object.entries(ctx.extensionSettings)) this.synced.ext[key] = this.text(value);
        this.bookWatch ??= (() => {
            const heard = name => { if (typeof name === 'string') this.synced.books?.add(name); };
            if (ctx.eventTypes.WORLDINFO_UPDATED) ctx.eventSource.on(ctx.eventTypes.WORLDINFO_UPDATED, heard);
            return true;
        })();
    }
    text(value) { try { return JSON.stringify(value); } catch { return ''; } }
    // Prompt, model, persona, regex and lorebook changes made on the main page since the frame opened.
    // Returns whether the chat has to be opened again for them.
    sync() {
        const ctx = this.context(), inner = this.inner, was = this.synced;
        let again = false, base = false;
        const oai = JSON.stringify(ctx.chatCompletionSettings);
        if (oai !== was.oai) { follow(inner.chatCompletionSettings, JSON.parse(oai)); was.oai = oai; base = true; }
        const text = JSON.stringify(ctx.textCompletionSettings);
        if (text && text !== was.text) { follow(inner.textCompletionSettings, JSON.parse(text)); was.text = text; base = true; }
        const power = JSON.stringify(ctx.powerUserSettings);
        if (power !== was.power) {
            const next = { ...JSON.parse(power), auto_load_chat: false }, own = inner.powerUserSettings;
            // A bot with a persona of its own keeps that persona's description here.
            if (this.mainPersonas?.user_avatar !== this.personas.user_avatar) for (const key of Object.keys(own)) if (key.startsWith('persona_description')) next[key] = own[key];
            follow(own, next); was.power = power; base = true;
        }
        for (const [key, value] of Object.entries(ctx.extensionSettings)) {
            if (key === 'disabledExtensions' || key === 'quickReplyV2' || key === 'notifyUpdates') continue;
            const now = this.text(value);
            if (now === was.ext[key]) continue;
            was.ext[key] = now;
            if (now === undefined) continue;
            const next = JSON.parse(now), old = inner.extensionSettings[key];
            if (next && typeof next === 'object' && old && typeof old === 'object') follow(old, next); else inner.extensionSettings[key] = next;
            if (key !== 'variables' && key !== 'connectionManager') again = true;
            if (key === 'regex' || key === 'connectionManager') base = true;
        }
        const world = this.text(this.mainWorld?.getWorldInfoSettings());
        if (this.mainWorld && world !== was.world) {
            if (was.world !== null || world !== this.text(this.world.getWorldInfoSettings())) this.world.setWorldInfoSettings(JSON.parse(world), { world_names: [...this.mainWorld.world_names] });
            was.world = world;
        }
        for (const name of was.books) { this.world.worldInfoCache?.delete(name); again = true; }
        was.books.clear();
        const avatar = this.mainPersonas?.user_avatar;
        if (avatar && avatar !== this.personas.user_avatar && avatar !== was.avatar) { this.personas.setUserAvatar(avatar, { toastPersonaNameChange: false }); again = true; }
        was.avatar = avatar;
        // The profile goes over what has changed once more.
        if (base && this.applied) this.applied = '?';
        return again;
    }
    // The chat may have gone on (on the main page or another device) since it was opened here.
    async refresh() {
        const ctx = this.context(), { avatar, chat, name } = this.target;
        const fresh = ctx.characters.find(character => character.avatar === avatar);
        let again = this.sync();
        if (fresh && JSON.stringify(fresh) !== this.card) {
            const mine = this.inner.characters[this.inner.characterId];
            Object.assign(mine, copy(fresh), { chat }); this.card = JSON.stringify(fresh); again = true;
        }
        // Opened again anyway, the chat is read then.
        if (!again) {
            const response = await fetch('/api/chats/get', { method: 'POST', headers: ctx.getRequestHeaders(), cache: 'no-cache', body: JSON.stringify({ ch_name: name, file_name: chat, avatar_url: avatar }) });
            again = response.ok && await response.text() !== this.raw;
        }
        if (again) await this.reload();
    }

    // ---- Running ----
    // What goes on, by name: a quick reply, or an answer asked for by a swipe or a button in the frame.
    get working() { return this.running || this.waiting || this.writing; }
    get stoppable() { return Boolean(this.running || this.writing); }
    // SillyTavern in the frame is writing an answer.
    get busy() { return Boolean(this.alive && (this.core?.is_send_press || this.core?.isGenerating?.())); }
    // The chat as it is now, with what was picked for it in place. `fresh`: it has just been read.
    async prepare(fresh = false) {
        await this.inside(this.settling);
        if (!fresh) { await this.refresh(); await this.inside(this.settling); }
        const worn = await this.inside(this.wear());
        if (await this.inside(this.adapt()) || worn) await this.inside(this.settling = this.settle());
    }
    // The commands that ask something give their answer, and run what they were told to run with it, only once
    // `ready` has come true. Returns what undoes it.
    hold(ready) {
        const all = this.inner.SlashCommandParser?.commands ?? {}, held = ASKING.map(name => all[name]).filter(Boolean).map(command => [command, command.callback]);
        const later = closure => { const { execute } = closure; closure.execute = async function (...given) { await ready; return execute.apply(this, given); }; };
        for (const [command, own] of held) command.callback = async function (args, ...rest) {
            for (const name of ['onSuccess', 'onCancel']) if (typeof args?.[name]?.execute === 'function') later(args[name]);
            const answer = await own.call(this, args, ...rest); await ready; return answer;
        };
        return () => { for (const [command, own] of held) command.callback = own; };
    }
    async run(target, quick, once = false) {
        if (this.working) return;
        this.waiting = quick.label; this.changed();
        let missing = false;
        try {
            await this.open(target);
            await this.queue(async () => {
                await this.idle();
                if (!this.showing(target)) throw new Error('채팅이 바뀌었습니다. 다시 눌러주세요.');
                if (!this.there()) await this.show(target).catch(error => { if (this.state !== 'error') this.fail(error); throw error; });
                const find = () => {
                    const absent = this.follow(quick.set.constructor.list ?? [quick.set]), set = this.qr.QuickReplySet.list.find(entry => entry.name === quick.set.name);
                    return { absent, mine: set?.qrList.find(entry => entry.id === quick.qr.id) ?? set?.qrList.find(entry => entry.label === quick.qr.label) };
                };
                const asks = question(quick.qr.message);
                if (asks) for (const from = Date.now(); !this.up && Date.now() - from < SETTLE_LIMIT;) await this.inside(wait(50));
                // A chat still settling was read a moment ago.
                const fresh = Boolean(asks?.reads && this.settled);
                if (fresh) await this.refresh();
                let found = asks && this.up ? find() : null, ready = null, undo = null;
                if (!found?.mine || found.absent && found.absent !== this.absent) { await this.prepare(fresh); found = find(); }
                else {
                    this.preparing = true;
                    ready = this.prepare(fresh).then(() => { this.source.renew(); this.addNotes(); }).finally(() => { this.preparing = false; });
                    ready.catch(() => {}); undo = this.hold(ready);
                }
                const { absent, mine } = found;
                // Made after the frame opened: a new frame has it. Once per change, in case it does not.
                const more = absent && absent !== this.absent; this.absent = absent;
                if (!mine || more && !once) { missing = true; this.drop(); this.set('off'); return; }
                this.running = quick.label; this.waiting = null; this.tapped(); this.source.start(quick.label); this.addNotes(); this.changed();
                try { await this.inside(mine.execute()); await ready; await this.idle(); }
                // What follows at once, such as an automatic translation, still belongs to the run.
                finally { undo?.(); this.running = null; this.leave(6_000); if (this.alive) this.source.end(); if (this.alive) { this.collect(); this.mark(); } this.changed(); }
            });
        } finally { this.waiting = null; this.changed(); }
        if (!missing) return;
        if (once) throw new Error('QR을 찾지 못했습니다.');
        return this.run(target, quick, true);
    }
    // Extensions tell a quick reply the person tapped from one that runs by itself by the tap on its button.
    tapped() {
        const W = this.window, node = W.document.createElement('div');
        node.className = 'qr--button'; node.hidden = true; W.document.body.append(node);
        node.dispatchEvent(new W.MouseEvent('click', { bubbles: true, cancelable: true })); node.remove();
    }
    // The notes switched on for this bot, as extension prompts of the space. The system prompt they would go
    // behind may be switched off; they then go before the oldest messages instead.
    addNotes() {
        if (!this.alive || !this.target) return;
        const inner = this.inner, notes = this.notes(this.target.avatar);
        let main = true;
        try { if (inner.mainApi === 'openai') main = this.openai.promptManager.getPromptCollection('normal').has('main'); } catch { /* as usual */ }
        for (const [name, text, place, depth] of [['end', notes.end, 1, 0], ['four', notes.four, 1, 4], ['start', notes.start, main ? 0 : 1, main ? 0 : 9999]]) {
            const key = `sideleaf_note_${name}`;
            if (text || inner.extensionPrompts?.[key]) inner.setExtensionPrompt(key, text ? inner.substituteParams(text) : '', place, depth, false, 0);
        }
    }
    // Kept results go in right behind the chat: before what was just sent, and last when a quick reply only
    // asks for a text (that question comes behind all of this).
    async addKept(type, asks) {
        const { epoch, target } = this;
        if (!this.alive || !target) return;
        let text = '';
        if (this.choice(target).reads) {
            const there = new Set(this.inner.chat.map(message => message.extra?.sideleafKept).filter(Boolean));
            this.regex ??= await this.window.eval('path => import(path)')(at('scripts/extensions/regex/engine.js')).catch(() => ({}));
            const regexed = (raw, user) => { try { return this.regex.getRegexedString?.(raw, user ? 1 : 2, { isPrompt: true, depth: 1 }) ?? raw; } catch { return raw; } };
            text = await this.keeps(target, there, regexed);
        }
        if (this.epoch === epoch && this.alive) this.placeKept(text, type, asks);
    }
    placeKept(text, type, asks) {
        const key = 'sideleaf_kept', { inner } = this, chat = inner.chat, last = chat.at(['swipe', 'regenerate'].includes(type) && !chat.at(-1)?.is_user ? -2 : -1);
        if (text || inner.extensionPrompts?.[key]) inner.setExtensionPrompt(key, text, 1, !asks && last?.is_user ? 1 : 0, false, 0);
    }
    // Quick replies edited on the main page since the frame opened: the same texts run here, also in those a
    // quick reply calls. Returns which are missing here.
    follow(sets) {
        const absent = [];
        for (const from of sets) {
            const to = this.qr.QuickReplySet.list.find(entry => entry.name === from.name);
            if (!to) { absent.push(from.name); continue; }
            if (to.disableSend !== from.disableSend) to.disableSend = from.disableSend;
            for (const qr of from.qrList) {
                const mine = to.qrList.find(entry => entry.id === qr.id);
                if (!mine) { absent.push(`${from.name}/${qr.id}`); continue; }
                if (mine.message !== qr.message) mine.message = qr.message;
                if (mine.label !== qr.label) mine.label = qr.label;
            }
        }
        return absent.join();
    }
    // Plain-text quick replies only press send; the answer is still being written when they return.
    async idle() {
        if (!this.busy && !this.running) return;
        for (let quiet = 0; quiet < 4;) { quiet = this.busy ? 0 : quiet + 1; await wait(100); }
    }
    stop() {
        if (!this.alive || !this.stoppable) return;
        this.commands.stopScriptExecution?.();
        this.inner.stopGeneration?.();
    }

    // An answer being written without a quick reply, until nothing is being written any more.
    async wrote(type) {
        if (this.running || this.writing || Date.now() >= this.tap.until) return;
        const epoch = this.epoch, from = Date.now();
        this.writing = type === 'swipe' ? '스와이프' : '답변'; this.changed();
        // The first moments go by before SillyTavern calls itself busy.
        for (let quiet = 0; this.epoch === epoch && (quiet < 3 || Date.now() - from < 1_000);) { await wait(100); quiet = this.busy ? 0 : quiet + 1; }
        if (this.epoch === epoch) { this.writing = null; this.changed(); }
    }

    // ---- What the frame shows ----
    dress() {
        const W = this.window, D = W.document;
        D.body.classList.add('sideleaf-space'); this.pad(); this.models();
        this.source = installQrSource(() => this.inner, { doc: D, active: () => Boolean(this.running), holding: () => this.preparing });
        const observer = new W.MutationObserver(() => this.mark());
        observer.observe(D.getElementById('chat'), { childList: true });
        // A popup needs the place of what floats over the frame.
        new W.MutationObserver(() => {
            const asking = [...D.querySelectorAll('dialog[open]')].some(node => node.matches(':modal') && !node.hasAttribute('closing'));
            if (asking !== this.asking) { this.asking = asking; this.changed(); }
        }).observe(D.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'closing'] });
        const act = event => {
            const star = event.target instanceof W.Element ? event.target.closest('.sideleaf-space-star') : null;
            if (!star || event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault(); event.stopPropagation(); this.keep(star);
        };
        D.addEventListener('click', act, true); D.addEventListener('keydown', act, true);
    }
    // The look comes from the main page: at the start, and again when its theme may have changed.
    paint() {
        if (!this.alive || !this.window?.document?.body) return;
        const D = this.window.document, theme = document.getElementById('custom-style'), mine = D.getElementById('custom-style');
        if (theme && mine && mine.textContent !== theme.textContent) mine.textContent = theme.textContent;
        const from = document.documentElement.style, to = D.documentElement.style, names = [...from].filter(name => name.startsWith('--') && !OWN.test(name));
        // Values the last theme set and this one does not are taken back.
        for (const name of this.painted || []) if (!names.includes(name)) to.removeProperty(name);
        for (const name of names) to.setProperty(name, from.getPropertyValue(name));
        this.painted = names;
        for (const name of LOOKS) D.body.classList.toggle(name, document.body.classList.contains(name));
    }
    watch() {
        // Several of these come together; the messages are gone through once for all of them.
        let queued = false;
        const { eventSource, eventTypes } = this.inner, later = () => { queued = false; this.collect(); this.mark(); this.changed(); };
        // Also for a swipe, or whatever else in the frame asks the AI for an answer.
        let asks = false;
        eventSource.on(eventTypes.GENERATION_STARTED, async (type, how, dry) => {
            this.addNotes();
            if (dry) return;
            this.wrote(type); asks = type === 'quiet' || Boolean(how?.quiet_prompt);
            await this.addKept(type, asks);
        });
        // What is sent joins the chat only after the start was told.
        eventSource.on(eventTypes.MESSAGE_SENT, () => this.placeKept(this.inner.extensionPrompts?.sideleaf_kept?.value ?? '', '', asks));
        for (const name of ['CHAT_COMPLETION_SETTINGS_READY', 'TEXT_COMPLETION_SETTINGS_READY']) if (eventTypes[name]) eventSource.on(eventTypes[name], data => this.sign(data));
        if (eventTypes.PERSONA_CHANGED) eventSource.on(eventTypes.PERSONA_CHANGED, () => setTimeout(() => this.changed(), 0));
        // Read again by something in the frame: its messages are new objects.
        eventSource.on(eventTypes.CHAT_CHANGED, async () => { if (this.state === 'ready' && !this.reloading && this.there()) { await this.adopt(); later(); } });
        for (const name of ['MESSAGE_DELETED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'CHARACTER_MESSAGE_RENDERED', 'USER_MESSAGE_RENDERED']) {
            if (eventTypes[name]) eventSource.on(eventTypes[name], () => { if (!queued) { queued = true; setTimeout(later, 0); } });
        }
    }
    mark() {
        if (!this.alive) return;
        let chat;
        try { chat = this.inner.chat; } catch { return; }
        const D = this.window.document;
        D.body.classList.add('sideleaf-fold');
        for (const node of D.querySelectorAll('#chat > .mes[mesid]')) {
            const message = chat[Number(node.getAttribute('mesid'))], old = !message || this.old.has(message);
            node.classList.toggle('sideleaf-old', old);
            let star = node.querySelector('.sideleaf-space-star');
            if (old) { star?.remove(); continue; }
            if (!star) {
                star = D.createElement('div'); star.className = 'sideleaf-space-star mes_button fa-solid fa-star interactable'; star.tabIndex = 0; star.setAttribute('role', 'button');
                node.querySelector('.mes_buttons')?.prepend(star);
            }
            const kept = Boolean(message.extra?.sideleafKept);
            star.classList.toggle('sideleaf-kept', kept);
            star.title = kept ? '별지에서 빼기' : '별지에 보관'; star.setAttribute('aria-label', star.title); star.setAttribute('aria-pressed', String(kept));
        }
    }
    async keep(star) {
        const node = star.closest('.mes'), message = this.inner.chat[Number(node?.getAttribute('mesid'))];
        if (!message || this.starring) return;
        this.starring = true;
        // The chat may be read again meanwhile; the token finds the message in its new shape.
        const token = `${Date.now()}-${Math.random()}`;
        const settle = change => {
            for (const one of new Set([message, ...[...this.results.values()].flat(), ...(this.alive && this.state === 'ready' ? this.inner.chat : [])])) {
                if (one?.extra?.sideleafStar !== token) continue;
                delete one.extra.sideleafStar; change?.(one.extra);
            }
            this.store(); this.collect(); this.mark();
        };
        try {
            const plain = JSON.parse(JSON.stringify(message)), had = plain.extra?.sideleafKept ?? '';
            if (plain.extra) { delete plain.extra.sideleafKept; delete plain.extra.sideleafSpace; }
            (message.extra ??= {}).sideleafStar = token; this.collect();
            const kept = await this.star(this.target, plain, had, node.querySelector('.mes_text'));
            settle(extra => { if (kept) extra.sideleafKept = kept; else delete extra.sideleafKept; });
        } catch { settle(); /* the reason is on screen */ } finally { this.starring = false; }
    }
    // An item taken out of 별지 elsewhere: its message here can be kept again.
    released(ids) {
        const gone = new Set(ids);
        const clean = message => { if (gone.has(message?.extra?.sideleafKept)) delete message.extra.sideleafKept; };
        for (const list of this.results.values()) list.forEach(clean);
        this.store();
        if (this.alive && this.state === 'ready') { this.inner.chat.forEach(clean); this.mark(); }
    }
    // Out of sight the page loses its place. It comes back where it was, or at a result made meanwhile.
    park(away) {
        // The same height unseen: a page that changes size scrolls by itself.
        if (away && this.host.offsetHeight) this.host.style.setProperty('--sl-space-height', `${this.host.getBoundingClientRect().height}px`);
        if (this.state !== 'ready' || away === Boolean(this.place)) return;
        const chat = this.window.document.getElementById('chat'), key = targetKey(this.target);
        if (away) { this.place = { key, top: chat.scrollTop, length: this.inner.chat.length }; return; }
        const { key: was, top, length } = this.place; this.place = null;
        if (was !== key) return;
        const more = this.inner.chat.length > length;
        this.window.requestAnimationFrame(() => { if (more) chat.querySelector('.last_mes')?.scrollIntoView({ block: 'start' }); else chat.scrollTop = top; });
    }
    count() { return this.showing(this.target) ? this.inner.chat.filter(message => !this.old.has(message)).length : 0; }
    drop() {
        try { this.collect(); } catch { /* its page is already gone */ }
        this.epoch++;
        this.cut?.(new Error('QR 공간이 닫혔습니다.')); this.cut = null;
        const frame = this.frame; this.frame = null; this.state = 'off';
        this.running = null; this.writing = null; this.preparing = false; this.place = null; this.reads = 0; this.reloading = false; this.settled = false; this.target = null; this.old = new WeakSet(); this.given = null;
        this.release?.(); this.release = null;
        this.up = false; this.heard = null; this.emitted = null; this.regex = null; this.applied = ''; this.keys = {}; this.fitting = false; this.asking = false;
        for (const url of this.texts.values()) URL.revokeObjectURL(url);
        this.texts.clear();
        frame?.remove();
    }
}
