import { copy, follow, guardStorage, guardWindow } from './space-guard.js';
import { installQrSource } from './qr-source.js';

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
    'SillyTavern-CustomThemeStyleInputs', 'kkang_Recap', 'quiet-notes']);
// Running totals kept in browser storage that a run in the space should add to.
const SHARED_STORAGE = key => key.startsWith('gemini_cost_');

// Only the messages show: the bars, panels and input around them belong to the main page.
const STYLE = `
#top-bar, #top-settings-holder, #form_sheld, #left-nav-panel, #right-nav-panel, #expression-wrapper, #visual-novel-wrapper, #loader, #preloader,
body.sideleaf-fold #chat > .mes.sideleaf-old, body.sideleaf-fold #show_more_messages { display: none !important; }
#sheld { position: fixed !important; inset: 0 auto auto 0 !important; width: 100vw !important; max-width: none !important; height: 100vh !important; min-height: 0 !important; max-height: none !important; margin: 0 !important; padding: 0 !important; transform: none !important; }
#chat { flex: 1 1 auto !important; height: 100% !important; max-height: none !important; border-radius: 0 !important; margin: 0 !important; }
.sideleaf-space-star { opacity: .55; }
.sideleaf-space-star.sideleaf-kept { opacity: 1; color: var(--SmartThemeQuoteColor, currentColor); }
`;

export const targetKey = target => target ? JSON.stringify([target.avatar, target.chat]) : '';

export class QrSpace {
    // context(): the main page's SillyTavern context. changed(): something to show has changed.
    // star(target, message, kept, body): keep a result (gives its id) or drop the kept one (gives '').
    constructor({ context, changed, star }) {
        this.context = context; this.changed = changed; this.star = star;
        this.host = null; this.frame = null; this.target = null; this.state = 'off'; this.error = '';
        this.running = null; this.waiting = null; this.ended = 0; this.tap = { from: 0, until: 0 }; this.reads = 0;
        this.fold = true; this.old = new WeakSet(); this.tail = Promise.resolve(); this.opening = null;
        this.results = new Map(); this.synced = {}; this.settled = false; this.epoch = 0;
        try { this.results = new Map(JSON.parse(sessionStorage.getItem('sideleaf.space') || '[]')); } catch { /* start empty */ }
    }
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
        if (this.showing(target) && !this.opening) return Promise.resolve();
        this.wanted = target;
        const opening = this.queue(async () => {
            // Asked for another chat meanwhile: only the last one asked for is opened.
            if (targetKey(this.wanted) !== targetKey(target)) return;
            try {
                if (!this.alive || this.stale()) await this.boot();
                if (!this.showing(target)) await this.show(target);
            } catch (error) {
                console.error('[Sideleaf] QR space', error);
                if (!this.alive || this.state !== 'ready') { this.drop(); this.set('error', error.message || String(error)); }
                throw error;
            }
        }).finally(() => { if (this.opening === opening) this.opening = null; });
        opening.catch(() => {});
        return this.opening = opening;
    }

    // ---- Starting the second SillyTavern ----
    async boot() {
        this.drop(); this.set('opening');
        const epoch = this.epoch, page = await fetch(at(''), { cache: 'no-cache' }).then(response => {
            if (!response.ok) throw new Error('QR 공간을 열지 못했습니다.');
            return response.text();
        });
        const head = /<head[^>]*>/i;
        if (!head.test(page)) throw new Error('이 실리태번에서는 QR 공간을 열 수 없습니다.');
        [this.mainWorld, this.mainPersonas] = await Promise.all(['scripts/world-info.js', 'scripts/personas.js'].map(path => import(at(path))));
        const ctx = this.context(), headers = ctx.getRequestHeaders();
        const ask = (path, init) => fetch(path, init).then(response => { if (!response.ok) throw new Error(`${path} ${response.status}`); return response.json(); });
        // Asked for ahead, while the frame reads its scripts; the character list is the one this page already has.
        this.given = {
            '/version': ask('/version'),
            '/api/settings/get': ask('/api/settings/get', { method: 'POST', headers, body: '{}', cache: 'no-cache' }).then(all => this.trim(all)),
            '/api/characters/all': () => copy(this.context().characters),
        };
        for (const value of Object.values(this.given)) value.catch?.(() => {});
        this.note();
        if (!this.host?.isConnected) throw new Error('QR 공간이 닫혔습니다.');
        const frame = document.createElement('iframe');
        frame.className = 'cd-space-frame'; frame.title = 'QR';
        this.frame = frame; this.host.append(frame);
        window[PASS] = W => this.guard(W);
        const doc = frame.contentDocument;
        doc.open();
        doc.write(page.replace(head, tag => `${tag}<script>parent.${PASS}(window)</script><style id="sideleaf-space-style">${STYLE}</style>`));
        doc.close();
        await this.started(epoch);
        const W = this.window;
        [this.core, this.world, this.personas, this.qr, this.commands] = await Promise.all(
            ['script.js', 'scripts/world-info.js', 'scripts/personas.js', 'scripts/extensions/quick-reply/src/QuickReplySet.js', 'scripts/slash-commands.js']
                .map(path => W.eval(`import(${JSON.stringify(at(path))})`)));
        this.dress(); this.watch();
    }
    trim(all) {
        const own = JSON.parse(all.settings), ext = own.extension_settings ??= {};
        const named = name => name.startsWith('third-party/') ? name.slice(12) : name;
        const names = new Set([...SKIP].flatMap(name => [name, `third-party/${name}`]));
        ext.disabledExtensions = [...new Set([...(ext.disabledExtensions || []), ...[...names].filter(name => SKIP.has(named(name)))])];
        ext.notifyUpdates = false;
        if (own.power_user) own.power_user.auto_load_chat = false;
        return { ...all, settings: JSON.stringify(own) };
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
                if (context) context.eventSource.on(context.eventTypes.APP_READY, () => { ready = true; });
            }
            await wait(40);
        }
    }
    guard(W) {
        const rules = {
            origin: location.origin,
            answer: (path) => {
                const value = this.given?.[path];
                if (value === undefined) return undefined;
                return typeof value === 'function' ? value() : Promise.resolve(value).then(copy);
            },
            watches: path => path === '/api/chats/get' || path === '/api/characters/get',
            served: (path, init, text) => this.served(W, path, init, text),
            // A run, what follows it at once (an automatic translation), or a tap in the frame (translate, swipe).
            allowed: () => Boolean(this.running) || Date.now() < Math.max(this.ended + 1_500, this.tap.until),
            // A tap that sends several requests in turn (a long translation) keeps its leave while they follow each other.
            spent: () => { if (!this.running && Date.now() < this.tap.from + 300_000) this.tap.until = Math.max(this.tap.until, Date.now() + 6_000); },
            inflight: step => { this.reads += step; },
            saving: path => { if (path === '/api/chats/save') this.collect(); },
        };
        guardWindow(W, rules);
        guardStorage(W, SHARED_STORAGE);
        W.document.addEventListener('click', event => { if (event.isTrusted) this.tap = { from: Date.now(), until: Date.now() + 20_000 }; }, true);
        // A reload inside the frame would come back without the guard, so the frame goes instead.
        W.addEventListener('pagehide', () => { if (this.window === W) { this.drop(); this.set('error', 'QR 공간이 새로고침되었습니다.'); } });
        const inside = node => { if (node.nodeName === 'IFRAME') this.guardInner(node, rules); };
        new W.MutationObserver(records => { for (const record of records) for (const node of record.addedNodes) { inside(node); node.querySelectorAll?.('iframe').forEach(inside); } })
            .observe(W.document, { childList: true, subtree: true });
    }
    // Scripts in message frames have a fetch of their own.
    guardInner(frame, rules) {
        let last = null, tries = 0;
        const apply = () => {
            try {
                const W = frame.contentWindow;
                if (W && W !== last && W.document) { last = W; if (!W.__sideleafGuard) { W.__sideleafGuard = true; guardWindow(W, rules); } }
                else if (W && !W.__sideleafGuard) { W.__sideleafGuard = true; guardWindow(W, rules); }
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
        if (!this.target || asked.avatar_url !== this.target.avatar || String(asked.file_name) !== this.target.chat || !Array.isArray(value)) return value;
        this.raw = text;
        for (const message of value.slice(1)) this.old.add(message);
        if (value.length) value.push(...W.JSON.parse(JSON.stringify(this.mine)));
        return value;
    }
    async show(target) {
        if (this.state === 'ready') { await this.idle(); this.collect(); }
        this.set('opening');
        const parent = this.context(), fresh = parent.characters.find(character => character.avatar === target.avatar);
        if (!fresh) throw new Error('봇을 찾지 못했습니다.');
        this.target = { avatar: target.avatar, chat: target.chat, name: fresh.name };
        this.raw = null; this.settled = false; this.fold = true;
        this.sync();
        const list = this.inner.characters;
        let index = list.findIndex(character => character.avatar === target.avatar);
        if (index < 0) index = list.push(copy(fresh)) - 1; else Object.assign(list[index], copy(fresh));
        this.card = JSON.stringify(fresh);
        list[index].chat = target.chat;
        if (String(this.inner.characterId) === String(index)) await this.inner.reloadCurrentChat();
        else await this.inner.selectCharacterById(index, { switchMenu: false });
        if (this.inner.chatId !== target.chat || String(this.inner.characterId) !== String(index)) throw new Error('채팅을 열지 못했습니다.');
        await this.adopt();
        this.set('ready'); this.mark();
        this.settling = this.settle();
    }
    // Right after a chat was read: everything but the results made here belongs to the chat. A chat without a
    // file has only its greeting, and its results are put back behind it.
    async adopt() {
        const chat = this.inner.chat, ours = message => Boolean(message?.extra?.sideleafSpace);
        for (const message of chat) if (!ours(message)) this.old.add(message);
        if (!this.mine.length || chat.some(ours)) return;
        chat.push(...this.window.JSON.parse(JSON.stringify(this.mine)));
        await this.inner.printMessages();
    }
    async reload() {
        this.collect(); this.reloading = true; this.settled = false;
        try { await this.inner.reloadCurrentChat(); await this.adopt(); } finally { this.reloading = false; }
        this.mark(); this.settling = this.settle();
    }
    // Extensions add their part of the prompt a few seconds after a chat opens (long-term memory, shared
    // prompts). A run waits until that has come to rest.
    async settle() {
        const epoch = this.epoch, from = Date.now();
        let last = '', since = Date.now();
        while (this.epoch === epoch && Date.now() - from < SETTLE_LIMIT) {
            const inner = this.inner, now = `${inner.chatId}|${inner.chat.length}|${Object.entries(inner.extensionPrompts ?? {}).map(([key, prompt]) => `${key}:${String(prompt?.value ?? '').length}`).join()}`;
            if (now !== last || this.reads > 0) { last = now; since = Date.now(); }
            else if (Date.now() - since >= QUIET) break;
            await wait(120);
        }
        this.settled = true;
    }
    // Messages that are not from the chat file are the space's results.
    collect() {
        if (this.state !== 'ready' || this.reloading || !this.target || !this.window?.SillyTavern) return;
        let chat;
        try { if (this.inner.chatId !== this.target.chat) return; chat = this.inner.chat; } catch { return; }
        const found = chat.filter(message => message && !this.old.has(message));
        for (const message of found) { message.extra ??= {}; message.extra.sideleafSpace = true; }
        const key = targetKey(this.target);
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
        if (this.running) return;
        await this.queue(async () => {
            const chat = this.inner.chat;
            for (let i = chat.length - 1; i >= 0; i--) if (!this.old.has(chat[i])) chat.splice(i, 1);
            await this.reload(); this.changed();
        });
    }

    // ---- Following the main page ----
    // Only something the frame cannot take over while open asks for a new one.
    stale() { return this.synced.api !== this.context().mainApi; }
    note() {
        const ctx = this.context();
        this.synced = { api: ctx.mainApi, oai: JSON.stringify(ctx.chatCompletionSettings), power: JSON.stringify(ctx.powerUserSettings), ext: {}, world: null, avatar: this.mainPersonas?.user_avatar, books: new Set() };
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
        let again = false;
        const oai = JSON.stringify(ctx.chatCompletionSettings);
        if (oai !== was.oai) { follow(inner.chatCompletionSettings, JSON.parse(oai)); was.oai = oai; }
        const power = JSON.stringify(ctx.powerUserSettings);
        if (power !== was.power) {
            const next = { ...JSON.parse(power), auto_load_chat: false }, own = inner.powerUserSettings;
            // A bot with a persona of its own keeps that persona's description here.
            if (this.mainPersonas?.user_avatar !== this.personas.user_avatar) for (const key of Object.keys(own)) if (key.startsWith('persona_description')) next[key] = own[key];
            follow(own, next); was.power = power;
        }
        for (const [key, value] of Object.entries(ctx.extensionSettings)) {
            if (key === 'disabledExtensions' || key === 'quickReplyV2' || key === 'notifyUpdates') continue;
            const now = this.text(value);
            if (now === was.ext[key]) continue;
            was.ext[key] = now;
            if (now === undefined) continue;
            const next = JSON.parse(now), old = inner.extensionSettings[key];
            if (next && typeof next === 'object' && old && typeof old === 'object') follow(old, next); else inner.extensionSettings[key] = next;
            if (key !== 'variables') again = true;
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
        const response = await fetch('/api/chats/get', { method: 'POST', headers: ctx.getRequestHeaders(), cache: 'no-cache', body: JSON.stringify({ ch_name: name, file_name: chat, avatar_url: avatar }) });
        const text = response.ok ? await response.text() : null;
        if (text !== null && this.raw !== null && text !== this.raw) again = true;
        if (again) await this.reload();
    }

    // ---- Running ----
    async run(target, quick, once = false) {
        if (this.running || this.waiting) return;
        this.waiting = quick.label; this.changed();
        let missing = false;
        try {
            await this.open(target);
            await this.queue(async () => {
                if (!this.showing(target)) throw new Error('채팅이 바뀌었습니다. 다시 눌러주세요.');
                await this.refresh(); await this.settling;
                const set = this.qr.QuickReplySet.list.find(entry => entry.name === quick.set.name);
                let mine = set?.qrList.find(entry => entry.id === quick.qr.id) ?? set?.qrList.find(entry => entry.label === quick.qr.label);
                // Made after the frame opened: a new frame has it.
                if (!mine) { missing = true; this.drop(); this.set('off'); return; }
                // Edited on the main page since: the same text runs here.
                if (mine.message !== quick.qr.message) mine.message = quick.qr.message;
                set.disableSend = quick.set.disableSend;
                this.running = quick.label; this.waiting = null; this.source.start(quick.label); this.changed();
                try { await mine.execute(); await this.idle(); }
                finally { this.running = null; this.ended = Date.now(); this.source.end(); if (this.alive) { this.collect(); this.mark(); } this.changed(); }
            });
        } finally { this.waiting = null; this.changed(); }
        if (!missing) return;
        if (once) throw new Error('QR을 찾지 못했습니다.');
        return this.run(target, quick, true);
    }
    // Plain-text quick replies only press send; the answer is still being written when they return.
    async idle() {
        const busy = () => this.alive && (this.core.is_send_press || this.core.isGenerating?.());
        if (!busy() && !this.running) return;
        for (let quiet = 0; quiet < 4;) { quiet = busy() ? 0 : quiet + 1; await wait(100); }
    }
    stop() {
        if (!this.alive || !this.running) return;
        this.commands.stopScriptExecution?.();
        this.inner.stopGeneration?.();
    }

    // ---- What the frame shows ----
    dress() {
        const W = this.window, D = W.document;
        D.body.classList.add('sideleaf-space');
        this.source = installQrSource(() => this.inner, { doc: D, active: () => Boolean(this.running) });
        const observer = new W.MutationObserver(() => this.mark());
        observer.observe(D.getElementById('chat'), { childList: true });
        const act = event => {
            const star = event.target instanceof W.Element ? event.target.closest('.sideleaf-space-star') : null;
            if (!star || event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault(); event.stopPropagation(); this.keep(star);
        };
        D.addEventListener('click', act, true); D.addEventListener('keydown', act, true);
    }
    // The theme may have been changed on the main page while the frame was away.
    paint() {
        if (!this.alive || !this.window?.document?.body) return;
        const D = this.window.document, theme = document.getElementById('custom-style'), mine = D.getElementById('custom-style');
        if (theme && mine && mine.textContent !== theme.textContent) mine.textContent = theme.textContent;
        for (const name of document.documentElement.style) if (name.startsWith('--')) D.documentElement.style.setProperty(name, document.documentElement.style.getPropertyValue(name));
    }
    watch() {
        const { eventSource, eventTypes } = this.inner, later = () => { this.collect(); this.mark(); this.changed(); };
        for (const name of ['MESSAGE_DELETED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'CHARACTER_MESSAGE_RENDERED', 'USER_MESSAGE_RENDERED']) {
            if (eventTypes[name]) eventSource.on(eventTypes[name], () => setTimeout(later, 0));
        }
    }
    mark() {
        if (!this.alive) return;
        let chat;
        try { chat = this.inner.chat; } catch { return; }
        const D = this.window.document;
        D.body.classList.toggle('sideleaf-fold', this.fold);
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
        try {
            const plain = JSON.parse(JSON.stringify(message)), had = plain.extra?.sideleafKept ?? '';
            if (plain.extra) { delete plain.extra.sideleafKept; delete plain.extra.sideleafSpace; }
            const kept = await this.star(this.target, plain, had, node.querySelector('.mes_text'));
            message.extra ??= {};
            if (kept) message.extra.sideleafKept = kept; else delete message.extra.sideleafKept;
            this.collect(); this.mark();
        } finally { this.starring = false; }
    }
    // An item taken out of 별지 elsewhere: its message here can be kept again.
    released(ids) {
        const gone = new Set(ids);
        const clean = message => { if (gone.has(message?.extra?.sideleafKept)) delete message.extra.sideleafKept; };
        for (const list of this.results.values()) list.forEach(clean);
        this.store();
        if (this.alive && this.state === 'ready') { this.inner.chat.forEach(clean); this.mark(); }
    }
    setFold(fold) { this.fold = fold; this.mark(); this.changed(); if (!fold) this.window?.document.querySelector('#chat > .mes:not(.sideleaf-old)')?.scrollIntoView({ block: 'end' }); }
    count() { return this.showing(this.target) ? this.inner.chat.filter(message => !this.old.has(message)).length : 0; }
    drop() {
        try { this.collect(); } catch { /* its page is already gone */ }
        this.epoch++;
        const frame = this.frame; this.frame = null; this.state = 'off';
        this.running = null; this.reads = 0; this.reloading = false; this.settled = false; this.target = null; this.old = new WeakSet(); this.given = null;
        frame?.remove();
    }
}
