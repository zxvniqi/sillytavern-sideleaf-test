import { KEY, PAGE_SIZE, PICK_PAGE_SIZE, readDrawer, itemTitle, archivePlan, restorePlan, chatIdentity, preview, readingVersions, editPlan, deletePlan, deleteSwipePlan,orderedItems, reorderPlan, folderPlan, folderOf, exportArchiveData, importPlan, swipeCount, savedSwipe, sourceTitle, plainCopy } from './model.js';
import { icon } from './icons.js';
import { installQrSource } from './qr-source.js';
import { readableText, fullDetailsText } from './reading-text.js';
import { ArchiveFiles, portableChat } from './archive-files.js';
import { KeptResults } from './kept.js';
import { QrSpace, targetKey } from './space.js';
import { NOTE_PLACES, chatText, chatTime, keptPrompt, noteName, notePrompts, notesFor, parseNotes } from './notes.js';

const context = () => SillyTavern.getContext();
// Older SillyTavern builds may not export isGenerating; a failed static import would stop the whole
// extension from loading. The core module is still loading while extensions load, so it must not be
// awaited here (that deadlocks startup); until it resolves, the visible Stop button is the signal.
let coreIsGenerating = null;
import('../../../../script.js').then(core => { if (typeof core.isGenerating === 'function') coreIsGenerating = core.isGenerating; }, () => {});
const isGenerating = () => {
    if (coreIsGenerating) return coreIsGenerating();
    const stop = document.getElementById('mes_stop');
    return Boolean(stop && getComputedStyle(stop).display !== 'none');
};
// Everything 별지 needs from the host. If any is missing, it stays read-only and touches no data.
const REQUIRED = ['saveChat', 'getRequestHeaders', 'printMessages', 'eventSource', 'eventTypes'];
const missingFeatures = () => REQUIRED.filter(name => !context()?.[name]);
// What 별지 remembers for the person. Builds without account storage keep it in the browser.
const prefs = {
    get: key => { try { return (context().accountStorage ?? localStorage).getItem(key); } catch { return null; } },
    set: (key, value) => { try { (context().accountStorage ?? localStorage).setItem(key, value); } catch (error) { console.warn('[Sideleaf]', error); } },
    // A list or an object; `empty` when there is none, or something else.
    read(key, empty) { try { const value = JSON.parse(this.get(key)); return value && typeof value === 'object' && Array.isArray(value) === Array.isArray(empty) ? value : empty; } catch { return empty; } },
    write(key, value) { this.set(key, JSON.stringify(value)); },
};
const canAsk = ctx => typeof ctx.callGenericPopup === 'function' && ctx.POPUP_TYPE?.CONFIRM !== undefined;
// A yes or no question, in SillyTavern's own popup where there is one.
async function confirmed(text) { const ctx = context(); return canAsk(ctx) ? Boolean(await ctx.callGenericPopup(text, ctx.POPUP_TYPE.CONFIRM)) : globalThis.confirm(text); }
const extensionOff = name => Boolean(context().extensionSettings?.disabledExtensions?.includes(name));
let dialog;
let busy = false;
let view = 'archive';
let page = 0;
// Watchers of what is on screen (the list's end, the scroll reader's sheets): one of each at most.
let listWatch = null, readerWatch = null;
const stopWatching = () => { listWatch?.disconnect(); readerWatch?.disconnect(); listWatch = readerWatch = null; };
// "#12", or nothing for an item that came without a message number (e.g. from a hand-made file).
const numberLabel = item => { const n = item.index ?? item.originalIndex; return n === undefined || n === null ? '' : `#${n}`; };
let openedChat = null;
let selected = new Set();
let snapshot = [];
let search = '';
let searchTimer;
let pending = null;
let editing = null;
let reader = false;
let composing = false;
let expanded = new Set();
let editMode = false;
let sortMode = 'desc';
let folderView = 'all'; // folder chip: 'all', '' (no folder) or a folder id
let chatView = 'all'; // character view chip: 'all', 'this' or another chat's file name
let readerKey = null;
let readerItems = [];
let readerReturn = null;
let readerRevision = null;
let selectionUi = null;
const versionChoice = new Map();
// Which kept swipe of an item is being read; the one archived as showing until another is turned to.
const swipeChoice = new Map();
const swipeOf = item => { const at = swipeChoice.get(item.key); return Number.isInteger(at) && at >= 0 && at < swipeCount(item) ? at : savedSwipe(item); };
const id =() => context().uuidv4?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;

const files = new ArchiveFiles({headers:()=>context().getRequestHeaders(), uuid:id});
let loaded = null, loading = null, loadError = null, loadEpoch = 0;
const storageKey = ctx => JSON.stringify([chatIdentity(ctx), ctx.chatMetadata?.[KEY]]);
function clearArchiveCache() {
    loadEpoch++; loaded = null; loading = null; loadError = null; files.clear();
}
function currentDrawer(ctx = context()) {
    if (target) return { version: 1, revision: `other:${targetKey(target)}`, items: [] };
    if (ctx.chatMetadata?.[KEY]?.version !== 2) return readDrawer(ctx.chatMetadata);
    if (loaded?.key === storageKey(ctx)) return loaded.drawer;
    throw new Error('보관함을 불러오는 중입니다.');
}
async function ensureArchive(ctx = context()) {
    if (ctx.chatMetadata?.[KEY]?.version !== 2) return readDrawer(ctx.chatMetadata);
    const key = storageKey(ctx);
    if (loaded?.key === key) return loaded.drawer;
    if (loading?.key === key) return loading.promise;
    const epoch = ++loadEpoch;
    loadError = null;
    const promise = files.load(ctx.chatMetadata).then(drawer => {
        if (epoch !== loadEpoch || key !== storageKey(context())) throw new Error('채팅이 바뀌었습니다. 별지를 다시 열어주세요.');
        loaded = {key, drawer}; return drawer;
    }).catch(error => { if (epoch === loadEpoch) loadError = error; throw error; })
      .finally(() => { if (epoch === loadEpoch) loading = null; });
    loading = {key, promise}; return promise;
}
function downloadChat(data, name) {
    const url = URL.createObjectURL(new Blob([data.map(item=>JSON.stringify(item)).join('\n')], {type:'application/jsonl'}));
    // Detached links are ignored by some browsers; keep it inside the modal so the click is honoured.
    const link = document.createElement('a'); link.href = url; link.download = name; link.hidden = true;
    (dialog || document.body).append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
function backupName(ctx, suffix) {
    const base = String(ctx.chatId || 'chat').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim().slice(0, 80) || 'chat';
    return `${base} - ${suffix}.jsonl`;
}
function exportArchive() {
    try {
        const ctx = assertReady();
        downloadChat(portableChat(ctx, currentDrawer(ctx)), backupName(ctx, 'sideleaf'));
        note('통합 백업 파일을 내려받았습니다. 다운로드 폴더를 확인해주세요.');
    } catch(error) { note(error.message,true); }
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}
function button(text, action, className = '') {
    const node = el('button', `cd-button ${className}`.trim());
    node.type = 'button';
    if (text) node.append(el('span', '', text));
    node.addEventListener('click', action);
    return node;
}
// Icon-only buttons get an accessible name; labelled ones keep their visible text.
function iconButton(name, label, action, text = '') {
    const node = button(text, action, text ? 'cd-labelled' : 'cd-icon-button'); node.prepend(icon(name));
    node.title = label; if (!text) node.setAttribute('aria-label', label); return node;
}
// The native select lies invisibly over the whole pill, so a tap anywhere on it opens the list even when
// a narrow row squeezes the label; the chosen option is shown as plain text. `compact` shows the icon only.
function selectControl(iconName, label, options, value, onChange, className = '', compact = false) {
    const wrap = el('label', `cd-select ${compact ? 'cd-select-compact ' : ''}${className}`.trim()); wrap.title = label;
    const select = el('select'); select.setAttribute('aria-label', label);
    for (const [key, text] of options) { const option = el('option', '', text); option.value = key; select.append(option); }
    select.value = value;
    const shown = el('span', 'cd-select-text');
    const sync = () => { shown.textContent = select.selectedOptions[0]?.textContent ?? ''; };
    select.addEventListener('change', () => { sync(); onChange(select.value); });
    sync();
    wrap.append(icon(iconName));
    if (!compact) wrap.append(shown, icon('down'));
    wrap.append(select);
    return wrap;
}
function setSort(value) {
    sortMode = value; prefs.set('sideleaf.sort', value); page = 0; render();
}
function archiveItems() {
    return orderedItems(currentDrawer(), sortMode).map(item => ({...item,key:item.id,index:item.originalIndex}));
}
// The archive as the selected folder chip shows it.
function shownItems() {
    const drawer = currentDrawer(), all = archiveItems();
    if (folderView === 'all') return all;
    if (folderView && !drawer.folders?.some(folder => folder.id === folderView)) { folderView = 'all'; return all; }
    return all.filter(item => folderOf(drawer, item) === folderView);
}
// Character view: the archives of this character's other chats are shown next to this chat's, read-only.
// They are read only while 별지 is open and in this view; ordinary chatting never reads them.
let others = null; // { key, status: 'loading'|'ready'|'error', items, error }
const characterScope = (ctx = context()) => settings().scope === 'character' && ctx.groupId == null && Boolean(ctx.characters?.[ctx.characterId]?.avatar);
const otherChat = item => Boolean(item?.otherChat);
// Another bot (or another chat of this one) chosen at the top: { avatar, name, chat }. null: the open chat.
let target = null;
const currentBot = (ctx = context()) => { const own = ctx.groupId == null ? ctx.characters?.[ctx.characterId] : null; return own?.avatar && ctx.chatId ? { avatar: own.avatar, name: own.name, chat: String(ctx.chatId) } : null; };
const shownBot = (ctx = context()) => target ?? currentBot(ctx);
// Which list of other chats belongs on screen, and whether one does.
const othersKey = (ctx = context()) => target ? `bot:${target.avatar}` : chatIdentity(ctx);
const manyChats = (ctx = context()) => Boolean(target) || characterScope(ctx);

// Results kept from the QR space (one file per bot), read when a bot is shown.
const keptResults = new KeptResults({ headers: () => context().getRequestHeaders() });
const KEPT = 'qr\u0000';
let kept = null; // { avatar, status: 'loading'|'ready'|'error', items }
function loadKept(bot) {
    const mine = kept = { avatar: bot.avatar, status: 'loading', items: [] };
    keptResults.load(bot.avatar).then(items => { mine.status = 'ready'; mine.items = items; }, error => { mine.status = 'error'; console.warn('[Sideleaf]', error); })
        .then(() => { if (kept !== mine) return; rememberCount(); if (view === 'archive') render(); else if (view === 'qr') paintTabs(); });
}
function keptItems(ctx = context()) {
    const bot = shownBot(ctx);
    if (!bot || kept?.avatar !== bot.avatar) return [];
    return kept.items.filter(item => manyChats(ctx) || item.chat === bot.chat)
        .map(item => ({ ...item, key: KEPT + item.id, index: undefined, kept: true, ...(target || item.chat !== bot.chat ? { otherChat: item.chat } : {}) }));
}
// Star in the QR space: kept in the archive of the bot whose chat the space has open.
async function keepResult(bot, message, had, body) {
    try {
        let made = '';
        const items = await keptResults.change(bot.avatar, before => {
            if (had && before.some(item => item.id === had)) return before.filter(item => item.id !== had);
            const item = { id: made = id(), archivedAt: Date.now(), chat: bot.chat, message, title: message.extra?.sideleafSource ? sourceTitle(message.extra.sideleafSource) : '' };
            const text = body ? readableText(body) : '';
            if (text && !message.extra?.display_text && text !== String(message.mes).trim()) Object.assign(item, { screenText: text, screenTextComplete: true });
            return [...before, item];
        });
        if (kept?.avatar === bot.avatar) Object.assign(kept, { status: 'ready', items });
        countAtLeast(bot.avatar, items.length); rememberCount();
        if (view === 'qr') paintTabs();
        return made;
    } catch (error) { note(error.message, true); throw error; }
}
// What is kept elsewhere: QR results in the bot's own file, and the archives of chats that are not open.
const elsewhere = key => String(key).includes('\u0000');
const openElsewhere = (bot, chat) => { const own = currentBot(); return own?.avatar === bot?.avatar && own?.chat === chat; };
async function readChat(ctx, bot, name) {
    const response = await fetch('/api/chats/get', { method: 'POST', headers: ctx.getRequestHeaders(), cache: 'no-store', signal: AbortSignal.timeout(30000), body: JSON.stringify({ ch_name: bot.name, avatar_url: bot.avatar, file_name: name }) });
    const chat = response.ok ? await response.json() : null;
    if (!Array.isArray(chat) || !chat[0]?.chat_metadata?.[KEY]) throw new Error('채팅 파일을 읽지 못했습니다. 아무것도 바꾸지 않았습니다.');
    return chat;
}
// The archive of a chat that is not open. Only the link to it, in the first line of the chat file, changes;
// the messages are written back as they were read.
async function changeOther(bot, name, kind, edit) {
    const ctx = context();
    if (openElsewhere(bot, name)) throw new Error('지금 열려 있는 채팅입니다. 홈 버튼으로 돌아가 고쳐주세요.');
    const store = new ArchiveFiles({ headers: () => ctx.getRequestHeaders(), uuid: id });
    const chat = await readChat(ctx, bot, name), before = JSON.stringify(chat);
    const { drawer } = makePlan(kind, [], await store.load(chat[0].chat_metadata), edit), pointer = await store.save(drawer);
    if (JSON.stringify(await readChat(ctx, bot, name)) !== before || openElsewhere(bot, name)) throw new Error('저장 중 채팅이 바뀌었습니다. 채팅을 덮어쓰지 않았습니다. 다시 시도해주세요.');
    chat[0].chat_metadata[KEY] = pointer;
    const response = await fetch('/api/chats/save', { method: 'POST', headers: ctx.getRequestHeaders(), signal: AbortSignal.timeout(30000), body: JSON.stringify({ ch_name: bot.name, avatar_url: bot.avatar, file_name: name, chat }) });
    if (!response.ok) throw new Error('채팅을 저장하지 못했습니다.');
    if ((await readChat(ctx, bot, name))[0].chat_metadata[KEY].revision !== drawer.revision) throw new Error('서버에서 저장 완료를 확인하지 못했습니다.');
    return drawer.items.map(item => ({ ...item, key: `${name}\u0000${item.id}`, index: item.originalIndex, otherChat: name }));
}
async function commitElsewhere(kind, edit) {
    if (busy || pending) return;
    const bot = shownBot(), groups = new Map(), split = key => { const at = key.indexOf('\u0000'); return [key.slice(0, at + 1), key.slice(at + 1)]; };
    for (const key of edit.ids ?? [edit.id]) { const [where, item] = split(key); groups.set(where, [...(groups.get(where) ?? []), item]); }
    busy = true; lockForm(true); note('저장 중…');
    try {
        for (const [where, ids] of groups) {
            const change = kind === 'delete' ? { ids } : { ...edit, id: ids[0] };
            let items;
            if (where === KEPT) {
                items = await keptResults.change(bot.avatar, before => makePlan(kind, [], { items: before }, change).drawer.items);
                if (kept?.avatar === bot.avatar) kept.items = items;
                if (kind === 'delete') space?.released(ids);
            } else {
                const name = where.slice(0, -1); items = await changeOther(bot, name, kind, change);
                if (others?.key === othersKey() && others.status === 'ready') others.items = [...others.items.filter(item => item.otherChat !== name), ...items];
            }
            if (kind === 'swipe') searchTurned.delete(edit.id), swipeChoice.set(edit.id, Math.min(edit.swipe, swipeCount(items.find(item => item.id === ids[0])) - 1));
            for (const one of ids) selected.delete(where + one);
        }
        readerRevision = null; // the reader reads its items again
        busy = false; editing = null; rememberCount();
        const back = readerReturn && [...keptItems(), ...(others?.items ?? [])].find(item => item.key === readerReturn);
        readerReturn = null;
        if (back) showReader(back); else render();
        note(SAVED_NOTES[kind]);
    } catch (error) {
        readerRevision = null; busy = false; lockForm(false); if (!editing && !reader) render(); note(error.message, true); console.error('[Sideleaf]', error);
    }
}
// How many each bot keeps, as last seen; shown in the list of bots.
const COUNTS_KEY = 'sideleaf.counts';
const keptCounts = () => prefs.read(COUNTS_KEY, {});
function setCounts(found) {
    const counts = keptCounts(), next = { ...counts };
    for (const [avatar, count] of Object.entries(found)) { if (count) next[avatar] = count; else delete next[avatar]; }
    if (JSON.stringify(next) !== JSON.stringify(counts)) prefs.write(COUNTS_KEY, next);
}
// Kept just now, or seen in the open chat: the bot is listed at once. The exact number comes when all its chats are read.
function countAtLeast(avatar, count) { if (avatar && count > (keptCounts()[avatar] ?? 0)) setCounts({ [avatar]: count }); }
function rememberCount() {
    const ctx = context(), bot = shownBot(ctx);
    if (!bot || kept?.avatar !== bot.avatar || kept.status !== 'ready') return;
    if (!manyChats(ctx) || others?.key !== othersKey(ctx) || others.status !== 'ready') { countAtLeast(bot.avatar, kept.items.length + (target ? 0 : storedCount(ctx))); return; }
    setCounts({ [bot.avatar]: others.items.length + kept.items.length + (target ? 0 : storedCount(ctx)) });
}
// Chat file names start with the character's name; chips show the rest.
function chatLabel(name, ctx = context()) {
    const prefix = `${shownBot(ctx)?.name ?? ''} - `;
    return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : name;
}
// Chips and tags show the first five characters; the full name is on hover and in the move prompt.
function shortChatLabel(name) {
    const chars = Array.from(chatLabel(name));
    return chars.length > 5 ? `${chars.slice(0, 5).join('')}…` : chars.join('');
}
async function loadOtherChats(ctx) {
    const key = othersKey(ctx), here = !target, character = shownBot(ctx);
    others = { key, status: 'loading', items: [] };
    try {
        // Newer builds return each chat's metadata with the list; older ones need the chat file itself.
        const response = await fetch('/api/characters/chats', { method: 'POST', headers: ctx.getRequestHeaders(), body: JSON.stringify({ avatar_url: character.avatar, metadata: true }) });
        if (!response.ok) throw new Error('다른 채팅 목록을 읽지 못했습니다.');
        const names = Object.values(await response.json() || {})
            .map(entry => ({ name: String(entry?.file_name ?? '').replace(/\.jsonl$/, ''), metadata: entry?.chat_metadata }))
            .filter(entry => entry.name && !(here && entry.name === ctx.chatId));
        const reader = new ArchiveFiles({ headers: () => ctx.getRequestHeaders(), uuid: id });
        const items = [], queue = [...names];
        const worker = async () => {
            while (queue.length) {
                const { name, metadata: listed } = queue.shift();
                try {
                    let metadata = listed;
                    if (metadata === undefined) {
                        const chat = await fetch('/api/chats/get', { method: 'POST', headers: ctx.getRequestHeaders(), body: JSON.stringify({ ch_name: character.name, avatar_url: character.avatar, file_name: name }) }).then(r => r.ok ? r.json() : null);
                        metadata = Array.isArray(chat) ? chat[0]?.chat_metadata : null;
                    }
                    if (!metadata?.[KEY]) continue;
                    const drawer = await reader.load(metadata);
                    for (const item of drawer.items) items.push({ ...item, key: `${name}\u0000${item.id}`, index: item.originalIndex, otherChat: name });
                } catch (error) { console.warn('[Sideleaf] Skipped the archive of another chat', name, error); }
            }
        };
        await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
        if (others?.key !== key) return;
        others = { key, status: 'ready', items };
        if (here) rememberCharacterCount(ctx, items.length);
        rememberCount();
    } catch (error) {
        if (others?.key === key) others = { key, status: 'error', items: [], error };
    }
    updateWandIcon();
    if (view === 'archive') render();
}
// The list as the archive tab shows it: this chat's items, and in the character view the other chats' too.
function scopedItems() {
    const mine = shownItems(), extra = keptItems();
    if (editMode && !target) return mine;
    // This chat's own items and QR results; folders hold only the former.
    const own = [...mine, ...(folderView === 'all' ? extra.filter(item => !otherChat(item)) : [])];
    if (chatView === 'this' && !target) return byTime(own, mine);
    const rest = [...(manyChats() && others?.status === 'ready' && others.key === othersKey() ? others.items : []), ...extra.filter(otherChat)];
    if (chatView !== 'all') return byTime(rest.filter(item => item.otherChat === chatView));
    return byTime([...own, ...rest], mine);
}
// Only this chat's own items have an order of their own; in it, the others follow, newest first.
function byTime(items, placed = []) {
    if (sortMode === 'manual' && placed.length) return [...placed, ...byTime(items.filter(item => !placed.includes(item)))];
    const sign = sortMode === 'asc' ? 1 : -1;
    return items.map((item, i) => ({ item, i })).sort((a, b) => sign * (a.item.archivedAt - b.item.archivedAt) || a.i - b.i).map(x => x.item);
}
// scope: 'all' (title, name and body), 'title' (the title as shown, so untitled items match their opening) or 'body'.
let searchScope = 'all';
function matchesQuery(item, raw, scope = 'all') {
    const query = raw.trim().toLocaleLowerCase();
    if (!query) return true;
    // Archived items are searched in every swipe kept with them; chat messages only as they show.
    const bodies = readingVersions(item).map(v => v.text);
    if (view === 'archive') for (let at = 0; at < swipeCount(item); at++) if (at !== savedSwipe(item)) bodies.push(...readingVersions(item, at).map(v => v.text));
    const fields = scope === 'title' ? [itemTitle(item, titleText(item, versionsOf(item)[0]))]
        : scope === 'body' ? bodies
        : [item.title, item.message.name, ...bodies];
    return fields.some(text => typeof text === 'string' && text.toLocaleLowerCase().includes(query));
}
// The swipe to show for a search: the first one with the words, when neither the item's name nor the swipe
// being read has them. null leaves it as it is.
function matchingSwipe(item, raw, scope) {
    const query = raw.trim().toLocaleLowerCase(), count = swipeCount(item);
    if (!query || count < 2 || scope === 'title') return null;
    const has = text => typeof text === 'string' && text.toLocaleLowerCase().includes(query);
    const found = at => readingVersions(item, at).some(v => has(v.text));
    if (scope === 'all' && (has(item.title) || has(item.message.name)) || found(swipeOf(item))) return null;
    for (let at = 0; at < count; at++) if (found(at)) return at;
    return null;
}
// Items turned to another swipe by the search; they turn back when the search changes.
const searchTurned = new Set();
function turnToMatches() {
    for (const key of searchTurned) swipeChoice.delete(key);
    searchTurned.clear();
    if (view !== 'archive' || !search.trim()) return;
    for (const item of scopedItems()) {
        const at = matchingSwipe(item, search, searchScope);
        if (at !== null) { swipeChoice.set(item.key, at); searchTurned.add(item.key); }
    }
}
const matchesSearch = item => matchesQuery(item, search, view === 'archive' ? searchScope : 'all');
const isLocked = () => busy || Boolean(pending);
// Selections are message indexes, so any chat change since the list was drawn invalidates them.
const chatChanged = ctx => snapshot.length !== ctx.chat.length || snapshot.some((message, i) => message !== ctx.chat[i]);
function statusLine(text = '') {
    const node = el('p', 'cd-status', text); node.setAttribute('role', 'status'); return node;
}
// `text` is plain (search, titles, copy, editing); `raw` keeps the markup for chat-style rendering.
// Parsing <details> markup is the costly part, so results are cached per message until a source changes.
const versionCache = new WeakMap();
function versionsOf(item) {
    const message = item.message;
    const swipe = swipeOf(item);
    const sources = [message?.mes, message?.extra?.display_text, item.screenText, item.screenTextComplete, item.editedText, swipe];
    const cached = message && typeof message === 'object' ? versionCache.get(message) : null;
    if (cached && cached.sources.every((value, i) => value === sources[i])) return cached.versions;
    const versions = readingVersions(item, swipe).map(version => ({...version, raw:version.text, text:fullDetailsText(version.text)}));
    if (message && typeof message === 'object') versionCache.set(message, {sources, versions});
    return versions;
}
function chosenVersion(item, versions) {
    return versions.find(v => v.key === versionChoice.get(item.key)) || versions[0];
}
// An untitled item is named after the swipe it was archived with, so its name (and the ‹ › under it)
// stays put while its other swipes are turned through.
function titleText(item, current) {
    if (item.title || swipeOf(item) === savedSwipe(item)) return current?.text ?? '';
    return fullDetailsText(chosenVersion(item, readingVersions(item)).text);
}
function speaker(message) {
    return message.name || (message.is_user ? '사용자' : 'AI');
}
function note(text, error = false) {
    const node = dialog?.querySelector('.cd-status');
    if (node) { node.textContent = text; node.dataset.error = String(error); }
    else if (error) globalThis.toastr?.error(text, '별지');
    else globalThis.toastr?.success(text, '별지');
}
function assertReady() {
    const ctx = context();
    if (!chatIdentity(ctx) || chatIdentity(ctx) !== openedChat) throw new Error('저장된 채팅을 열고 별지를 다시 열어주세요.');
    if (isGenerating() || ctx.streamingProcessor && !ctx.streamingProcessor.isFinished) throw new Error('응답 생성이 끝난 뒤 다시 시도해주세요.');
    if (document.querySelector('#chat .mes_edit_textarea, #chat #curEditTextarea')) throw new Error('메시지 편집을 마친 뒤 다시 시도해주세요.');
    return ctx;
}
// Editor screens stay on screen while saving so a failed save never loses typed text.
function lockForm(locked) {
    dialog?.querySelectorAll('button, input, textarea, select').forEach(node => { node.disabled = locked; });
}

// The core save wrapper may swallow network errors. Read back the file before
// declaring success; never reload a chat after an unverified save.
async function verifySave(ctx, revision) {
    const isGroup = ctx.groupId != null;
    const character = ctx.characters?.[ctx.characterId];
    const response = await fetch(isGroup ? '/api/chats/group/get' : '/api/chats/get', {
        method: 'POST', headers: ctx.getRequestHeaders(), cache: 'no-store', signal: AbortSignal.timeout(15000),
        body: JSON.stringify(isGroup ? { id: ctx.chatId } : {
            ch_name: character.name, avatar_url: character.avatar, file_name: ctx.chatId,
        }),
    });
    if (!response.ok) throw new Error('서버 저장 확인에 실패했습니다.');
    const saved = await response.json();
    if (!Array.isArray(saved) || saved[0]?.chat_metadata?.[KEY]?.revision !== revision) {
        throw new Error('서버에서 저장 완료를 확인하지 못했습니다.');
    }
}

async function refreshChat() {
    // Only rebuild message nodes; keep unrelated chat overlays and extension state.
    document.querySelectorAll('#chat > .mes, #chat > #show_more_messages').forEach(node => node.remove());
    await context().printMessages();
    addMessageButtons();
}

function makePlan(kind, chat, drawer, edit) {
    switch (kind) {
        case 'migrate': return { chat: chat.slice(), drawer: { ...drawer, revision: id() } };
        case 'order': return reorderPlan(chat, drawer, edit.order, id);
        case 'folder': return folderPlan(chat, drawer, edit, id);
        case 'import': return importPlan(chat, drawer, edit.data, id);
        case 'edit': return editPlan(chat, drawer, edit.id, edit.title, edit.change, id);
        case 'swipe': return deleteSwipePlan(chat, drawer, edit.id, edit.swipe, id);
        case 'delete': return deletePlan(chat, drawer, edit?.ids ?? [...selected], id);
        case 'archive': return archivePlan(chat, drawer, [...selected], id, undefined, edit?.swipes ?? true);
        default: return restorePlan(chat, drawer, [...selected], id, edit?.place === 'original' ? 'original' : 'end');
    }
}

async function commit(kind, edit = null) {
    if (busy || pending) return;
    if (elsewhere(edit?.id ?? edit?.ids?.[0] ?? '')) return commitElsewhere(kind, edit);
    if (target) return;
    try {
        const ctx = assertReady();
        if (kind !== 'migrate' && !edit && !selected.size) return;
        busy = true;
        if (editing) lockForm(true); else render();
        note('별지 파일 저장 중…');
        const originalPointer = ctx.chatMetadata[KEY];
        const chatBefore = JSON.stringify(ctx.chat);
        const drawer = await ensureArchive(ctx);
        if (assertReady().chatMetadata !== ctx.chatMetadata) throw new Error('채팅이 바뀌었습니다.');
        if (view === 'select' && chatChanged(ctx)) {
            selected.clear(); throw new Error('대화가 변경되어 선택을 해제했습니다. 다시 골라주세요.');
        }
        const plan = makePlan(kind, ctx.chat, drawer, edit);
        if (kind === 'archive') for (const item of plan.affected) {
            const body = document.querySelector(`#chat .mes[mesid="${item.originalIndex}"] .mes_text`);
            const text = body ? readableText(body) : '';
            // Capture only the selected message body, never the surrounding chat/UI.
            // (When another swipe was chosen to show, the screen still shows the one left behind.)
            if (text && item.message.mes === ctx.chat[item.originalIndex]?.mes && !item.message.extra?.display_text && text !== String(item.message.mes).trim()) {
                item.screenText = text;
                item.screenTextComplete = true;
            }
        }
        const pointer = await files.save(plan.drawer);
        if (assertReady().chatMetadata !== ctx.chatMetadata || ctx.chatMetadata[KEY] !== originalPointer || JSON.stringify(ctx.chat) !== chatBefore) {
            throw new Error('저장 중 대화가 변경되었습니다. 채팅을 덮어쓰지 않았습니다. 다시 시도해주세요.');
        }
        pending = { ctx, kind, revision: plan.drawer.revision, identity: openedChat,
            recovery: [{ user_name: ctx.name1, character_name: ctx.name2,
                chat_metadata: plainCopy({ ...ctx.chatMetadata, [KEY]: plan.drawer }) }, ...plainCopy(plan.chat)] };
        ctx.chatMetadata[KEY] = pointer;
        loaded = {key:storageKey(ctx),drawer:plan.drawer};
        // Stay where the removed swipe was: its neighbour moves into that place.
        if (kind === 'swipe') searchTurned.delete(edit.id), swipeChoice.set(edit.id, Math.min(edit.swipe, swipeCount(plan.drawer.items.find(item => item.id === edit.id)) - 1));
        ctx.chatMetadata.tainted = true;
        ctx.chat.length = 0;
        for (const message of plan.chat) ctx.chat.push(message);
        selected.clear();
        editing = null;
        render();
        await finishSave();
    } catch (error) {
        busy = false;
        // The chat was switched mid-save: nothing was written to it, and this dialog belongs to the old chat.
        if (dialog && !pending && openedChat !== chatIdentity(context())) {
            console.error('[Sideleaf]', error);
            close(true);
            globalThis.toastr?.warning('채팅이 바뀌어 별지 작업을 중단했습니다. 원래 채팅은 변경되지 않았습니다.', '별지');
            return;
        }
        if (editing && dialog && !pending) { lockForm(false); note(error.message, true); }
        else {
            editing = null;
            if (pending && !dialog) open();
            render(); note(error.message, true);
        }
        if (!pending && !dialog) clearArchiveCache();
        console.error('[Sideleaf]', error);
    } finally {
        // The message-menu path borrows the selection state; release the chat snapshot afterwards.
        if (!dialog && !pending) { snapshot = []; view = 'archive'; selected.clear(); }
    }
}

const SAVED_NOTES = {
    migrate: '분리 저장으로 전환했습니다. 다른 서버로 옮길 때는 통합 백업을 사용해주세요.',
    archive: '별지에 보관했습니다.',
    restore: '대화로 복원했습니다.',
    edit: '변경 사항을 저장했습니다.',
    order: '변경 사항을 저장했습니다.',
    folder: '폴더를 정리했습니다.',
    delete: '별지에서 삭제했습니다.',
    swipe: '스와이프를 삭제했습니다.',
    import: '백업을 불러왔습니다.',
};

async function finishSave() {
    const operation = pending;
    if (!operation) return;
    if (chatIdentity(context()) !== operation.identity || context().chatMetadata !== operation.ctx.chatMetadata) {
        throw new Error('채팅이 바뀌어 저장을 중단했습니다. 원래 채팅을 확인해주세요.');
    }
    busy = true; render(); note('채팅 저장 확인 중…');
    await operation.ctx.saveChat();
    await verifySave(operation.ctx, operation.revision);
    if (chatIdentity(context()) !== operation.identity) throw new Error('채팅이 바뀌었습니다. 저장한 채팅을 다시 열어 확인해주세요.');
    pending = null;
    // The save is verified from here on; a failure to redraw must not be reported as a failed save.
    let redrawFailed = false;
    try {
        if (['archive','restore'].includes(operation.kind)) await refreshChat();
        if (operation.kind === 'archive') await context().eventSource.emit(context().eventTypes.MESSAGE_DELETED, context().chat.length);
        await context().eventSource.emit('sideleaf:changed', { kind: operation.kind, chatId: context().chatId });
    } catch (error) {
        redrawFailed = true;
        console.warn('[Sideleaf] Saved, but refreshing the chat view failed', error);
    } finally {
        busy = false;
        if (!['edit', 'order', 'folder', 'swipe'].includes(operation.kind)) page = 0;
        if (view !== 'qr') view = 'archive';
        if (operation.kind === 'order') { sortMode = 'manual'; prefs.set('sideleaf.sort', sortMode); }
        const target = readerReturn && archiveItems().find(x => x.key === readerReturn);
        readerReturn = null;
        if (target) showReader(target); else render();
    }
    if (!dialog) clearArchiveCache();
    updateWandIcon();
    note(SAVED_NOTES[operation.kind] + (redrawFailed ? ' 채팅 화면이 바로 바뀌지 않으면 채팅을 다시 열어주세요.' : ''));
}

function close(discardEdit = false) {
    if (busy || pending) { note('저장을 확인한 뒤 닫아주세요.', true); return; }
    if (editing && !discardEdit) { note('편집을 저장하거나 취소한 뒤 닫아주세요.', true); return; }
    clearTimeout(searchTimer);
    themeWatch?.stop(); stopWatching();
    if (dialog && space?.host && !space.host.classList.contains('cd-parked')) space.park(true);
    closeSheet(); dialog?.close();
    // A QR space goes on working with 별지 closed: a frame taken out of the page would start over.
    if (space?.alive || space?.state === 'opening') { show(); dialog.classList.remove('cd-reading'); dialog.classList.add('cd-asleep'); dialog.inert = true; shell = dialog; } else { dialog?.remove(); shell = null; }
    dialog = null; target = null; kept = null; counting = null; botSearch = '';
    if (mirror) mirror.style.disabled = true;
    clearArchiveCache();
    snapshot = []; selected.clear(); search = ''; editing = null; selectionUi = null;
    reader = false; expanded.clear(); composing = false; versionChoice.clear(); swipeChoice.clear(); searchTurned.clear();
    editMode = false; readerKey = null; readerItems = []; readerReturn = null; readerRevision = null; folderView = 'all'; chatView = 'all'; others = null;
}

function downloadRecovery() {
    if (!pending) return;
    downloadChat(pending.recovery, backupName(pending.ctx, 'sideleaf-recovery'));
}

function onCancel(event) {
    event.preventDefault();
    if (!dialog) return;
    if (sheet) { (sheet.back ?? closeSheet)(); return; }
    const jump = dialog.querySelector('.cd-jump');
    if (jump) { jump.remove(); dialog.querySelector('.cd-shade')?.remove(); return; }
    if (reader && !busy) { exitReader(); return; }
    if (editing === 'settings') { editing = null; render(); return; }
    if (view === 'bots') { view = botsFrom; render(); return; }
    close();
}

function open() {
    if (dialog?.open) { dialog.focus(); return; }
    const missing = missingFeatures();
    if (missing.length) {
        globalThis.toastr?.warning(`이 SillyTavern 버전에는 별지에 필요한 기능(${missing.join(', ')})이 없어 열지 않았습니다. 데이터는 변경하지 않았습니다.`, '별지');
        return;
    }
    openedChat = chatIdentity(context());
    view = 'archive'; page = 0; selected.clear(); search = ''; editMode = false; folderView = 'all'; chatView = 'all'; others = null;
    sortMode = prefs.get('sideleaf.sort') || sortMode;
    searchScope = prefs.get('sideleaf.searchScope') || 'all';
    const appearance = chatAppearance(), styles = measureChatStyles();
    const made = shell ?? dialog;
    dialog = made ?? el('dialog');
    if (made) { made.classList.remove('cd-asleep'); made.inert = false; space?.paint(); }
    else {
        dialog.id = 'sideleaf-dialog';
        dialog.setAttribute('aria-label', '별지');
        dialog.addEventListener('cancel', onCancel);
        // A tap beside the quick replies folds them.
        dialog.addEventListener('pointerdown', event => { if (view === 'qr' && !event.target.closest?.('.cd-quick, .cd-sheet, .cd-shade')) openDock(false); }, true);
        // Browsers close a dialog themselves on a second Back or Esc.
        const own = dialog;
        own.addEventListener('close', () => { if (dialog !== own || own.open) return; if (busy || pending || editing) own.showModal(); else close(); });
    }
    for (const [name, value] of Object.entries(appearance)) dialog.style.setProperty(name, value);
    applyChatStyles(styles);
    if (!made) document.body.append(dialog);
    // An answer is waiting: straight to it.
    if (arrived && settings().qrSpace) { const own = currentBot(); target = targetKey(arrived) === targetKey(own) ? null : arrived; view = 'qr'; }
    render(); dialog.showModal();
    // Whoever left off in the QR tab finds the space ready, or on its way.
    if (prefs.get('sideleaf.qr') === '1' && view !== 'qr' && settings().qrSpace) { if (currentBot()) spaceFor().open(currentBot()); else spaceFor().warm(); }
    watchTheme();
}

// A theme switched while 별지 is open (a theme class or attribute on the page, a new theme sheet, the
// system's dark mode) is picked up again, after the page's own colour transitions have settled.
let themeWatch = null;
function watchTheme() {
    themeWatch?.stop();
    let timers = [];
    const measure = () => {
        if (!dialog?.open) return;
        for (const [name, value] of Object.entries(chatAppearance(true))) dialog.style.setProperty(name, value);
        applyChatStyles(measureChatStyles()); space?.paint();
    };
    // Once soon, and again after slower theme scripts have repainted the messages.
    const refresh = () => { timers.forEach(clearTimeout); timers = [setTimeout(measure, 400), setTimeout(measure, 1800)]; };
    const own = node => node.id === 'sideleaf-chat-style' || node.parentNode?.id === 'sideleaf-chat-style';
    // Everything but 별지's own mirrored sheet: attributes, a sheet added or removed, a sheet's text rewritten.
    const foreign = record => record.type === 'attributes' || (!own(record.target) && (record.type === 'characterData' || [...record.addedNodes, ...record.removedNodes].some(node => !own(node))));
    const observer = new MutationObserver(records => { if (records.some(foreign)) refresh(); });
    observer.observe(document.documentElement, { attributes: true });
    observer.observe(document.body, { attributes: true });
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    const scheme = matchMedia('(prefers-color-scheme: dark)');
    scheme.addEventListener('change', refresh);
    themeWatch = { stop: () => { timers.forEach(clearTimeout); observer.disconnect(); scheme.removeEventListener('change', refresh); themeWatch = null; } };
}

function header(ctx, drawer, locked) {
    const bar = el('header', 'cd-header');
    const brand = el('div', 'cd-brand'), bot = shownBot(ctx);
    const pick = button('', () => { if (view !== 'bots') botsFrom = view === 'select' ? 'archive' : view; view = 'bots'; editMode = false; selected.clear(); render(); }, 'cd-labelled cd-bot-pick');
    const names = el('span', 'cd-brand-text'), chatName = bot ? chatLabel(bot.chat, ctx) : ctx.chatId ? String(ctx.chatId) : '';
    names.append(el('strong', '', bot?.name ?? (ctx.groupId != null ? ctx.groups?.find(group => group.id == ctx.groupId)?.name : '') ?? '별지'));
    if (chatName) names.append(el('span', 'cd-subtitle', chatName)); else if (!bot) names.append(el('span', 'cd-subtitle', '봇을 골라주세요'));
    pick.title = [bot?.name, bot?.chat].filter(Boolean).join('\n') || '봇 고르기'; pick.setAttribute('aria-label', `봇 고르기: ${bot?.name ?? ''} ${chatName}`.trim());
    const persona = view === 'qr' && bot && space?.showing(bot) ? space.persona() : null, face = el('span', 'cd-face');
    face.append(bot ? avatarOf(bot) : icon('star'));
    if (persona) { const badge = personaImage(persona.avatar); badge.classList.add('cd-badge'); face.append(badge); pick.title += `\n페르소나: ${persona.name}`; }
    pick.append(face, names, icon('down')); pick.disabled = locked; brand.append(pick);
    // Everything else about the bot and 별지 is one tap away, in one menu.
    const actions = el('div', 'cd-actions'), more = view === 'qr' && bot ? spaceRows(bot, persona) : [];
    if (target) more.push({ icon: 'home', name: '지금 채팅으로', run: () => choose(null) });
    if (drawer && view === 'archive' && (drawer.items.length || target && scopedItems().length)) {
        if (editMode) {
            const done = iconButton('check', '편집 끝내기', () => { editMode = false; selected.clear(); render(); }, '완료');
            done.classList.add('cd-primary'); done.disabled = locked; actions.append(done);
        } else more.push({ icon: 'edit', name: '편집', run: () => { editMode = true; selected.clear(); render(); } });
    }
    if (drawer || view === 'qr') more.push({ icon: 'settings', name: '설정', run: () => (target ? Promise.resolve() : ensureArchive()).then(settingsScreen, error => note(error.message, true)) });
    if (more.length === 1 && !editMode && !more[0].value) {
        const [only] = more, node = iconButton(only.icon, only.name, only.run); node.disabled = locked; actions.append(node);
    } else if (more.length && !editMode) {
        const node = iconButton('more', '더 보기', () => showMore(more, node)); node.disabled = locked; actions.append(node);
    }
    const dismiss = iconButton('close', '닫기 (Esc)', () => close()); dismiss.disabled = locked;
    actions.append(dismiss); bar.append(brand, actions);
    return bar;
}

function render() {
    if (!dialog || editing || reader || (composing && !busy)) return;
    dialog.classList.remove('cd-reading');
    selectionUi = null;
    const ctx = context();
    const generating = isGenerating();
    const locked = isLocked();
    if (view === 'qr' && !settings().qrSpace) view = 'archive';
    if (view === 'bots') { renderBots(); return; }
    const bot = shownBot(ctx);
    if (bot && kept?.avatar !== bot.avatar) loadKept(bot);
    let drawer;
    try { drawer = currentDrawer(ctx); } catch (error) {
        const box = el('div', 'cd-loading');
        if (view === 'qr') { renderSpace(ctx); return; }
        if (ctx.chatMetadata?.[KEY]?.version === 2) {
            if (!loadError) box.append(el('span', 'cd-spinner'));
            box.append(el('p', '', loadError?.message || '보관함을 불러오는 중…'));
            if (loadError) box.append(button('다시 불러오기', () => { loadError = null; render(); }, 'cd-primary'));
            if (!loading && !loadError) ensureArchive(ctx).then(() => render(), () => render());
        } else box.append(el('p', '', error.message));
        show(header(ctx, null, false), box);
        return;
    }
    if (view === 'qr') { renderSpace(ctx); return; }
    if (view === 'archive' && !(target ? scopedItems() : drawer.items).length) editMode = false;
    const selecting = view === 'select' || editMode;

    const controls = el('div', 'cd-controls');
    const tabs = el('nav', 'cd-tabs'); tabs.setAttribute('aria-label', '별지 보기');
    const scoped = manyChats(ctx);
    if (scoped && view === 'archive' && others?.key !== othersKey(ctx)) loadOtherChats(ctx);
    const results = keptItems(ctx), here = results.filter(item => !otherChat(item));
    const otherItems = [...(scoped && others?.status === 'ready' && others.key === othersKey(ctx) ? others.items : []), ...results.filter(otherChat)];
    const total = drawer.items.length + here.length + otherItems.length;
    if (chatView !== 'all' && chatView !== 'this' && chatView !== target?.chat && !otherItems.some(item => item.otherChat === chatView)) chatView = 'all';
    fillTabs(tabs, ctx, total, locked);
    const toolbar = el('div', 'cd-toolbar');
    const field = el('label', 'cd-search-field'); field.append(icon('search'));
    const input = el('input', 'cd-search'); input.type = 'search'; input.value = search; input.disabled = locked;
    input.placeholder = '검색'; input.setAttribute('aria-label', view === 'archive' ? '보관함에서 찾기' : '메시지 내용·이름으로 찾기');
    const updateSearch = () => {
        clearTimeout(searchTimer);
        if (composing) return;
        searchTimer = setTimeout(() => {
            if (!dialog || editing || reader) return;
            search = input.value; page = 0; expanded.clear(); turnToMatches();
            const focused = document.activeElement === input;
            const start = input.selectionStart, end = input.selectionEnd;
            render();
            if (focused) { const next = dialog.querySelector('.cd-search'); next?.focus(); next?.setSelectionRange(start, end); }
        }, 250);
    };
    input.addEventListener('input', updateSearch);
    input.addEventListener('compositionstart', () => { composing = true; clearTimeout(searchTimer); });
    input.addEventListener('compositionend', () => { composing = false; updateSearch(); });
    field.append(input);
    if (view === 'archive') field.append(searchScopeControl(locked));
    toolbar.append(field);
    if (view === 'archive' && total > 1) {
        const sort = selectControl('sort', '정렬', [['desc','최신순'],['asc','오래된순'],['manual','직접 정한 순서']], sortMode, setSort, 'cd-sort');
        sort.querySelector('select').disabled = locked; toolbar.append(sort);
    }
    // Chat chips only once another chat has something; until then the usual folder chips stay.
    const chatChips = view === 'archive' && scoped && !editMode && (otherItems.length > 0 || others?.status !== 'ready');
    if (view === 'archive' && drawer.items.length && !drawer.folders?.length && !chatChips) {
        const add = iconButton('folder', '폴더 만들기 · 보관 항목을 폴더로 나눠 정리합니다', () => folderEditor(null, editMode ? [...selected] : []));
        add.disabled = locked; toolbar.append(add);
    }
    controls.append(tabs, toolbar);
    if (chatChips) {
        if (otherItems.length) controls.append(chatBar(drawer.items.length + here.length, otherItems, locked));
        if (others?.status === 'loading') controls.append(el('p', 'cd-hint', target ? '별지를 불러오는 중…' : '이 캐릭터의 다른 채팅에서 별지를 찾는 중…'));
        if (others?.status === 'error') {
            const retry = el('p', 'cd-hint cd-retry', target ? '별지를 불러오지 못했습니다. ' : '다른 채팅의 별지를 불러오지 못했습니다. ');
            retry.append(button('다시 시도', () => { others = null; render(); }));
            controls.append(retry);
        }
    } else if (view === 'archive' && drawer.folders?.length) controls.append(folderBar(drawer, locked, editMode ? 0 : here.length));
    if (view === 'archive' && kept?.status === 'error') {
        const retry = el('p', 'cd-hint cd-retry', 'QR 결과를 불러오지 못했습니다. ');
        retry.append(button('다시 시도', () => { kept = null; render(); })); controls.append(retry);
    }

    if (view === 'select' && snapshot.length && chatChanged(ctx)) selected.clear();
    snapshot = ctx.chat.slice();
    const items = view === 'archive'
        ? scopedItems()
        : ctx.chat.map((message, index) => ({ key: index, message, index })).reverse();
    const query = search.trim().toLocaleLowerCase();
    const filtered = query ? items.filter(matchesSearch) : items;

    let none = null;
    if (selecting) {
        const bulk = el('div', 'cd-bulkbar');
        const all = iconButton('all', '검색 결과의 모든 페이지를 선택', () => { filtered.forEach(item => { if (target ? !fixedItem(item) : !otherChat(item) && !item.kept) selected.add(item.key); }); render(); }, query ? `찾은 ${filtered.length}개 모두 선택` : '모두 선택');
        all.disabled = locked || !filtered.length;
        none = iconButton('clear', '선택 해제', () => { selected.clear(); render(); }, '선택 해제');
        bulk.append(all, none);
        controls.append(bulk);
        if (view === 'select') controls.append(el('p', 'cd-hint', '고른 메시지는 대화 화면과 이후 AI 대화 기록에서 빠지고 별지에 보관됩니다.'));
    }

    const list = el('div', 'cd-list'); list.setAttribute('aria-label', view === 'archive' ? '보관 메시지' : '보관할 메시지 고르기');
    const size = view === 'archive' ? PAGE_SIZE : PICK_PAGE_SIZE;
    const pages = Math.max(1, Math.ceil(filtered.length / size));
    page = Math.min(page, pages - 1);
    for (const item of filtered.slice(page * size, (page + 1) * size)) list.append(row(item));
    // A mark at the end of the list: while it is out of sight, the list fades at the bottom (more below).
    const tail = el('div', 'cd-list-end'); list.append(tail);
    stopWatching();
    listWatch = new IntersectionObserver(([entry]) => list.classList.toggle('cd-more-below', !entry.isIntersecting), { root: list });
    listWatch.observe(tail);
    if (!filtered.length) {
        const empty = el('div', 'cd-empty'); empty.append(icon(query ? 'search' : 'star'));
        if (query) empty.append(el('p', '', '검색 결과가 없습니다.'));
        else if (view === 'archive' && bot && kept?.status !== 'ready' || target && others?.status !== 'ready') empty.replaceChildren();
        else if (target) empty.append(el('strong', '', '보관한 메시지가 없어요'));
        else if (view === 'archive' && !bot && !ctx.chatId) empty.append(button('봇 고르기', () => { botsFrom = 'archive'; view = 'bots'; render(); }, 'cd-primary'));
        else if (view === 'archive') {
            empty.append(el('strong', '', '아직 보관한 메시지가 없어요'), el('p', '', '메시지 메뉴의 별 아이콘이나 아래 버튼으로 필요한 메시지만 옮겨두세요.'));
            const go = button('메시지 보관하기', () => { view = 'select'; page = 0; render(); }, 'cd-primary'); go.disabled = locked; empty.append(go);
        } else empty.append(el('p', '', '보관할 메시지가 없습니다.'));
        list.append(empty);
    }
    const parts = [header(ctx, drawer, locked), controls, list];
    if (pages > 1) {
        const pagination = el('div', 'cd-pagination');
        const previous = iconButton('left', '이전 페이지', () => { page--; render(); }); previous.disabled = page === 0 || locked;
        const next = iconButton('right', '다음 페이지', () => { page++; render(); }); next.disabled = page >= pages - 1 || locked;
        pagination.append(previous, el('span', 'cd-page-count', `${page + 1} / ${pages}`), next);
        parts.push(pagination);
    }
    const footer = el('footer', 'cd-footer');
    const status = statusLine(generating ? GENERATING_NOTE : '');
    if (pending && !busy) {
        footer.classList.add('cd-alert');
        footer.append(el('span', 'cd-selected', '저장을 확인하지 못했습니다'), el('span', 'cd-spacer'),
            iconButton('download', '복구 파일을 내려받고 창을 닫습니다', async () => {
                downloadRecovery();
                const sameChat = chatIdentity(context()) === pending.identity;
                pending = null;
                close();
                if (sameChat) await refreshChat();
            }, '백업 후 닫기'),
            iconButton('restore', '채팅 저장을 다시 시도합니다', () => finishSave().catch(error => { busy = false; render(); note(error.message, true); }), '다시 저장'));
        footer.lastChild.classList.add('cd-primary');
        status.textContent = '현재 내용은 메모리에 유지됩니다. 연결을 확인한 뒤 다시 저장하거나, 복구 파일을 받아두세요.';
        status.dataset.error = 'true';
        parts.push(footer);
    } else if (selecting) {
        const count = el('span', 'cd-selected');
        const action = view === 'archive'
            ? iconButton('restore', '보관하기 전 자리에 다시 넣기 (그 사이 대화가 줄었으면 끝에)', () => commit('restore', {place:'original'}), '원래 자리로')
            : iconButton('star', '선택한 메시지를 대화에서 빼서 별지에 보관', archiveSelected, '별지에 보관');
        action.classList.add('cd-primary');
        const side = el('div', 'cd-footer-side'), main = el('div', 'cd-footer-main');
        side.append(count);
        let remove = null, toEnd = null, move = null;
        if (view === 'archive') {
            if (!target) move = selectControl('folder', '고른 항목을 폴더로 옮기기', [['', '폴더로 옮기기…'], ...folderChoices(drawer), [NEW_FOLDER, '+ 새 폴더 만들기']], '', value => {
                if (value === NEW_FOLDER) folderEditor(null, [...selected]);
                else commit('folder', {type:'move', ids:[...selected], folder:value === NO_FOLDER ? '' : value});
            }, '', true);
            remove = iconButton('trash', '선택한 항목을 별지에서 삭제');
            remove.addEventListener('click', () => removeItems([...selected]));
            remove.classList.add('cd-danger');
            const exportPick = selectControl('download', '고른 항목 내보내기', [['', '내보내기…'], ['json', '.json'], ['txt', '.txt']], '', value => {
                const picked = (target ? scopedItems() : archiveItems()).filter(item => selected.has(item.key));
                if (value) exportItems(picked, value);
                exportPick.querySelector('select').value = '';
            }, 'cd-export', true);
            side.append(el('span', 'cd-spacer'), exportPick, ...(move ? [move] : []), remove);
            if (!target) toEnd = iconButton('append', '선택한 메시지를 현재 대화 맨 끝에 붙이기', () => commit('restore', {place:'end'}), '채팅 끝에');
            if (toEnd) main.append(toEnd);
        }
        // Back into a chat only from the chat itself.
        if (view !== 'archive' || !target) main.append(action);
        footer.classList.add(view === 'archive' ? 'cd-footer-edit' : 'cd-footer-select');
        footer.append(side, ...(main.childNodes.length ? [main] : []));
        selectionUi = { count, action, toEnd, remove, move, none, generating, exportPick: view === 'archive' ? footer.querySelector('.cd-export') : null };
        parts.push(footer);
    }
    parts.push(status);
    show(...parts);
    updateSelection();
}

const GENERATING_NOTE = '응답 생성 중에는 보관·복원을 잠시 멈춥니다.';
function refreshGenerationState() {
    if (!dialog || editing || reader || busy || pending || view === 'qr' || view === 'bots') return;
    const generating = isGenerating();
    if (selectionUi) { selectionUi.generating = generating; updateSelection(); }
    dialog.querySelectorAll('.cd-migrate').forEach(node => { node.disabled = generating; });
    const status = dialog.querySelector('.cd-status');
    // Leave other messages (saved, errors) alone; only toggle the generation notice itself.
    if (status && (!status.textContent || status.textContent === GENERATING_NOTE)) { status.textContent = generating ? GENERATING_NOTE : ''; status.dataset.error = 'false'; }
}

function updateSelection() {
    if (!selectionUi) return;
    const locked = isLocked();
    selectionUi.count.textContent = selected.size ? `${selected.size}개 선택됨` : '항목을 골라주세요';
    selectionUi.action.disabled = !selected.size || locked || !openedChat || selectionUi.generating;
    if (selectionUi.toEnd) selectionUi.toEnd.disabled = selectionUi.action.disabled;
    if (selectionUi.none) selectionUi.none.disabled = !selected.size || locked;
    if (selectionUi.remove) selectionUi.remove.disabled = !selected.size || locked;
    if (selectionUi.move) selectionUi.move.querySelector('select').disabled = !selected.size || locked;
    if (selectionUi.exportPick) selectionUi.exportPick.querySelector('select').disabled = !selected.size || locked;
}

// Archived bodies are formatted like the chat (markdown, quotes, regex display scripts),
// then everything that could run code, embed frames or submit forms is dropped. Message <style>
// blocks stay but are rewritten to apply only inside the reading box (see scopeStyles).
const BLOCKED_TAGS = ['script', 'link', 'meta', 'base', 'iframe', 'frame', 'frameset', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'option', 'template', 'noscript', 'audio', 'video', 'source', 'track', 'canvas'];
const STYLE_SCOPE = '#sideleaf-dialog .cd-rich';
// SillyTavern scopes message CSS to `.mes_text`; the same rules are re-scoped to 별지's box so they
// style archived content exactly as in the chat without reaching the page, the chat or the theme.
function scopeRule(rule) {
    if (rule instanceof CSSStyleRule) {
        const selectors = rule.selectorText.split(/,(?![^(]*\))/).map(part => {
            const rest = part.trim().replace(/^\.mes_text\b\s*/, '').replace(/^(?:html|body|:root)\b\s*/, '');
            return rest ? `${STYLE_SCOPE} ${rest}` : STYLE_SCOPE;
        });
        return `${selectors.join(', ')} { ${rule.style.cssText} }`;
    }
    if (rule instanceof CSSMediaRule) return `@media ${rule.conditionText} { ${[...rule.cssRules].map(scopeRule).join(' ')} }`;
    if (rule instanceof CSSSupportsRule) return `@supports ${rule.conditionText} { ${[...rule.cssRules].map(scopeRule).join(' ')} }`;
    if (rule instanceof CSSKeyframesRule || rule instanceof CSSFontFaceRule) return rule.cssText;
    return ''; // @import, @page and anything unknown are dropped
}
function scopeStyles(box) {
    for (const style of box.querySelectorAll('style')) {
        try {
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(style.textContent);
            style.textContent = [...sheet.cssRules].map(scopeRule).join('\n');
        } catch {
            style.remove();
        }
    }
}
// Attributes that could point at page controls behind the dialog are dropped as well.
const BLOCKED_ATTRS = ['id', 'name', 'for', 'form', 'formaction', 'srcdoc', 'popovertarget', 'popovertargetaction'];
function contentBlock(item, version) {
    // The screen capture is already-rendered text; formatting it again would re-run markdown and regex scripts.
    if (version.key === 'screen') return textBlock(version.text, item.message);
    const ctx = context(), purify = globalThis.SillyTavern?.libs?.DOMPurify;
    if (typeof ctx.messageFormatting !== 'function' || typeof purify?.sanitize !== 'function') return textBlock(version.text, item.message);
    let fragment;
    try {
        const message = item.message;
        const html = ctx.messageFormatting(version.raw, message.name ?? '', Boolean(message.is_system), Boolean(message.is_user), undefined);
        // FORCE_BODY keeps a leading <style> block (the parser would otherwise hoist and drop it).
        fragment = purify.sanitize(html, { RETURN_DOM_FRAGMENT: true, FORCE_BODY: true, FORBID_TAGS: BLOCKED_TAGS, FORBID_ATTR: BLOCKED_ATTRS });
    } catch (error) {
        console.warn('[Sideleaf] Falling back to plain text', error);
        return textBlock(version.text, item.message);
    }
    // Folded sections open up front so the whole body reads without extra clicks.
    fragment.querySelectorAll('details').forEach(node => { node.open = true; });
    // Links open in a new tab so the SillyTavern page (and any unsaved state) stays put.
    fragment.querySelectorAll('a[href]').forEach(link => { link.target = '_blank'; link.rel = 'noopener noreferrer'; });
    const box = el('div', 'cd-rich');
    box.append(fragment);
    scopeStyles(box);
    // Status windows from regex scripts arrive as HTML code blocks; show them as screens, not source.
    // Frames are built only after the sanitised nodes belong to this document: a frame adopted from
    // DOMPurify's working document never runs its size script.
    box.querySelectorAll('pre > code').forEach(code => {
        if (FRONTEND.test(code.textContent)) code.parentElement.replaceWith(framedHtml(code.textContent));
    });
    return mirrored(box, item.message);
}

const FRONTEND = /<\s*(?:!doctype|html|head|body|style|div|section|article|table|span|img|p)\b/i;
// Status windows often fill in their values with a small script, so scripts may run, but only inside
// an isolated frame: no allow-same-origin (an opaque origin with no access to SillyTavern, its storage
// or cookies), no top navigation, popups or forms, and a CSP that blocks every network request and
// external script. The frame reports only its own height back to 별지.
const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' *; img-src * data: blob:; font-src * data:; media-src * data: blob:";
const FRAME_HEAD = `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><style>html,body{margin:0}</style>`;
// Reports at fixed moments as well as on changes: a single early report can be lost while the frame starts up.
// The height is the bottom of what is actually visible, not scrollHeight, which never drops below the frame's
// current height and so would keep the space of a section folded again. Content cut off by a folded
// (overflow-clipped) box does not count.
const FRAME_SIZE = `<script>(function(){var t;function walk(node,clip,depth,state){for(var c=node.firstElementChild;c&&state.n<4000;c=c.nextElementSibling){state.n++;var s=getComputedStyle(c);if(s.display==='none')continue;var r=c.getBoundingClientRect();if(s.display!=='contents'&&(r.width||r.height)&&s.visibility!=='hidden'){var m=s.position==='absolute'||s.position==='fixed'?0:parseFloat(s.marginBottom)||0;state.bottom=Math.max(state.bottom,Math.min(r.bottom+m,clip));}var o=s.overflowY;var inner=s.display!=='contents'&&o!=='visible'?Math.min(clip,r.bottom):clip;if(depth<60&&r.top<inner)walk(c,inner,depth+1,state);}}function measure(){var b=document.body;if(!b)return 0;var state={bottom:0,n:0};walk(b,Infinity,0,state);var s=getComputedStyle(b);var bottom=state.bottom?state.bottom+scrollY+parseFloat(s.paddingBottom)+parseFloat(s.borderBottomWidth):0;return Math.ceil(bottom||b.scrollHeight);}function send(){clearTimeout(t);parent.postMessage({sideleafFrameHeight:measure()},'*');}function soon(){clearTimeout(t);t=setTimeout(send,30);}addEventListener('DOMContentLoaded',send);addEventListener('load',function(){send();setTimeout(send,300);setTimeout(send,1000);});addEventListener('toggle',soon,true);addEventListener('click',function(){soon();setTimeout(send,400);},true);addEventListener('transitionend',soon,true);if(window.ResizeObserver){var o=new ResizeObserver(soon);o.observe(document.documentElement);if(document.body)o.observe(document.body);}if(window.MutationObserver)new MutationObserver(soon).observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});})();<\/script>`;
const frames = new WeakMap();
addEventListener('message', event => {
    const height = event.data?.sideleafFrameHeight;
    if (typeof height !== 'number' || !event.source) return;
    for (const frame of document.querySelectorAll('#sideleaf-dialog .cd-frame')) {
        if (frame.contentWindow !== event.source || !frames.has(frame)) continue;
        const next = `${Math.min(Math.max(height, 16), 4000)}px`;
        if (frame.style.height !== next) frame.style.height = next;
    }
});
function framedHtml(html) {
    const frame = el('iframe', 'cd-frame');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = '정규식 화면 (분리된 영역에서 표시)';
    // The frame starts tiny so documents styled with height:100% measure their content, not the frame.
    frame.style.height = '1px';
    frame.srcdoc = frameDocument(html);
    frames.set(frame, true);
    return frame;
}
// The policy goes into <head> ahead of any script, and the document keeps its own doctype (standards mode).
// Meta refresh is dropped: a navigated frame would leave the policy behind.
function frameDocument(html) {
    const source = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/gi, '');
    if (/<head\b[^>]*>/i.test(source)) return source.replace(/<head\b[^>]*>/i, tag => tag + FRAME_HEAD) + FRAME_SIZE;
    if (/<html\b[^>]*>/i.test(source)) return source.replace(/<html\b[^>]*>/i, tag => `${tag}<head>${FRAME_HEAD}</head>`) + FRAME_SIZE;
    return `<!doctype html><head>${FRAME_HEAD}</head>${source}${FRAME_SIZE}`;
}

// Archived bodies sit in the same nesting as a chat message (chat > message > block > text), under
// 별지's own class names, with the message's speaker attributes. Every page rule written for chat
// messages (SillyTavern's, the theme's, theme extensions') is copied with #chat/.mes/.mes_block/
// .mes_text renamed to these, so quotes, highlights, emphasis and code look exactly as in the chat,
// whatever theme is active and however its selectors are written. Nothing in the chat is touched.
const MIRROR_NAMES = [[/#chat(?![\w-])/g, '.cd-mirror'], [/\.mes_text(?![\w-])/g, '.cd-mtext'], [/\.mes_block(?![\w-])/g, '.cd-mblock'], [/\.mes(?![\w-])/g, '.cd-mes']];
const MIRROR_TOUCH = /#chat(?![\w-])|\.mes(?:_text|_block)?(?![\w-])/;
const MIRROR_FRAME = /\.cd-(?:mirror|mes|mblock)(?![\w-])/;
// Rules aimed at the text box itself bring its look (text, background, borders, padding, ornaments) but not
// its layout: size, position and overflow stay 별지's, so a theme cannot push the body out of its card.
const LAYOUT_PROP = /^(?:width|min-width|max-width|height|min-height|max-height|margin|display|position|top|right|bottom|left|inset|float|clear|flex|grid|order|align-self|justify-self|place-self|overflow|contain|transform|translate|rotate|scale|z-index|zoom|content-visibility|container|resize)/;
function mirrored(box, message) {
    const chat = el('div', 'cd-mirror'), mes = el('div', 'cd-mes'), block = el('div', 'cd-mblock');
    box.classList.add('cd-mtext');
    mes.setAttribute('is_user', String(Boolean(message?.is_user)));
    mes.setAttribute('is_system', String(Boolean(message?.is_system)));
    if (message?.name) mes.setAttribute('ch_name', String(message.name));
    block.append(box); mes.append(block); chat.append(mes);
    return chat;
}
// Top-level split of a selector list / compound chain, ignoring commas and spaces inside () and [].
function topLevel(text, separator) {
    const parts = []; let depth = 0, quote = '', start = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
        if (c === '"' || c === '\'') quote = c;
        else if (c === '(' || c === '[') depth++;
        else if (c === ')' || c === ']') depth--;
        else if (!depth && separator.test(c)) { parts.push(text.slice(start, i)); start = i + 1; }
    }
    parts.push(text.slice(start));
    return parts;
}
function declarations(style, keep) {
    const out = [];
    for (let i = 0; i < style.length; i++) {
        const name = style[i], value = style.getPropertyValue(name);
        if (value && keep(name)) out.push(`${name}: ${value}${style.getPropertyPriority(name) ? ' !important' : ''}`);
    }
    return out.join('; ');
}
// 별지 is drawn outside the chat's own containers (#sheld and the like), so a rule that names one of them
// (#sheld #chat .mes_text q) would never apply to the mirrored body. Such steps are taken as met and
// dropped; steps about the page itself (html.some-theme, body.x) stay and keep deciding.
const MIRROR_ANY = /\.cd-(?:mirror|mes|mblock|mtext)(?![\w-])/;
function withoutChatContainers(selector) {
    const chat = document.getElementById('chat');
    if (!chat?.parentElement) return selector;
    // Compounds with the combinator that leads to each, split outside () [] and quotes.
    const steps = []; let depth = 0, quote = '', start = 0, lead = '';
    const push = end => { const compound = selector.slice(start, end).trim(); if (compound) { steps.push({ lead, compound }); lead = ''; } };
    for (let i = 0; i < selector.length; i++) {
        const c = selector[i];
        if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
        if (c === '"' || c === '\'') quote = c;
        else if (c === '(' || c === '[') depth++;
        else if (c === ')' || c === ']') depth--;
        else if (!depth && /[\s>+~]/.test(c)) { push(i); if (c.trim()) lead = c; start = i + 1; }
    }
    push(selector.length);
    const first = steps.findIndex(step => MIRROR_ANY.test(step.compound));
    if (first <= 0) return selector;
    let dropped = false, out = '';
    steps.forEach((step, i) => {
        if (i < first) {
            let hit = null;
            try { hit = chat.parentElement.closest(step.compound); } catch { /* not a plain compound: kept */ }
            if (hit && hit !== document.body && hit !== document.documentElement) { dropped = true; return; }
        }
        // After a dropped step, what follows hangs off the last kept step as a descendant.
        const join = dropped ? '' : step.lead; dropped = false;
        out += (out ? (join ? ' ' + join + ' ' : ' ') : '') + step.compound;
    });
    return out;
}
function mirrorStyle(selectorText, style) {
    if (!style?.length || !MIRROR_TOUCH.test(selectorText)) return [];
    const groups = { frame: [], text: [], inner: [] };
    for (const part of topLevel(selectorText, /,/)) {
        if (!MIRROR_TOUCH.test(part)) continue; // already applies inside 별지 as written
        const renamed = withoutChatContainers(MIRROR_NAMES.reduce((text, [from, to]) => text.replace(from, to), part.trim()));
        const subject = topLevel(renamed, /[\s>+~]/).filter(Boolean).pop() || '';
        // Pseudo-elements of the text box (ornaments, labels) come over whole.
        const box = subject.includes('.cd-mtext') && !subject.includes('::');
        groups[MIRROR_FRAME.test(subject) && !subject.includes('.cd-mtext') ? 'frame' : box ? 'text' : 'inner'].push(renamed);
    }
    const out = [];
    if (groups.inner.length) out.push(`${groups.inner.join(', ')} { ${style.cssText} }`);
    const text = groups.text.length && declarations(style, name => !LAYOUT_PROP.test(name));
    if (text) out.push(`${groups.text.join(', ')} { ${text} }`);
    // The message frames carry only variables, which the text inside inherits.
    const vars = groups.frame.length && declarations(style, name => name.startsWith('--'));
    if (vars) out.push(`${groups.frame.join(', ')} { ${vars} }`);
    return out;
}
// CSS nesting (`#chat { & .mes_text em { … } }`) is flattened into full selectors first.
function nestedSelector(parent, selectorText) {
    return topLevel(selectorText, /,/).map(part => part.includes('&') ? part.replaceAll('&', `:is(${parent})`) : `:is(${parent}) ${part.trim()}`).join(', ');
}
function mirrorRule(rule, parent = null) {
    if (rule instanceof CSSStyleRule) {
        const selector = parent ? nestedSelector(parent, rule.selectorText) : rule.selectorText;
        const out = mirrorStyle(selector, rule.style);
        for (const child of rule.cssRules || []) out.push(...[mirrorRule(child, selector)].flat());
        return out.filter(Boolean);
    }
    // Bare declarations inside a nested @media block belong to the enclosing selector.
    if (parent && rule.style && !rule.cssRules) return mirrorStyle(parent, rule.style);
    const inner = () => [...rule.cssRules].flatMap(child => mirrorRule(child, parent)).filter(Boolean).join('\n');
    if (rule instanceof CSSMediaRule) { const body = inner(); return body && `@media ${rule.conditionText} {\n${body}\n}`; }
    if (rule instanceof CSSSupportsRule) { const body = inner(); return body && `@supports ${rule.conditionText} {\n${body}\n}`; }
    if (globalThis.CSSLayerBlockRule && rule instanceof CSSLayerBlockRule) { const body = inner(); return body && `@layer ${rule.name} {\n${body}\n}`; }
    return [];
}
const OWN_STYLE = new URL('./style.css', import.meta.url).href;
const BASE_PROPS = ['color', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'text-shadow', 'text-align', 'text-indent', '-webkit-text-fill-color'];
// The page's sheets other than 별지's own and the <style> blocks inside chat messages (each archived
// body brings its own).
function pageSheets() {
    const sheets = [];
    for (const sheet of document.styleSheets) {
        if (sheet.href === OWN_STYLE || sheet.ownerNode?.closest?.('#chat, #sideleaf-dialog')) continue;
        try { sheets.push([sheet, sheet.cssRules]); } catch { /* cross-origin sheets cannot be read */ }
    }
    return sheets;
}
// The mirrored rules are kept between openings (switched off while 별지 is closed, so they cost the page
// nothing) and rebuilt only when the page's styles change, e.g. another theme.
let mirror = null;
// Reads only: everything is measured before 별지 adds anything to the page, so opening costs a
// single style recalculation of the (often large) SillyTavern page instead of several.
function measureChatStyles() {
    const chat = document.getElementById('chat');
    if (!chat) return null;
    // The text colour and font a message inherits from the page around the chat: read from a drawn
    // character message, or from a hidden sample message when the chat has none.
    let text = chat.querySelector('.mes[is_user="false"] .mes_text') || chat.querySelector('.mes .mes_text'), probe = null;
    if (!text) {
        probe = el('div', 'mes'); const block = el('div', 'mes_block'); text = el('div', 'mes_text');
        probe.setAttribute('is_user', 'false'); probe.setAttribute('aria-hidden', 'true'); probe.style.display = 'none';
        block.append(text); probe.append(block); chat.prepend(probe); // first, so `:last-child` rules stay put
    }
    // Themes that draw a bubble around each paragraph hang its tail on a text box as wide as the bubble.
    const clear = node => { const style = getComputedStyle(node); return style.backgroundImage === 'none' && /^(?:transparent|rgba\(.*,\s*0\))$/.test(style.backgroundColor); };
    const line = chat.querySelector('.mes[is_user="true"] .mes_text > p') || text.querySelector(':scope > p');
    const bubbles = Boolean(line) && !clear(line) && clear(line.parentElement);
    let base;
    try {
        const computed = getComputedStyle(text);
        // The fill colour follows the text colour unless a theme sets it apart. Copied as a fixed colour it would
        // be inherited by quotes and emphasis and paint them in the body colour, whatever colour they have.
        const fill = computed.getPropertyValue('-webkit-text-fill-color'), plain = fill === computed.getPropertyValue('color');
        base = `:where(#sideleaf-dialog) .cd-rich { ${BASE_PROPS.filter(prop => !(plain && prop === '-webkit-text-fill-color')).map(prop => `${prop}: ${computed.getPropertyValue(prop)}`).join('; ')} }`;
    } finally { probe?.remove(); }
    const sheets = pageSheets();
    const signature = `${sheets.length}|${sheets.reduce((sum, [, rules]) => sum + rules.length, 0)}|${document.getElementById('custom-style')?.textContent.length ?? ''}`;
    const rules = mirror?.signature === signature && mirror.style.isConnected ? null : sheets.flatMap(([, list]) => [...list].flatMap(rule => [mirrorRule(rule)].flat().filter(Boolean)));
    return { base, signature, rules, bubbles };
}
function applyChatStyles(measured) {
    if (!measured) return;
    dialog.classList.toggle('cd-bubbles', measured.bubbles);
    if (measured.rules) {
        mirror?.style.remove();
        const style = el('style'); style.id = 'sideleaf-chat-style'; document.head.append(style);
        style.sheet.insertRule(measured.base, 0);
        // Inserted rule by rule: one selector the browser rejects must not drop the rest.
        for (const text of measured.rules) {
            try { style.sheet.insertRule(text, style.sheet.cssRules.length); } catch { /* unsupported selector */ }
        }
        mirror = { signature: measured.signature, style };
    } else {
        mirror.style.sheet.deleteRule(0);
        mirror.style.sheet.insertRule(measured.base, 0);
    }
    mirror.style.disabled = false;
}

// Plain text, never parsed as HTML. Quoted passages are wrapped in <q> so they keep the theme's quote colour.
const QUOTED = /("[^"\n]+"|“[^”\n]+”|「[^」\n]+」|『[^』\n]+』)/;
function quotedText(text, message) {
    const node = el('div', 'cd-text cd-rich');
    text.split(QUOTED).forEach((part, i) => node.append(i % 2 ? el('q', '', part) : part));
    return mirrored(node, message);
}
function textBlock(text, message) {
    const box = el('div', 'cd-text-wrap');
    let shown = 0;
    const more = button('본문 더 보기', () => append(), 'cd-more');
    const append = () => {
        more.remove();
        box.append(quotedText(text.slice(shown, shown + 20000), message));
        shown += 20000;
        if (shown < text.length) box.append(more);
    };
    append();
    return box;
}

// ‹ 2/5 › over the body of an item archived with its swipes; nothing for an item without.
function swipePager(item, refresh) {
    const count = swipeCount(item);
    if (count < 2) return null;
    const at = swipeOf(item), pager = el('div', 'cd-swipes');
    const turn = step => { swipeChoice.set(item.key, at + step); searchTurned.delete(item.key); refresh(); };
    const previous = iconButton('left', '이전 스와이프', () => turn(-1)); previous.disabled = at <= 0;
    const next = iconButton('right', '다음 스와이프', () => turn(1)); next.disabled = at >= count - 1;
    const label = el('span', 'cd-swipe-count', `${at + 1}/${count}`); label.title = '스와이프';
    pager.append(previous, label, next);
    return pager;
}
function itemTools(item, versions, current, refresh, reading = false) {
    const tools = el('div', 'cd-tools');
    const locked = isLocked();
    if (versions.length > 1) tools.append(selectControl('layers', '읽을 본문 고르기', versions.map(v => [v.key, v.label]), current.key, value => { versionChoice.set(item.key, value); refresh(); }, 'cd-version'));
    tools.append(el('span', 'cd-spacer'));
    const go = otherChat(item) ? iconButton('open', target ? '이 채팅 열기' : `「${chatLabel(item.otherChat)}」 채팅 열기`, () => openOtherChat(item.otherChat)) : null;
    if (go) go.disabled = locked;
    if (!reading) tools.append(iconButton('book', '넓은 화면으로 읽기', () => showReader(item), '크게 읽기'));
    const copy = iconButton('copy', '지금 보이는 본문 복사', () => copyText(current.text));
    // The open chat's own archive, seen from another chat of the same bot, is changed over there.
    if (go && !item.kept && openElsewhere(shownBot(), item.otherChat)) { tools.append(copy, go); return tools; }
    // One editor for title and body (the title field sits above the body).
    const body = iconButton('pencil', `제목·${current.label} 고치기`, () => editItem(item, current));
    const remove = iconButton('trash', '별지에서 삭제', () => removeItem(item));
    remove.classList.add('cd-danger');
    body.disabled = remove.disabled = locked;
    tools.append(copy, body);
    if (go) tools.append(go);
    const drawer = currentDrawer();
    if (drawer.folders?.length && !item.kept && !go) {
        const folder = selectControl('folder', '폴더 옮기기', folderChoices(drawer), folderOf(drawer, item) || NO_FOLDER, value => {
            if (reader) readerReturn = item.key;
            commit('folder', {type:'move', ids:[item.key], folder:value === NO_FOLDER ? '' : value});
        }, '', true);
        folder.querySelector('select').disabled = locked; tools.append(folder);
    }
    tools.append(remove);
    return tools;
}

async function openOtherChat(name) {
    if (isLocked()) return;
    const ctx = context(), bot = shownBot(ctx);
    const text = target ? `「${bot.name}」 ${chatLabel(name)} 채팅으로 이동하시겠습니까?` : `「${chatLabel(name)}」 채팅으로 이동하시겠습니까?`;
    if (!await confirmed(text)) return;
    if (isGenerating()) { note(GENERATING_NOTE, true); return; }
    close(true);
    try {
        const now = context(), index = now.characters.findIndex(character => character.avatar === bot.avatar);
        if (index < 0) throw new Error('Bot not found');
        if (now.groupId != null || String(now.characterId) !== String(index)) await now.selectCharacterById(index);
        const at = context();
        if (at.groupId != null || at.characters[at.characterId]?.avatar !== bot.avatar) throw new Error('Bot not switched');
        if (String(context().chatId) !== name) await context().openCharacterChat(name);
    }
    catch (error) { globalThis.toastr?.error('채팅을 열지 못했습니다.', '별지'); console.error('[Sideleaf]', error); }
}

// Folder choices for selects; the empty value is reserved for the "move to…" prompt.
const NO_FOLDER = '\u0000none', NEW_FOLDER = '\u0000new';
function folderChoices(drawer) {
    return [[NO_FOLDER, '폴더 없음'], ...(drawer.folders || []).map(folder => [folder.id, folder.name])];
}
function chipButton(text, count, iconName, active, locked, choose) {
    const node = button(text, () => { if (active) return; choose(); page = 0; selected.clear(); expanded.clear(); render(); }, 'cd-chip');
    if (iconName) node.prepend(icon(iconName));
    node.append(el('span', 'cd-count', String(count)));
    node.setAttribute('aria-pressed', String(active)); node.disabled = locked;
    return node;
}
// Character view: one chip per chat that has an archive.
function chatBar(own, otherItems, locked) {
    const bar = el('div', 'cd-folders'); bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', '채팅');
    const chips = el('div', 'cd-chips');
    const chip = (key, text, count, iconName) => chipButton(text, count, iconName, chatView === key, locked, () => { chatView = key; });
    const counts = new Map();
    for (const item of otherItems) counts.set(item.otherChat, (counts.get(item.otherChat) || 0) + 1);
    if (target && chatView === target.chat && !counts.has(chatView)) counts.set(chatView, 0);
    chips.append(chip('all', '전체', own + otherItems.length));
    if (!target) chips.append(chip('this', '이 채팅', own, 'chat'));
    for (const [name, count] of counts) { const node = chip(name, shortChatLabel(name), count, 'chat'); node.title = name; chips.append(node); }
    bar.append(chips);
    return bar;
}
function folderBar(drawer, locked, extra) {
    const bar = el('div', 'cd-folders'); bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', '폴더');
    const counts = new Map();
    for (const item of drawer.items) { const key = folderOf(drawer, item); counts.set(key, (counts.get(key) || 0) + 1); }
    const chip = (key, text, count, iconName) => chipButton(text, count, iconName, folderView === key, locked, () => { folderView = key; });
    const chips = el('div', 'cd-chips');
    chips.append(chip('all', '전체', drawer.items.length + extra));
    for (const folder of drawer.folders) chips.append(chip(folder.id, folder.name, counts.get(folder.id) || 0, 'folder'));
    if (counts.get('')) chips.append(chip('', '폴더 없음', counts.get('')));
    const add = iconButton('plus', editMode && selected.size ? '새 폴더를 만들고 고른 항목을 넣기' : '새 폴더 만들기', () => folderEditor(null, editMode ? [...selected] : []));
    add.classList.add('cd-chip-add'); add.disabled = locked; chips.append(add);
    bar.append(chips);
    const active = drawer.folders.find(folder => folder.id === folderView);
    if (active) {
        const rename = iconButton('title', `「${active.name}」 이름 바꾸기`, () => folderEditor(active));
        const remove = iconButton('trash', `「${active.name}」 폴더 지우기 (안의 항목은 남습니다)`, () => removeFolder(active));
        rename.disabled = remove.disabled = locked; bar.append(rename, remove);
    }
    return bar;
}
function folderEditor(folder = null, ids = []) {
    if (busy || pending || dialog.querySelector('.cd-jump')) return;
    const shade = el('div', 'cd-shade'), popup = el('section', 'cd-jump cd-mini');
    popup.setAttribute('role', 'dialog'); popup.setAttribute('aria-label', folder ? '폴더 이름 바꾸기' : '새 폴더');
    const input = el('input', 'cd-input'); input.value = folder?.name || ''; input.maxLength = 40; input.placeholder = '폴더 이름 (예: 설정 정리, 외전)';
    input.setAttribute('aria-label', '폴더 이름');
    const dismiss = () => { shade.remove(); popup.remove(); };
    const save = () => {
        if (!input.value.trim()) { input.focus(); return; }
        dismiss();
        commit('folder', folder ? {type:'rename', id:folder.id, name:input.value} : {type:'create', name:input.value, ids});
    };
    shade.addEventListener('click', dismiss);
    input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); save(); }
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); }
    });
    const ok = iconButton('check', '저장 (Enter)', save, folder ? '바꾸기' : '만들기'); ok.classList.add('cd-primary');
    const actions = el('div', 'cd-mini-actions'); actions.append(button('취소', dismiss), ok);
    const hint = ids.length ? el('p', 'cd-hint', `고른 ${ids.length}개 항목을 새 폴더에 넣습니다.`) : null;
    popup.append(el('h3', 'cd-mini-title', folder ? '폴더 이름 바꾸기' : '새 폴더'), input, ...(hint ? [hint] : []), actions);
    dialog.append(shade, popup);
    input.focus(); input.select();
}
async function removeFolder(folder) {
    if (isLocked()) return;
    const text = `「${folder.name}」 폴더를 지울까요? 안에 있던 항목은 지워지지 않고 '폴더 없음'으로 옮겨집니다.`;
    if (!await confirmed(text)) return;
    folderView = 'all';
    commit('folder', {type:'remove', id:folder.id});
}

const confirmDelete = count => confirmed(`${count}개 항목을 별지에서 삭제할까요? 대화로 복원되지 않고 별지에서 사라집니다.`);
// One item with swipes: the swipe being read, or the whole item, as SillyTavern asks for a message.
async function removeItem(item) {
    const count = swipeCount(item), ctx = context();
    if (count < 2 || !canAsk(ctx)) return removeItems([item.key]);
    if (isLocked()) return;
    const at = swipeOf(item);
    const answer = await ctx.callGenericPopup(`삭제할까요? (스와이프 ${at + 1}/${count})`, ctx.POPUP_TYPE.CONFIRM, '', { okButton: '전체 삭제', cancelButton: '취소', customButtons: [{ text: '이 스와이프만', result: 2 }] });
    if (isLocked() || swipeOf(item) !== at) return;
    if (answer === 2) {
        if (reader) readerReturn = item.key;
        commit('swipe', { id: item.key, swipe: at });
    } else if (answer === 1 || answer === true) {
        if (reader) { reader = false; readerKey = null; }
        commit('delete', { ids: [item.key] });
    }
}
async function removeItems(ids) {
    if (isLocked() || !ids.length || !(await confirmDelete(ids.length))) return;
    if (reader) { reader = false; readerKey = null; }
    commit('delete', {ids});
}

// The open chat's own item among those of another chat.
const fixedItem = item => Boolean(item.otherChat && !item.kept && openElsewhere(shownBot(), item.otherChat));
function row(item) {
    const archive = view === 'archive';
    const selecting = !archive || editMode;
    const open = expanded.has(item.key);
    const locked = isLocked();
    const card = el('article', 'cd-card');
    card.classList.toggle('cd-open', open);
    const versions = versionsOf(item);
    const current = chosenVersion(item, versions);
    const toggle = () => {
        if (expanded.has(item.key)) expanded.delete(item.key); else expanded.add(item.key);
        const next = row(item); card.replaceWith(next);
        (next.querySelector('.cd-expand') || next.querySelector('.cd-card-head'))?.focus({preventScroll:true});
    };

    const head = el(selecting ? 'label' : 'div', 'cd-card-head');
    if (selecting) {
        const check = el('input', 'cd-check'); check.type = 'checkbox'; check.checked = selected.has(item.key); check.disabled = locked || archive && fixedItem(item);
        check.setAttribute('aria-label', `메시지 ${numberLabel(item)} 선택`);
        check.addEventListener('change', () => { if (check.checked) selected.add(item.key); else selected.delete(item.key); updateSelection(); });
        head.append(check);
    } else {
        head.tabIndex = 0; head.setAttribute('role', 'button'); head.setAttribute('aria-expanded', String(open));
        head.addEventListener('click', toggle);
        head.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(); } });
    }
    const main = el('div', 'cd-card-main');
    const name = speaker(item.message);
    if (archive) {
        // Untitled items show the opening text once, as a two-line title, instead of repeating it below.
        main.append(el('strong', `cd-card-title${item.title ? '' : ' cd-untitled'}`, itemTitle(item, titleText(item, current), 200)));
        const meta = [name, numberLabel(item), new Date(item.archivedAt).toLocaleDateString()].filter(Boolean);
        if (versions.length > 1) meta.push(current.label);
        const line = el('span', 'cd-card-meta');
        const folderName = !otherChat(item) && folderView === 'all' && currentDrawer().folders?.find(folder => folder.id === item.folder)?.name;
        // Names sit in their own span so a long one is cut short with "…" (full name on hover).
        if (folderName) { const tag = el('span', 'cd-folder-tag'); tag.append(icon('folder'), el('span', 'cd-tag-text', folderName)); tag.title = folderName; line.append(tag); }
        if (otherChat(item)) { const tag = el('span', 'cd-folder-tag'); tag.append(icon('chat'), el('span', 'cd-tag-text', shortChatLabel(item.otherChat))); tag.title = item.otherChat; line.append(tag); }
        if (item.kept) { const tag = el('span', 'cd-folder-tag'); tag.append(icon('bolt'), 'QR'); line.prepend(tag); }
        line.append(meta.join(' · '));
        main.append(line);
    } else {
        const line = el('span', 'cd-card-title'); line.append(el('strong', '', name), el('span', 'cd-number', numberLabel(item)));
        main.append(line);
    }
    if (!open && !(archive && !item.title)) main.append(el('p', 'cd-snippet', preview({ mes: current.text }, 220)));
    head.append(main);
    if (!selecting) head.append(icon(open ? 'up' : 'down'));
    card.append(head);

    if (selecting) {
        const side = el('div', 'cd-card-side');
        const expand = iconButton(open ? 'up' : 'down', open ? '접기' : '본문 펼치기', toggle); expand.classList.add('cd-expand');
        expand.setAttribute('aria-expanded', String(open)); side.append(expand);
        if (archive && !target) {
            card.dataset.key = item.key;
            const grip = iconButton('grip', '끌어서 순서 변경 · 누르면 위치 지정', () => { if (!grip.dataset.dragged) moveEditor(item); delete grip.dataset.dragged; }); grip.classList.add('cd-grip');
            grip.disabled = locked; grip.draggable = !locked;
            // Mouse: the browser's own drag and drop.
            grip.addEventListener('dragstart', event => { event.dataTransfer.setData('text/x-sideleaf', item.key); event.dataTransfer.effectAllowed = 'move'; card.classList.add('cd-dragging'); });
            grip.addEventListener('dragend', () => card.classList.remove('cd-dragging'));
            card.addEventListener('dragover', event => { if (event.dataTransfer.types.includes('text/x-sideleaf')) { event.preventDefault(); card.classList.add('cd-drop-target'); } });
            card.addEventListener('dragleave', () => card.classList.remove('cd-drop-target'));
            card.addEventListener('drop', event => {
                event.preventDefault(); card.classList.remove('cd-drop-target');
                dropOn(event.dataTransfer.getData('text/x-sideleaf'), item.key);
            });
            // Touch and pen: browsers start no drag from a finger, so the finger is followed directly.
            grip.addEventListener('pointerdown', event => { if (event.pointerType !== 'mouse' && !grip.disabled) touchDrag(event, grip, card, item.key); });
            side.append(grip);
        }
        card.append(side);
    }
    if (open) {
        const body = el('div', 'cd-card-body');
        const redraw = () => { const next = row(item); card.replaceWith(next); };
        if (archive) body.append(itemTools(item, versions, current, redraw), swipePager(item, redraw) ?? '');
        body.append(contentBlock(item, current));
        card.append(body);
    }
    return card;
}

// Dropping on a card puts the dragged item in that card's place: above it when moving up, below when moving down.
function dropOn(from, to) {
    const ids = archiveItems().map(x => x.key);
    if (!from || from === to || !ids.includes(from) || !ids.includes(to)) return;
    const down = ids.indexOf(from) < ids.indexOf(to);
    ids.splice(ids.indexOf(from), 1);
    ids.splice(ids.indexOf(to) + (down ? 1 : 0), 0, from);
    commit('order', {order:ids});
}
function touchDrag(start, grip, card, key) {
    start.preventDefault();
    const list = card.closest('.cd-list');
    let target = null, moved = false, scroll = 0, timer = null, lastY = start.clientY;
    const mark = next => { if (target !== next) { target?.classList.remove('cd-drop-target'); target = next; target?.classList.add('cd-drop-target'); } };
    const pick = (x, y) => {
        const under = document.elementFromPoint(x, y)?.closest('.cd-card');
        mark(under && under !== card && under.dataset.key && list.contains(under) ? under : null);
    };
    // Near the top or bottom edge the list scrolls by itself, so far items can be reached.
    const edgeScroll = () => {
        if (!scroll) { clearInterval(timer); timer = null; return; }
        list.scrollTop += scroll; pick(start.clientX, lastY);
    };
    const move = event => {
        if (event.pointerId !== start.pointerId) return;
        if (!moved && Math.abs(event.clientY - start.clientY) < 6) return;
        if (!moved) { moved = true; card.classList.add('cd-dragging'); }
        event.preventDefault();
        lastY = event.clientY; pick(event.clientX, event.clientY);
        const box = list.getBoundingClientRect();
        scroll = event.clientY < box.top + 48 ? -10 : event.clientY > box.bottom - 48 ? 10 : 0;
        if (scroll && !timer) timer = setInterval(edgeScroll, 16);
    };
    const end = event => {
        if (event.pointerId !== start.pointerId) return;
        document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', end); document.removeEventListener('pointercancel', end);
        clearInterval(timer); card.classList.remove('cd-dragging');
        const dropTarget = target; mark(null);
        if (!moved) return; // a plain tap still opens "move to position"
        grip.dataset.dragged = '1'; setTimeout(() => delete grip.dataset.dragged, 400);
        if (event.type === 'pointerup' && dropTarget) dropOn(key, dropTarget.dataset.key);
    };
    document.addEventListener('pointermove', move, {passive: false});
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
}

async function copyText(text) {
    try {
        if (navigator.clipboard && globalThis.isSecureContext) await navigator.clipboard.writeText(text);
        else {
            const area = el('textarea'); area.value = text; area.className = 'cd-clipboard'; dialog.append(area); area.select();
            const copied = document.execCommand('copy'); area.remove(); if (!copied) throw new Error('복사 권한을 확인해주세요.');
        }
        note('지금 보이는 본문을 복사했습니다.');
    } catch (error) { note(error.message || '복사하지 못했습니다.', true); }
}

function formScreen(heading, fields, cancel, onSave) {
    dialog.classList.remove('cd-reading');
    const bar = el('header', 'cd-header');
    const left = el('div', 'cd-brand'); left.append(iconButton('back', '취소하고 돌아가기', cancel), el('h2', '', heading));
    bar.append(left);
    const form = el('div', 'cd-form'); form.append(...fields);
    form.addEventListener('keydown', event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); onSave(); } });
    const footer = el('footer', 'cd-footer');
    const save = iconButton('check', '저장 (Ctrl+Enter)', onSave, '저장'); save.classList.add('cd-primary');
    footer.append(el('span', 'cd-spacer'), button('취소', cancel), save);
    const status = statusLine();
    show(bar, form, footer, status);
}

// One editor for the title and the version being read (original, translation, ...). The body is
// replaced in place and then marked "(수정)".
function editItem(item, version) {
    if (busy || pending) return;
    editing = item.key;
    clearTimeout(searchTimer);
    const wasReader = reader;
    if (wasReader) readerReturn = item.key;
    reader = false;
    const titleLabel = el('label', 'cd-field'); titleLabel.append(el('span', 'cd-field-label', '제목'));
    const title = el('input', 'cd-input'); title.value = item.title || ''; title.maxLength = 160; title.placeholder = '비워두면 본문 앞부분을 제목으로 씁니다';
    titleLabel.append(title);
    // The editor shows the stored text with its markup, so saving keeps formatting intact.
    const body = el('textarea', 'cd-editor'); body.value = version.raw;
    const bodyLabel = el('label', 'cd-field cd-field-grow'); bodyLabel.append(el('span', 'cd-field-label', `${version.label.replace(/\(수정\)$/, '')} 고치기`), body);
    const hint = version.key === 'original'
        ? item.kept || otherChat(item) ? '원문을 바로 고칩니다.' : '원문을 바로 고칩니다. 대화로 복원하면 고친 내용이 돌아갑니다.'
        : '지금 보고 있는 본문을 바로 고칩니다.';
    const cancel = () => { editing = null; readerReturn = null; if (wasReader) showReader(item); else render(); };
    const save = () => {
        const change = body.value === version.raw ? undefined : {key:version.key, text:body.value, swipe:swipeOf(item)};
        if (title.value.trim() === (item.title || '') && !change) { cancel(); return; }
        commit('edit', {id:item.key, title:title.value, change});
    };
    formScreen('제목·본문 수정', [titleLabel, bodyLabel, el('p', 'cd-hint', hint)], cancel, save);
    body.focus();
}

function exitReader() {
    reader = false; readerKey = null; dialog.classList.remove('cd-reading'); render();
}

// Large reading: one item at a time (paging), or every item one after another in one scroll.
const readMode = () => prefs.get('sideleaf.readMode') === 'scroll' ? 'scroll' : 'page';
// The read-mode toggle leads the right-hand group of the reader's tools.
function withReadMode(tools, item) {
    const spacer = tools.querySelector(':scope > .cd-spacer');
    if (spacer) spacer.after(readModeButton(item)); else tools.prepend(readModeButton(item));
    return tools;
}

function readModeButton(item) {
    const scroll = readMode() === 'scroll';
    const toggle = iconButton(scroll ? 'pages' : 'scroll', scroll ? '한 장씩 넘겨보기' : '스크롤로 이어보기', () => {
        prefs.set('sideleaf.readMode', scroll ? 'page' : 'scroll');
        showReader(readerItems.find(x => x.key === readerKey) || item);
    });
    return toggle;
}
const pageMeta = (item, version) => [speaker(item.message), numberLabel(item), new Date(item.archivedAt).toLocaleDateString(), version.label].filter(Boolean).join(' · ');
function prepareReader(item) {
    clearTimeout(searchTimer); stopWatching();
    const revision = currentDrawer().revision;
    // Rebuild whenever the item is missing too, so paging never shows "0 / 0".
    if (!reader || readerRevision !== revision || !readerItems.some(x => x.key === item.key)) {
        readerItems = scopedItems().filter(matchesSearch);
        if (!readerItems.some(x => x.key === item.key)) readerItems = archiveItems();
        if (!readerItems.some(x => x.key === item.key)) readerItems = [item];
        readerRevision = revision;
    }
}
function showReader(item) {
    if (readMode() === 'scroll') { showScrollReader(item); return; }
    prepareReader(item);
    reader = true;
    readerKey = item.key;
    dialog.classList.add('cd-reading');
    const index = readerItems.findIndex(x=>x.key===item.key);
    const versions = versionsOf(item);
    const current = chosenVersion(item, versions);
    const bar = el('header', 'cd-reader-bar');
    const back = iconButton('back', '목록으로 (Esc)', exitReader, '목록');
    // Built twice: in the top bar on wide screens, and in a bottom bar within thumb reach on phones (CSS picks one).
    const makeNav = () => {
        const nav = el('div', 'cd-reader-nav');
        const previous = iconButton('left', '이전 메시지 (←)', () => stepReader(-1)); previous.disabled = index <= 0;
        const jump = button(`${index+1} / ${readerItems.length}`, showReaderList, 'cd-reader-count'); jump.prepend(icon('list')); jump.title = '목록에서 골라 이동';
        const next = iconButton('right', '다음 메시지 (→)', () => stepReader(1)); next.disabled = index >= readerItems.length-1;
        nav.append(previous, jump, next);
        return nav;
    };
    const foot = el('footer', 'cd-reader-foot'); foot.append(makeNav());
    bar.append(back, makeNav(), withReadMode(itemTools(item, versions, current, () => showReader(item), true), item));
    const content = el('div', 'cd-reading-content');
    const sheet = el('article', 'cd-page');
    sheet.append(el('h1', 'cd-page-title', itemTitle(item, titleText(item, current))), el('p', 'cd-page-meta', pageMeta(item, current)), swipePager(item, () => showReader(item)) ?? '', contentBlock(item, current));
    content.append(sheet);
    const controls = 'button,select,input,textarea';
    // Horizontal touch swipes page through items; vertical scrolling stays native.
    let touch = null;
    content.addEventListener('pointerdown', event => {
        if (event.pointerType === 'touch' && !event.target.closest(controls)) touch = { x: event.clientX, y: event.clientY };
    });
    content.addEventListener('pointercancel', () => { touch = null; });
    content.addEventListener('pointerup', event => {
        if (!touch) return;
        const dx = event.clientX - touch.x, dy = event.clientY - touch.y;
        touch = null;
        if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.5) stepReader(dx < 0 ? 1 : -1);
    });
    content.tabIndex = 0;
    content.addEventListener('keydown', event => {
        if (event.target.closest(controls) || (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft')) return;
        event.preventDefault();
        stepReader(event.key === 'ArrowRight' ? 1 : -1);
    });
    const status = statusLine();
    show(bar, content, foot, status); content.scrollTop = 0;
    content.focus({preventScroll:true});
}

function showScrollReader(item) {
    prepareReader(item);
    reader = true; readerKey = item.key;
    dialog.classList.add('cd-reading');
    const content = el('div', 'cd-reading-content cd-scrolling');
    const sheets = new Map();
    const fill = key => {
        const entry = sheets.get(key);
        if (!entry || entry.filled) return;
        entry.filled = true;
        const current = chosenVersion(entry.item, versionsOf(entry.item));
        entry.body.replaceWith(entry.body = contentBlock(entry.item, current));
    };
    // One page of items at a time; the counter still counts across all of them.
    const at = readerItems.findIndex(x => x.key === item.key), pageNo = Math.floor(Math.max(at, 0) / PAGE_SIZE);
    const pageCount = Math.ceil(readerItems.length / PAGE_SIZE);
    const pageItems = readerItems.slice(pageNo * PAGE_SIZE, (pageNo + 1) * PAGE_SIZE);
    for (const it of pageItems) {
        if (sheets.size) content.append(el('hr', 'cd-page-divider'));
        const current = chosenVersion(it, versionsOf(it));
        const sheet = el('article', 'cd-page'); sheet.dataset.key = it.key;
        const body = el('div', 'cd-page-pending');
        sheet.append(el('h1', 'cd-page-title', itemTitle(it, titleText(it, current))), el('p', 'cd-page-meta', pageMeta(it, current)), swipePager(it, () => redraw(it)) ?? '', body);
        content.append(sheet); sheets.set(it.key, { item: it, sheet, body, filled: false });
    }
    // Bodies are drawn as they come near the screen, so a long archive opens at once.
    readerWatch = new IntersectionObserver(entries => entries.forEach(e => { if (e.isIntersecting) fill(e.target.dataset.key); }), { root: content, rootMargin: '1200px 0px' });
    sheets.forEach(({ sheet }) => readerWatch.observe(sheet));
    const bar = el('header', 'cd-reader-bar');
    const back = iconButton('back', '목록으로 (Esc)', exitReader, '목록');
    const navs = [];
    const makeNav = () => {
        const nav = el('div', 'cd-reader-nav');
        const previous = iconButton('left', '이전 메시지', () => goTo(-1));
        const jump = button('', showReaderList, 'cd-reader-count'); jump.title = '목록에서 골라 이동';
        const next = iconButton('right', '다음 메시지', () => goTo(1));
        nav.append(previous, jump, next); navs.push({ previous, jump, next });
        return nav;
    };
    const tools = el('div', 'cd-tools-slot');
    const setCurrent = key => {
        const index = readerItems.findIndex(x => x.key === key), it = readerItems[index];
        if (!it) return;
        readerKey = key;
        for (const nav of navs) {
            nav.jump.replaceChildren(icon('list'), el('span', '', `${index + 1} / ${readerItems.length}`));
            nav.previous.disabled = index <= 0; nav.next.disabled = index >= readerItems.length - 1;
        }
        const versions = versionsOf(it), current = chosenVersion(it, versions);
        tools.replaceChildren(withReadMode(itemTools(it, versions, current, () => redraw(it), true), it));
    };
    // Another version or swipe of an item: redraw just its sheet.
    const redraw = it => {
        const entry = sheets.get(it.key), now = chosenVersion(it, versionsOf(it));
        entry.filled = true; entry.body.replaceWith(entry.body = contentBlock(it, now));
        entry.sheet.querySelector('.cd-page-title').textContent = itemTitle(it, titleText(it, now));
        entry.sheet.querySelector('.cd-page-meta').textContent = pageMeta(it, now);
        entry.sheet.querySelector('.cd-swipes')?.replaceWith(swipePager(it, () => redraw(it)));
        setCurrent(it.key);
    };
    // A chosen item stays current until the reader scrolls by hand: images and screens still loading above it
    // shift the page, and the last items are too short to reach the top.
    let pinned = false;
    // Changes first, then the scroll: one layout of the page instead of two.
    const scrollTo = key => { fill(key); pinned = true; setCurrent(key); sheets.get(key)?.sheet.scrollIntoView({ block: 'start' }); };
    for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) content.addEventListener(type, () => { pinned = false; }, { passive: true });
    const goTo = step => {
        const index = readerItems.findIndex(x => x.key === readerKey), next = readerItems[index + step];
        if (!next) return;
        if (sheets.has(next.key)) scrollTo(next.key); else showScrollReader(next); // the next page
    };
    // The item at the top of the screen is the current one (for the counter and the tools).
    let scrollTimer;
    content.addEventListener('scroll', () => {
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
            if (pinned) return;
            const top = content.getBoundingClientRect().top + 40;
            const at = [...sheets.values()].find(({ sheet }) => sheet.getBoundingClientRect().bottom > top);
            if (at && at.item.key !== readerKey) setCurrent(at.item.key);
        }, 80);
    });
    content.tabIndex = 0;
    content.addEventListener('keydown', event => {
        if (event.target.closest('button,select,input,textarea') || (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft')) return;
        event.preventDefault(); goTo(event.key === 'ArrowRight' ? 1 : -1);
    });
    const foot = el('footer', 'cd-reader-foot'); foot.append(makeNav());
    bar.append(back, makeNav(), tools);
    show(bar, content, foot, statusLine());
    if (pageCount > 1) {
        const pager = el('div', 'cd-pagination cd-scroll-pages');
        const after = Math.min(PAGE_SIZE, readerItems.length - (pageNo + 1) * PAGE_SIZE);
        if (pageNo > 0) pager.append(iconButton('up', '앞의 항목 이어보기', () => showScrollReader(readerItems[(pageNo - 1) * PAGE_SIZE]), `이전 ${PAGE_SIZE}개`));
        if (after > 0) pager.append(iconButton('down', '다음 항목 이어보기', () => showScrollReader(readerItems[(pageNo + 1) * PAGE_SIZE]), `다음 ${after}개`));
        content.append(pager);
    }
    content.scrollReader = (key, turned) => { if (sheets.has(key)) { if (turned) redraw(sheets.get(key).item); scrollTo(key); } else { const it = readerItems.find(x => x.key === key); if (it) showScrollReader(it); } };
    scrollTo(item.key);
    content.focus({ preventScroll: true });
}

function stepReader(direction) {
    const index = readerItems.findIndex(x => x.key === readerKey), next = readerItems[index + direction];
    if (!next) return;
    showReader(next);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    dialog.querySelector('.cd-page').animate([{opacity:.3, transform:`translateX(${direction * 28}px)`}, {opacity:1, transform:'translateX(0)'}], {duration:160, easing:'ease-out'});
}

function showReaderList() {
    if (dialog.querySelector('.cd-jump')) return;
    const popup = el('section', 'cd-jump'); popup.setAttribute('role', 'dialog'); popup.tabIndex = -1; popup.setAttribute('aria-label', '메시지 목록');
    const shade = el('div', 'cd-shade');
    const dismiss = () => { shade.remove(); popup.remove(); dialog.querySelector('.cd-reading-content')?.focus(); };
    shade.addEventListener('click', dismiss);
    popup.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); } });
    const field = el('label', 'cd-search-field'); field.append(icon('search'));
    const input = el('input', 'cd-search'); input.type = 'search'; input.placeholder = '목록에서 찾기'; input.setAttribute('aria-label', '목록에서 찾기');
    let scope = 'all';
    field.append(input, searchScopeControl(false, scope, value => { scope = value; offset = 0; draw(); }));
    const list = el('div', 'cd-jump-items');
    // Page buttons sit under the list, outside its scroll, so long titles never push them out of view.
    const pager = el('div', 'cd-jump-pager');
    let offset = 0, perPage = PAGE_SIZE;
    const entry = item => {
        const node = button('', () => {
            const scroller = dialog.querySelector('.cd-scrolling');
            const match = matchingSwipe(item, input.value, scope);
            if (match !== null) swipeChoice.set(item.key, match);
            // Close, jump, then focus: the page is laid out once (focusing first would restyle it twice, and
            // blurring the search field first runs the page's own blur handlers).
            if (scroller?.scrollReader) { shade.remove(); popup.remove(); scroller.scrollReader(item.key, match !== null); scroller.focus({ preventScroll: true }); } else showReader(item);
        }, 'cd-jump-item');
        const text = titleText(item, chosenVersion(item, versionsOf(item)));
        node.append(el('strong', '', itemTitle(item, text)), el('span', 'cd-card-meta', [speaker(item.message), numberLabel(item)].filter(Boolean).join(' · ')));
        if (item.key === readerKey) node.setAttribute('aria-current', 'true');
        return node;
    };
    const draw = () => {
        const found = readerItems.filter(item => matchesQuery(item, input.value, scope));
        list.replaceChildren(...found.slice(offset, offset + perPage).map(entry)); list.scrollTop = 0;
        if (!found.length) list.append(el('p', 'cd-hint', '찾는 항목이 없습니다.'));
        pager.replaceChildren();
        if (found.length <= perPage) return;
        const pages = el('div', 'cd-pagination');
        const previous = iconButton('left', '목록 이전 페이지', () => { offset -= perPage; draw(); }); previous.disabled = offset === 0;
        const next = iconButton('right', '목록 다음 페이지', () => { offset += perPage; draw(); }); next.disabled = offset + perPage >= found.length;
        pages.append(previous, el('span', 'cd-page-count', `${offset / perPage + 1} / ${Math.ceil(found.length / perPage)}`), next);
        pager.append(pages);
    };
    let timer;
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { offset = 0; draw(); }, 150); });
    const head = el('div', 'cd-jump-head'); head.append(field, iconButton('close', '목록 닫기', dismiss));
    // A page fits the screen without scrolling. The fit is measured once per screen height (at full popup
    // height); read before anything changes, the height costs no extra restyle of the page.
    const height = dialog.clientHeight, fitted = listFit?.height === height;
    if (fitted) perPage = listFit.perPage; else popup.classList.add('cd-measuring');
    const at = Math.max(0, readerItems.findIndex(x => x.key === readerKey));
    offset = Math.floor(at / perPage) * perPage;
    popup.append(head, list, pager); dialog.append(shade, popup); draw();
    if (!fitted) {
        const shown = [...list.querySelectorAll('.cd-jump-item')];
        if (shown.length) {
            const each = shown.reduce((sum, node) => sum + node.offsetHeight + 4, 0) / shown.length;
            const room = list.clientHeight - (pager.childElementCount ? 0 : 48); // room for page buttons once they appear
            perPage = Math.max(3, Math.floor(room / each)); listFit = { height, perPage };
            offset = Math.floor(at / perPage) * perPage; draw();
        }
        popup.classList.remove('cd-measuring');
    }
    // Typing devices start in the search field; on touch screens that would raise the keyboard over the list.
    if (matchMedia('(pointer: coarse)').matches) popup.focus(); else input.focus();
}
let listFit = null;

// ---- Picking a bot, and the QR space ----
let botsFrom = 'archive', botSearch = '', botsShown = 60, counting = null;
const botChats = new Map();
function avatarOf(bot) {
    const image = el('img', 'cd-avatar'); image.alt = ''; image.loading = 'lazy';
    image.src = context().getThumbnailUrl?.('avatar', bot.avatar) ?? `/thumbnail?type=avatar&file=${encodeURIComponent(bot.avatar)}`;
    return image;
}
// Everything 별지 shows goes through here: the QR space's frame stays in place, and in the page, throughout.
function show(...nodes) {
    const host = space?.host, stay = nodes.find(node => node.parentNode === dialog);
    const away = !(view === 'qr' && !editing && !reader && dialog.open !== false && space?.showing(shownBot()));
    if (host && away && !host.classList.contains('cd-parked')) space.park(true);
    for (const node of [...dialog.childNodes]) if (node !== host && node !== stay && node !== sheet?.shade && node !== sheet?.box) node.remove();
    if (host && host.parentNode !== dialog) dialog.prepend(host);
    if (host) {
        host.classList.toggle('cd-parked', away);
    }
    // A node still in place keeps its focus (and the phone's keyboard); the rest goes around it.
    if (stay) { const at = nodes.indexOf(stay); stay.before(...nodes.slice(0, at)); stay.after(...nodes.slice(at + 1)); }
    else dialog.append(...nodes);
    if (host && !away) space.park(false);
}
function fillTabs(tabs, ctx, total, locked) {
    for (const [key, label, name] of [['archive', '보관함', 'star'], ['select', '보관하기', 'all'], ['qr', 'QR', 'bolt']]) {
        if (key === 'qr' && !settings().qrSpace) continue;
        const tab = button(label, () => {
            if (view === key) return;
            view = key; page = 0; search = ''; turnToMatches(); editMode = false; selected.clear(); expanded.clear();
            if (key !== 'select') prefs.set('sideleaf.qr', key === 'qr' ? '1' : '');
            render();
        }, 'cd-tab');
        tab.prepend(icon(name));
        if (key === 'archive' && total !== null) tab.append(el('span', 'cd-count', String(total)));
        tab.setAttribute('aria-pressed', String(view === key)); tab.disabled = locked || key === 'select' && Boolean(target);
        tabs.append(tab);
    }
    return tabs;
}
function choose(bot, picked = false) {
    const own = currentBot();
    target = bot && targetKey(bot) !== targetKey(own) ? bot : null;
    page = 0; search = ''; chatView = picked && target ? target.chat : 'all'; folderView = 'all'; editMode = false;
    selected.clear(); expanded.clear(); versionChoice.clear(); swipeChoice.clear(); searchTurned.clear();
    if (view === 'bots') view = botsFrom;
    if (others?.key !== othersKey()) others = null;
    render();
}
async function chatsOf(bot, metadata = false) {
    const response = await fetch('/api/characters/chats', { method: 'POST', headers: context().getRequestHeaders(), body: JSON.stringify({ avatar_url: bot.avatar, metadata }) });
    if (!response.ok) throw new Error('채팅 목록을 읽지 못했습니다.');
    return Object.values(await response.json() || {}).filter(entry => entry?.file_name)
        .map(entry => ({ name: String(entry.file_name).replace(/\.jsonl$/, ''), at: chatTime(entry.last_mes), text: entry.mes, count: Number.isFinite(Number(entry.chat_items)) ? Number(entry.chat_items) : null, metadata: entry.chat_metadata }))
        .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
}
// Counting reads every bot's list of chats once, so it runs only when asked for.
async function countAll() {
    if (counting) { counting = null; render(); return; }
    const mine = counting = { done: 0, total: 0 }, bots = [...context().characters], found = {};
    mine.total = bots.length; render();
    const worker = async () => {
        while (bots.length && counting === mine) {
            const bot = bots.shift();
            try {
                const chats = await chatsOf(bot, true);
                if (chats.length && chats.every(chat => chat.metadata === undefined)) throw new Error('No metadata');
                const results = await keptResults.load(bot.avatar);
                found[bot.avatar] = results.length + chats.reduce((sum, chat) => sum + storedCount({ chatMetadata: chat.metadata }), 0);
            } catch (error) { console.warn('[Sideleaf] Could not count', bot.name, error); }
            mine.done++;
            const label = dialog?.querySelector('.cd-count-all span'); if (label) label.textContent = `${mine.done}/${mine.total}`;
        }
    };
    await Promise.all(Array.from({ length: 3 }, worker));
    setCounts(found);
    if (counting === mine) { counting = null; if (view === 'bots' && dialog && !editing && !reader) refreshBots?.(); }
}
// ---- A sheet over 별지: a bot's chats, or the QR notes ----
// It stays while what is under it is drawn again (see show()).
// With `near`, a small box by that button instead, over an undimmed page.
let sheet = null; // { shade, box, back, stop }
function closeSheet() { sheet?.stop?.abort(); sheet?.shade.remove(); sheet?.box.remove(); sheet = null; }
// `back` is what Esc and a tap outside do; without one they close the sheet.
function fillSheet(label, head, body, back = null, near = null) {
    if (!sheet) {
        sheet = { shade: el('div', 'cd-shade cd-sheet-shade'), box: el('section', 'cd-sheet') };
        sheet.box.tabIndex = -1; sheet.box.setAttribute('role', 'dialog');
        sheet.shade.addEventListener('click', () => (sheet?.back ?? closeSheet)());
        if (near) {
            const at = near.getBoundingClientRect(), all = dialog.getBoundingClientRect(), under = at.top - all.top < all.height / 2;
            sheet.shade.classList.add('cd-box-shade'); sheet.box.classList.add('cd-box', under ? 'cd-box-under' : 'cd-box-over');
            sheet.box.style.setProperty('--sl-box-at', `${Math.round(under ? at.bottom - all.top : all.bottom - at.top) + 8}px`);
        }
        dialog.append(sheet.shade, sheet.box);
        sheet.box.focus({ preventScroll: true });
    }
    sheet.back = back; sheet.box.setAttribute('aria-label', label);
    const bar = el('div', 'cd-sheet-head'), list = el('div', 'cd-sheet-body');
    bar.append(...head); list.append(...body); sheet.box.replaceChildren(bar, list);
}

let botGroup = 'all', refreshBots = null, picking = null;
const KEPT_BOTS = 'kept', FAVORITE_BOTS = 'fav';
const favoriteBot = bot => bot.fav === true || bot.fav === 'true' || bot.data?.extensions?.fav === true || bot.data?.extensions?.fav === 'true';
// All, favourites, bots with something kept, then the tags in use.
function botGroups(ctx, bots) {
    const used = new Map();
    for (const bot of bots) for (const tag of ctx.tagMap?.[bot.avatar] ?? []) used.set(tag, (used.get(tag) ?? 0) + 1);
    const tags = (ctx.tags ?? []).filter(tag => used.has(tag.id)).sort((a, b) => used.get(b.id) - used.get(a.id)).slice(0, 12);
    return [['all', '전체'], ...(bots.some(favoriteBot) ? [[FAVORITE_BOTS, '즐겨찾기']] : []), [KEPT_BOTS, '보관한 봇'], ...tags.map(tag => [`tag:${tag.id}`, tag.name])];
}
function renderBots() {
    const ctx = context(), own = currentBot(ctx), shown = shownBot(ctx); let counts = keptCounts();
    const bar = el('header', 'cd-header'), left = el('div', 'cd-brand');
    left.append(iconButton('back', '돌아가기', () => { view = botsFrom; render(); }), el('h2', '', '봇 고르기')); bar.append(left);
    const controls = el('div', 'cd-controls'), line = el('div', 'cd-toolbar'), field = el('label', 'cd-search-field'), input = el('input', 'cd-search');
    input.type = 'search'; input.placeholder = '봇 검색'; input.value = botSearch; input.setAttribute('aria-label', '봇 검색'); field.append(icon('search'), input);
    const sorted = prefs.get('sideleaf.botSort') === 'name' ? 'name' : 'recent';
    line.append(field, selectControl('sort', '정렬', [['recent', '최근순'], ['name', '이름순']], sorted, value => { prefs.set('sideleaf.botSort', value); render(); }));
    const all = ctx.characters.filter(bot => bot?.avatar), groups = botGroups(ctx, all), chips = el('div', 'cd-bot-groups');
    if (!groups.some(([key]) => key === botGroup)) botGroup = 'all';
    controls.append(line, chips);
    const list = el('div', 'cd-list cd-bot-grid'); list.setAttribute('aria-label', '봇');
    const bots = all.map((bot, i) => ({ bot, i })).sort((a, b) => sorted === 'name' ? String(a.bot.name).localeCompare(String(b.bot.name), 'ko') || a.i - b.i
        : Number(b.bot.avatar === own?.avatar) - Number(a.bot.avatar === own?.avatar) || (Number(b.bot.date_last_chat) || 0) - (Number(a.bot.date_last_chat) || 0) || a.i - b.i).map(entry => entry.bot);
    const inGroup = bot => botGroup === 'all' || (botGroup === FAVORITE_BOTS ? favoriteBot(bot) : botGroup === KEPT_BOTS ? counts[bot.avatar] : ctx.tagMap?.[bot.avatar]?.includes(botGroup.slice(4)));
    const cell = bot => {
        const node = button(bot.name, () => pickBot(bot, node), 'cd-bot-cell'); node.prepend(avatarOf(bot)); node.title = bot.name;
        if (shown?.avatar === bot.avatar) node.setAttribute('aria-current', 'true');
        if (counts[bot.avatar]) { const kept = el('span', 'cd-count cd-bot-kept'); kept.append(icon('star'), String(counts[bot.avatar])); node.append(kept); }
        return node;
    };
    const fillGroups = () => {
        chips.replaceChildren(...groups.map(([key, name]) => { const chip = button(name, () => { botGroup = key; botsShown = 60; list.scrollTop = 0; fillGroups(); fill(); }, 'cd-chip'); chip.setAttribute('aria-pressed', String(key === botGroup)); return chip; }));
        if (botGroup !== KEPT_BOTS) return;
        const count = iconButton(counting ? 'stop' : 'refresh', counting ? '확인 멈추기' : '모든 봇의 보관 개수 확인', countAll, counting ? `${counting.done}/${counting.total}` : ''); count.classList.add('cd-count-all'); chips.append(count);
    };
    const fill = () => {
        // Where the list stands is asked only of one on screen: the answer costs a layout of the whole page.
        const at = list.isConnected ? list.scrollTop : 0, query = botSearch.trim().toLocaleLowerCase();
        const found = bots.filter(bot => query ? String(bot.name).toLocaleLowerCase().includes(query) : inGroup(bot));
        list.replaceChildren(...found.slice(0, botsShown).map(cell));
        if (!found.length) {
            const nothing = botGroup === KEPT_BOTS && !query, empty = el('div', 'cd-empty');
            empty.append(icon(nothing ? 'star' : 'search'), el('p', '', nothing ? '보관한 봇이 없습니다.' : '찾는 봇이 없습니다.'));
            if (nothing && !counting) empty.append(button('모든 봇 확인', countAll, 'cd-primary'));
            list.append(empty);
        }
        if (found.length > botsShown) { const more = button('더 보기', () => { botsShown += 60; fill(); }, 'cd-labelled'); more.classList.add('cd-bots-more'); list.append(more); }
        if (at) list.scrollTop = at;
    };
    refreshBots = () => { counts = keptCounts(); fillGroups(); fill(); };
    let timer;
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { botSearch = input.value; botsShown = 60; list.scrollTop = 0; fill(); }, 150); });
    fillGroups(); fill(); show(bar, controls, list, statusLine());
}
// ---- The last message of each chat in the list, as it reads on screen ----
let regexes = null;
const saids = new Map(); // avatar, chat and time of its last message -> text
import('../../regex/engine.js').then(module => { regexes = module; }, () => {});
// Gives what runs the display regexes on a message of a bot whose chat is not open. Panels they draw are left
// out, and so are macros that would change something in the chat that is.
function displayFor(bot) {
    const ctx = context(), own = ctx.characters.find(one => one.avatar === bot.avatar);
    if (!regexes?.getScriptsByType || !regexes.SCRIPT_TYPES || extensionOff('regex')) return text => text;
    const { GLOBAL, PRESET } = regexes.SCRIPT_TYPES, scoped = ctx.extensionSettings.character_allowed_regex?.includes(bot.avatar) ? own?.data?.extensions?.regex_scripts : null;
    const scripts = [...regexes.getScriptsByType(GLOBAL, { allowedOnly: true }), ...(Array.isArray(scoped) ? scoped : []), ...regexes.getScriptsByType(PRESET, { allowedOnly: true })]
        .filter(script => script?.markdownOnly && !script.disabled && !(Number(script.minDepth) > 0)).map(script => {
            const to = String(script.replaceString ?? '');
            return { ...script, replaceString: /```|<(?:style|script|details|svg|table)\b/i.test(to) || to.includes('<') && to.length > 300 ? ' ' : to.replace(/\{\{char\}\}/gi, bot.name).replace(/\{\{(?!(?:match|user)\}\})[^{}]*\}\}/gi, '') };
        });
    return (text, user) => {
        for (const script of scripts) if (script.placement?.includes(user ? 1 : 2)) try { text = regexes.runRegexScript(script, text); } catch { /* a broken script changes nothing */ }
        return text;
    };
}
const korean = text => (text.match(/[가-힣]/g)?.length ?? 0) > text.replace(/[^\p{L}]/gu, '').length * .3;
// The list gives the original text only. A translation is in the chat file, read for the cards on screen, two at a time.
// Leaving the list stops it: a chat file can be tens of megabytes.
function fillChats(bot, cards, display) {
    const waiting = [], root = sheet.box.querySelector('.cd-sheet-body'), stop = sheet.stop = new AbortController(); let working = 0;
    const next = async () => {
        while (working < 2 && waiting.length) {
            const { chat, node } = waiting.shift(); if (!node.isConnected) continue;
            working++;
            try {
                const response = await fetch('/api/chats/get', { method: 'POST', headers: context().getRequestHeaders(), signal: stop.signal, body: JSON.stringify({ ch_name: bot.name, avatar_url: bot.avatar, file_name: chat.name }) });
                const last = response.ok ? (await response.json()).at?.(-1) : null, seen = last?.extra?.display_text;
                if (last) chat.said = chatText(seen || last.mes, 180, text => display(text, last.is_user));
                if (chat.said) { saids.set(chat.key, chat.said); node.textContent = chat.said; }
            } catch (error) { if (stop.signal.aborted) return; console.warn('[Sideleaf] Could not read', chat.name, error); }
            working--;
        }
    };
    const watch = new IntersectionObserver(entries => {
        for (const entry of entries) if (entry.isIntersecting) { watch.unobserve(entry.target); waiting.push(cards.get(entry.target)); }
        next();
    }, { root });
    stop.signal.addEventListener('abort', () => watch.disconnect());
    for (const card of cards.keys()) watch.observe(card);
}
// A bot with one chat opens at once; with more, its chats are shown to pick from.
async function pickBot(bot, node) {
    if (node.getAttribute('aria-busy') === 'true') return;
    picking = node;
    const own = currentBot(), plain = bot.avatar === own?.avatar ? null : { avatar: bot.avatar, name: bot.name, chat: String(bot.chat) };
    let chats = botChats.get(bot.avatar);
    if (!chats) {
        node.setAttribute('aria-busy', 'true');
        try { chats = await chatsOf(bot); } catch (error) { if (node.isConnected && picking === node) note(error.message, true); return; } finally { node.removeAttribute('aria-busy'); }
        botChats.set(bot.avatar, chats); setTimeout(() => botChats.delete(bot.avatar), 60_000);
        // Another bot was tapped, or the list left, while this one's chats were being read.
        if (!node.isConnected || view !== 'bots' || picking !== node) return;
    }
    const pick = chat => { closeSheet(); choose({ avatar: bot.avatar, name: bot.name, chat: chat.name }, true); };
    if (chats.length < 2) { if (chats.length) pick(chats[0]); else choose(plain); return; }
    const shown = shownBot(), unread = new Map(), open = currentBot(), display = displayFor(bot), cards = chats.map(chat => {
        const card = button('', () => pick(chat), 'cd-jump-item cd-chat-card');
        chat.key = JSON.stringify([bot.avatar, chat.name, chat.at]);
        const live = open?.avatar === bot.avatar && open.chat === chat.name ? context().chat?.at(-1) : null;
        const said = live ? chatText(live.extra?.display_text || live.mes, 180, text => display(text, live.is_user)) : saids.get(chat.key) ?? chatText(chat.text, 180, text => display(text, false));
        const at = new Date(chat.at), day = chat.at ? at.toLocaleDateString('ko-KR', { ...(at.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }), month: 'long', day: 'numeric' }) : '';
        card.append(el('strong', 'cd-chat-name', chat.name));
        if (said) { const node = el('span', 'cd-chat-said', said); card.append(node); if (!live && !saids.has(chat.key) && !korean(said)) unread.set(card, { chat, node }); }
        card.append(el('span', 'cd-card-meta', [day, chat.count === null ? '' : `메시지 ${chat.count}개`].filter(Boolean).join(' · ')));
        if (shown?.avatar === bot.avatar && shown.chat === chat.name) card.setAttribute('aria-current', 'true');
        return card;
    });
    if (plain && botsFrom === 'archive') cards.unshift(button('모든 채팅', () => { closeSheet(); choose(plain); }, 'cd-labelled'));
    fillSheet(`${bot.name} 채팅 고르기`, [avatarOf(bot), el('strong', 'cd-sheet-title', bot.name), iconButton('close', '닫기', closeSheet)], cards);
    if (unread.size) fillChats(bot, unread, display);
}

// ---- QR notes ----
const NOTES_KEY = 'sideleaf.qrNotes';
const readNotes = () => parseNotes(prefs.get(NOTES_KEY));
function writeNotes(notes) {
    prefs.write(NOTES_KEY, notes);
    dialog?.querySelector('.cd-puzzle-button')?.replaceWith(noteButton());
}
function noteButton() {
    const count = notesFor(readNotes(), shownBot()?.avatar).filter(note => note.on).length;
    const node = button('', listNotes, 'cd-note-button cd-puzzle-button'); node.append(icon('puzzle')); node.title = 'QR 지시'; node.setAttribute('aria-label', `QR 지시 ${count}개 켜짐`);
    if (count) node.append(el('span', 'cd-count', String(count)));
    return node;
}
function listNotes() {
    const at = sheet?.box.querySelector('.cd-sheet-body')?.scrollTop ?? 0, avatar = shownBot()?.avatar ?? '', rows = notesFor(readNotes(), avatar).map(note => {
        const row = el('div', 'cd-note'), main = button('', () => editNote(note), 'cd-note-main'), head = el('span', 'cd-note-head'), toggle = el('button', 'cd-switch');
        head.append(el('span', 'cd-note-name', noteName(note))); if (note.bot) head.append(el('span', 'cd-folder-tag', '이 봇만'));
        main.append(head);
        toggle.type = 'button'; toggle.setAttribute('role', 'switch'); toggle.setAttribute('aria-label', noteName(note));
        const paint = on => { toggle.setAttribute('aria-checked', String(on)); row.classList.toggle('cd-note-off', !on); };
        toggle.addEventListener('click', () => { const on = toggle.getAttribute('aria-checked') !== 'true'; paint(on); writeNotes(readNotes().map(one => one.id === note.id ? { ...one, on } : one)); });
        paint(note.on); row.append(main, toggle); return row;
    });
    fillSheet('QR 지시', [el('strong', 'cd-sheet-title', 'QR 지시'), iconButton('plus', '지시 추가', () => editNote(null))], rows.length ? rows : [el('p', 'cd-hint cd-sheet-empty', '아직 지시가 없습니다.')], null, dialog.querySelector('.cd-puzzle-button'));
    sheet.box.querySelector('.cd-sheet-body').scrollTop = at;
}
function editNote(note) {
    const bot = shownBot(), draft = note ? { ...note } : { id: id(), name: '', text: '', on: true, bot: '', at: 'end' };
    const name = el('input', 'cd-input'), text = el('textarea', 'cd-input cd-note-area'), scope = el('div', 'cd-tabs');
    name.placeholder = '이름'; name.value = draft.name; name.setAttribute('aria-label', '이름'); text.placeholder = '내용'; text.value = draft.text; text.setAttribute('aria-label', '내용');
    for (const [label, value] of [['모든 봇', ''], ['이 봇만', bot?.avatar ?? '']]) {
        const tab = button(label, () => { draft.bot = value; for (const node of scope.children) node.setAttribute('aria-pressed', String(node === tab)); }, 'cd-tab');
        tab.setAttribute('aria-pressed', String(draft.bot === value)); scope.append(tab);
    }
    const save = button('저장', () => {
        draft.name = name.value.trim(); draft.text = text.value.trim();
        if (!draft.text) { text.focus(); return; }
        const notes = readNotes(), there = notes.some(one => one.id === draft.id);
        writeNotes(there ? notes.map(one => one.id === draft.id ? draft : one) : [...notes, draft]); listNotes();
    }, 'cd-primary');
    const head = [iconButton('back', '돌아가기', listNotes), el('strong', 'cd-sheet-title', note ? '지시 수정' : '새 지시')];
    if (note) head.push(iconButton('trash', '삭제', async () => {
        if (!await confirmed(`‘${noteName(note)}’ 지시를 삭제할까요?`)) return;
        writeNotes(readNotes().filter(one => one.id !== note.id)); if (dialog) listNotes();
    }));
    // A tap outside must not throw away what was typed.
    const changed = () => name.value.trim() !== draft.name || text.value.trim() !== draft.text;
    fillSheet(note ? '지시 수정' : '새 지시', [...head, save], [name, text, scope, selectControl('append', '넣을 위치', NOTE_PLACES, draft.at, value => { draft.at = value; })], () => { if (!changed()) listNotes(); });
}

// ---- Kept results the AI reads in the QR space ----
// Picked for each chat (`reads`): ALL_KEPT for every one, those kept later too, or the ids of some.
const ALL_KEPT = '*';
const keptFiles = new ArchiveFiles({ headers: () => context().getRequestHeaders(), uuid: id });
let keptArchive = { file: null, items: [] };
// Everything a quick reply made that is kept from this chat, oldest first: what was starred in the QR space,
// and the quick reply messages archived from the chat itself.
async function keptQr(bot) {
    const starred = kept?.avatar === bot.avatar && kept.status === 'ready' ? kept.items : await keptResults.load(bot.avatar);
    const metadata = openElsewhere(bot, bot.chat) ? context().chatMetadata : space?.showing(bot) ? space.inner.chatMetadata : null, pointer = metadata?.[KEY];
    let archived = pointer?.version === 2 && keptArchive.file === pointer.file ? keptArchive.items : null;
    if (!archived) { archived = (await keptFiles.load(metadata)).items; keptArchive = { file: pointer?.file ?? null, items: archived }; }
    const items = [...starred.filter(item => item.chat === bot.chat), ...archived.filter(item => item.message.extra?.sideleafSource)];
    return items.sort((a, b) => a.archivedAt - b.archivedAt || (a.originalIndex ?? 0) - (b.originalIndex ?? 0));
}
const readsKept = (reads, item) => reads === ALL_KEPT || Array.isArray(reads) && reads.includes(item.id);
// What the AI gets of them. `regexed` runs the prompt regexes; `there` are the ones it reads anyway, being still in the space.
async function keptText(bot, there, regexed) {
    const { reads } = choiceOf(bot);
    if (!reads) return '';
    try {
        return keptPrompt((await keptQr(bot)).filter(item => readsKept(reads, item) && !there.has(item.id)).map(item => ({ title: item.title, text: regexed(String(item.message.mes ?? ''), Boolean(item.message.is_user)) })));
    } catch (error) {
        console.error('[Sideleaf]', error); globalThis.toastr?.warning('보관한 QR을 읽지 못해 빼고 보냈습니다.', '별지'); return '';
    }
}
function readButton() {
    const node = button('', () => listKept(node), 'cd-note-button cd-read-button'), bot = shownBot();
    node.append(icon('book')); node.title = 'AI가 읽을 보관 QR'; node.setAttribute('aria-label', node.title);
    node.classList.toggle('cd-on', Boolean(choiceOf(bot).reads)); node.disabled = isLocked() || !(bot && space?.showing(bot));
    return node;
}
async function listKept(near) {
    const bot = shownBot();
    let items;
    try { items = await keptQr(bot); } catch (error) { console.error('[Sideleaf]', error); note(error.message, true); return; }
    if (!dialog?.isConnected || targetKey(shownBot()) !== targetKey(bot)) return;
    const box = el('div', 'cd-persona-list'), rows = [];
    const change = reads => {
        choosePart(bot, { reads }); for (const row of rows) row.paint();
        dialog?.querySelector('.cd-read-button')?.replaceWith(readButton());
    };
    const line = (name, under, on, press) => {
        const row = button('', press, 'cd-profile cd-part'), names = el('span', 'cd-brand-text');
        names.append(el('span', '', name)); if (under) names.append(el('span', 'cd-subtitle', under));
        row.setAttribute('role', 'switch'); row.append(names, el('span', 'cd-switch'));
        row.paint = () => row.setAttribute('aria-checked', String(on())); row.paint(); rows.push(row); return row;
    };
    // Those picked are no longer kept: nothing is read, so the button must not say so.
    if (Array.isArray(choiceOf(bot).reads) && !items.some(item => readsKept(choiceOf(bot).reads, item))) change('');
    const reads = () => choiceOf(bot).reads, every = () => items.every(item => readsKept(reads(), item));
    if (items.length) box.append(line('모두', '', every, () => change(every() ? '' : ALL_KEPT)), ...[...items].reverse().map(item => {
        const text = preview({ mes: item.message.extra?.display_text || item.message.mes }, 60);
        return line(item.title || text, item.title ? text : '', () => readsKept(reads(), item), () => {
            const was = readsKept(reads(), item), next = items.filter(one => one === item ? !was : readsKept(reads(), one)).map(one => one.id);
            change(!next.length ? '' : next.length === items.length ? ALL_KEPT : next);
        });
    })); else box.append(el('p', 'cd-hint cd-sheet-empty', '이 채팅에 보관한 QR이 없습니다.'));
    fillSheet('AI가 읽을 보관 QR', [el('strong', 'cd-sheet-title', 'AI가 읽을 보관 QR')], [box], null, dialog.querySelector('.cd-read-button') ?? near);
    sheet.box.classList.add('cd-parts');
}

// ---- Persona and connection of the QR space, in the header ----
// Picked for the QR of one chat: connection profile, prompt, its parts switched on or off (by prompt), persona. What is missing is as in the main chat.
const CHOICES_KEY = 'sideleaf.qrChats';
const profiles = () => [...(context().extensionSettings?.connectionManager?.profiles ?? [])].filter(one => one?.id && one.name).sort((a, b) => a.name.localeCompare(b.name));
const readChoices = () => prefs.read(CHOICES_KEY, {});
const choiceOf = bot => bot && readChoices()[targetKey(bot)] || {};
function choosePart(bot, part) {
    const all = readChoices(), key = targetKey(bot), next = Object.fromEntries(Object.entries({ ...all[key], ...part }).filter(([, value]) => value));
    delete all[key]; if (Object.keys(next).length) all[key] = next;
    // The chats changed longest ago go first.
    prefs.write(CHOICES_KEY, Object.fromEntries(Object.entries(all).slice(-300)));
}
// A renamed bot or chat keeps what was picked for it.
function moveChoices(rename) {
    const all = readChoices(), next = Object.fromEntries(Object.entries(all).map(([key, value]) => { try { const [avatar, chat] = JSON.parse(key); return [JSON.stringify(rename(avatar, chat)), value]; } catch { return [key, value]; } }));
    if (JSON.stringify(next) !== JSON.stringify(all)) prefs.write(CHOICES_KEY, next);
}
const PERSONA_FROM = { chat: '이 채팅에 연결됨', bot: '이 봇에 연결됨', default: '기본 페르소나' };
function personaImage(avatar) {
    const image = el('img', 'cd-avatar'); image.alt = '';
    image.src = context().getThumbnailUrl?.('persona', avatar) ?? `/thumbnail?type=persona&file=${encodeURIComponent(avatar)}`;
    return image;
}
// A menu row: { icon or image, name, value, run, off }.
function showMore(rows, near) {
    fillSheet('더 보기', [], rows.map(({ icon: glyph, image, name, value, run, off }) => {
        const node = button('', () => { if (!value) closeSheet(); run(near); }, 'cd-profile cd-more-row');
        node.append(image ?? icon(glyph), el('span', '', name)); if (value) node.append(el('span', 'cd-more-value', value));
        node.disabled = Boolean(off); return node;
    }), null, near);
    sheet.box.classList.add('cd-menu');
}
const SAME = '본 채팅과 같게';
function spaceRows(bot, persona) {
    const off = Boolean(space?.fitting || space?.working), pick = choiceOf(bot), out = [];
    const again = () => { const now = space?.showing(bot) ? space.persona() : null; return near => showMore(spaceRows(bot, now), near); };
    if (persona) out.push({ image: personaImage(persona.avatar), name: '페르소나', value: persona.name, off, run: near => showPersona(persona, near, () => again()(near)) });
    if (profiles().length && !extensionOff('connection-manager')) out.push({ icon: 'plug', name: '연결 프로필', off, value: profileOf(pick.profile)?.name ?? SAME,
        run: near => pickOne({ name: '연결 프로필', now: pick.profile ?? '', list: [{ id: '', name: SAME }, ...profiles().map(({ id, name, model }) => ({ id, name, under: model }))], near, back: () => again()(near), 
        // A prompt for another kind of API would not be found there.
        done: id => apply(bot, { profile: id, ...(apiOf(profileOf(id)) === apiOf(profileOf(pick.profile)) ? {} : { preset: '' }) }) }) });
    return out;
}
function apply(bot, part) {
    choosePart(bot, part); render();
    if (space?.showing(bot)) space.use().catch(error => { console.error('[Sideleaf]', error); note(error.message, true); });
}
// A list to pick one from, in the small box; a long one can be searched.
function pickOne({ name, now, list, near, back = null, done }) {
    const box = el('div', 'cd-persona-list'), field = el('label', 'cd-search-field'), input = el('input', 'cd-search');
    input.type = 'search'; input.placeholder = `${name} 검색`; input.setAttribute('aria-label', input.placeholder); field.append(icon('search'), input);
    const rows = [...list.slice(0, 1), ...list.slice(1).filter(one => one.id === now), ...list.slice(1).filter(one => one.id !== now)];
    const fill = () => {
        const query = input.value.trim().toLocaleLowerCase(), found = rows.filter(one => `${one.name} ${one.under ?? ''}`.toLocaleLowerCase().includes(query));
        box.replaceChildren(...found.length ? found.map(one => {
            const row = button('', () => { closeSheet(); if (one.id !== now) done(one.id); }, 'cd-profile'), names = el('span', 'cd-brand-text');
            names.append(el('span', '', one.name)); if (one.under) names.append(el('span', 'cd-subtitle', one.under));
            row.append(names); if (one.id === now) row.append(icon('check'));
            row.setAttribute('aria-pressed', String(one.id === now)); return row;
        }) : [el('p', 'cd-hint cd-sheet-empty', '검색 결과가 없습니다.')]);
    };
    input.addEventListener('input', fill); fill();
    fillSheet(name, [...(back ? [iconButton('back', '뒤로', back)] : []), list.length > 9 ? field : el('strong', 'cd-sheet-title', name)], [box], back, near);
    sheet.box.classList.remove('cd-menu');
}
// The kind of API a profile (none: the main chat) speaks to. Only chat completion prompts have parts to switch.
const apiOf = profile => profile ? context().CONNECT_API_MAP?.[profile.api]?.selected ?? (profile.mode === 'cc' ? 'openai' : 'textgenerationwebui') : context().mainApi;
const profileOf = id => id && profiles().find(one => one.id === id);
// The prompt the QR of a chat uses: { name, saved, api }. Not saved: the one in use in the main chat, as it stands there.
function promptOf(bot) {
    const pick = choiceOf(bot), profile = profileOf(pick.profile), api = apiOf(profile);
    const own = pick.preset || profile && !profile.exclude?.includes('preset') && profile.preset || '';
    return { name: own || context().getPresetManager?.(api)?.getSelectedPresetName?.() || '', saved: Boolean(own), api };
}
function togglesOf(bot) { const { name, api } = promptOf(bot); return api === 'openai' && choiceOf(bot).toggles?.[name] || {}; }
function chooseToggles(bot, name, toggles) {
    const all = { ...choiceOf(bot).toggles, [name]: toggles };
    if (!Object.keys(toggles).length) delete all[name];
    choosePart(bot, { toggles: Object.keys(all).length ? all : '' });
    dialog?.querySelector('.cd-prompt-button')?.replaceWith(promptButton());
}
async function promptParts({ name, saved }) {
    const openai = await import('../../../openai.js'), manager = openai.promptManager, id = String(manager?.configuration.promptOrder.dummyId ?? 100001);
    const from = saved ? openai.openai_settings[openai.openai_setting_names[name]] : openai.oai_settings;
    const texts = new Map((from?.prompts ?? []).map(one => [one.identifier, one]));
    return (from?.prompt_order?.find(one => String(one.character_id) === id)?.order ?? []).map(({ identifier, enabled }) => ({ id: identifier, on: Boolean(enabled), prompt: texts.get(identifier) }))
        .filter(({ prompt }) => prompt && (manager?.isPromptToggleAllowed?.(prompt) ?? true)).map(({ id, on, prompt }) => ({ id, on, name: prompt.name || id }));
}
function promptButton() {
    const bot = shownBot(), picked = choiceOf(bot).preset, own = Boolean(picked || Object.keys(togglesOf(bot)).length), node = button('', () => showPrompt(node), 'cd-note-button cd-prompt-button');
    node.append(space?.fitting ? el('span', 'cd-spinner') : icon('sliders')); node.title = picked ? `프롬프트: ${picked}` : '프롬프트'; node.setAttribute('aria-label', node.title);
    node.classList.toggle('cd-on', own); node.disabled = isLocked() || Boolean(space?.fitting || space?.working);
    return node;
}
// The parts of the prompt, each with a switch of its own for this chat's QR.
async function showPrompt(near) {
    const bot = shownBot(), prompt = promptOf(bot);
    if (prompt.api !== 'openai') { listPrompts(near); return; }
    let parts;
    try { parts = await promptParts(prompt); } catch (error) { console.error('[Sideleaf]', error); note('프롬프트를 불러오지 못했습니다.', true); return; }
    if (!dialog?.isConnected || targetKey(shownBot()) !== targetKey(bot)) return;
    const box = el('div', 'cd-persona-list');
    const pick = button('', () => listPrompts(near, () => showPrompt(near)), 'cd-prompt-name'); pick.title = '프롬프트 바꾸기';
    pick.append(el('span', '', prompt.name || '프롬프트'), icon('down'));
    const reset = iconButton('restore', '원래대로', () => { chooseToggles(bot, prompt.name, {}); fill(); });
    const fill = () => {
        const own = togglesOf(bot);
        reset.hidden = !Object.keys(own).length;
        box.replaceChildren(...parts.length ? parts.map(part => {
            const row = button('', () => {
                const next = { ...togglesOf(bot) }, on = row.getAttribute('aria-checked') !== 'true';
                if (on === part.on) delete next[part.id]; else next[part.id] = on;
                chooseToggles(bot, prompt.name, next); paint(on); reset.hidden = !Object.keys(next).length;
            }, 'cd-profile cd-part');
            const paint = on => { row.setAttribute('aria-checked', String(on)); row.classList.toggle('cd-part-own', on !== part.on); };
            row.setAttribute('role', 'switch'); row.append(el('span', '', part.name), el('span', 'cd-switch')); paint(own[part.id] ?? part.on);
            return row;
        }) : [el('p', 'cd-hint cd-sheet-empty', '켜고 끌 항목이 없습니다.')]);
    };
    fill();
    fillSheet('프롬프트', [pick, reset], [box], null, near);
    sheet.box.classList.remove('cd-menu'); sheet.box.classList.add('cd-parts');
}
function listPrompts(near, back = null) {
    const bot = shownBot(), pick = choiceOf(bot), profile = profileOf(pick.profile);
    const manager = context().getPresetManager?.(apiOf(profile)), names = [...new Set(manager?.getAllPresets?.() ?? [])].filter(Boolean);
    pickOne({ name: '프롬프트', now: pick.preset ?? '', list: [{ id: '', name: profile?.preset ? '연결 프로필과 같게' : SAME, under: profile?.preset || manager?.getSelectedPresetName?.() || '' }, ...names.map(name => ({ id: name, name }))], near, back,
        done: id => { apply(bot, { preset: id }); if (back) showPrompt(dialog.querySelector('.cd-prompt-button')); } });
    sheet.box.classList.remove('cd-parts');
}
function showPersona(persona, near, back) {
    const ctx = context(), power = ctx.powerUserSettings, bot = shownBot(), tied = avatar => Boolean(power.persona_descriptions?.[avatar]?.connections?.some(one => one.id === bot?.avatar));
    const all = Object.entries(power.personas ?? {}).map(([avatar, name]) => ({ avatar, name: String(name || avatar), title: power.persona_descriptions?.[avatar]?.title || '' }));
    all.sort((a, b) => Number(b.avatar === persona.avatar) - Number(a.avatar === persona.avatar) || Number(tied(b.avatar)) - Number(tied(a.avatar)) || a.name.localeCompare(b.name));
    const list = el('div', 'cd-persona-list'), field = el('label', 'cd-search-field'), input = el('input', 'cd-search');
    input.type = 'search'; input.placeholder = '페르소나 검색'; input.setAttribute('aria-label', '페르소나 검색'); field.append(icon('search'), input);
    const row = ({ avatar, name, title }) => {
        const now = avatar === persona.avatar, node = button('', () => {
            closeSheet();
            if (now) return;
            choosePart(bot, { persona: avatar });
            space?.pickPersona().catch(error => { console.error('[Sideleaf]', error); note(error.message, true); });
        }, 'cd-profile'), names = el('span', 'cd-brand-text'), image = personaImage(avatar), under = now && PERSONA_FROM[persona.how] || (tied(avatar) ? PERSONA_FROM.bot : title);
        image.loading = 'lazy'; names.append(el('span', '', name)); if (under) names.append(el('span', 'cd-subtitle', under));
        node.append(image, names); if (now) node.append(icon('check'));
        node.setAttribute('aria-pressed', String(now)); node.disabled = !now && Boolean(space?.working); return node;
    };
    const auto = button('자동으로 고르기', () => { closeSheet(); choosePart(bot, { persona: '' }); space?.pickPersona().catch(error => { console.error('[Sideleaf]', error); note(error.message, true); }); }, 'cd-profile');
    auto.prepend(icon('refresh')); auto.disabled = Boolean(space?.working);
    const fill = () => {
        const query = input.value.trim().toLocaleLowerCase(), found = all.filter(one => `${one.name} ${one.title}`.toLocaleLowerCase().includes(query));
        list.replaceChildren(...!query && choiceOf(bot).persona ? [auto] : [], ...found.length ? found.map(row) : [el('p', 'cd-hint cd-sheet-empty', '찾는 페르소나가 없습니다.')]);
    };
    input.addEventListener('input', fill); fill();
    fillSheet('페르소나', [iconButton('back', '뒤로', back), all.length > 8 ? field : el('strong', 'cd-sheet-title', '페르소나')], [list], back, near);
    sheet.box.classList.remove('cd-menu');
}
// The bot whose QR answered while 별지 was closed, until its results are seen.
let arrived = null;
let space = null, shell = null, quickSet = null, quickFind = null, quickSets = null;
// Loading this file starts the Quick Reply extension, so it is left alone where that one is switched off.
if (!extensionOff('quick-reply')) import('../../quick-reply/src/QuickReplySet.js').then(module => { quickSets = module.QuickReplySet; }, () => {});
function spaceFor() {
    if (space) return space;
    space = new QrSpace({ context, changed: spaceChanged, star: keepResult, notes: avatar => notePrompts(readNotes(), avatar), keeps: keptText, choice: bot => ({ ...choiceOf(bot), toggles: bot ? togglesOf(bot) : {} }), touched: () => openDock(false) });
    space.host = el('div', 'cd-space cd-parked');
    if (dialog) dialog.prepend(space.host);
    return space;
}
// The sets the quick reply bar would show for this bot: its own first, then the ones for every chat.
function setsFor(bot) {
    const config = context().extensionSettings?.quickReplyV2, names = new Set(), out = [];
    for (const link of [...(config?.characterConfigs?.[bot.avatar]?.setList ?? []), ...(config?.config?.setList ?? [])]) {
        const name = typeof link?.set === 'string' ? link.set : link?.set?.name;
        if (link?.isVisible === false || !name || names.has(name)) continue;
        names.add(name);
        const set = quickSets?.list?.find(entry => entry.name === name), list = set?.qrList?.filter(qr => !qr.isHidden) ?? [];
        if (list.length) out.push({ set, list });
    }
    return out;
}
let spaceQueued = false;
function spaceChanged() {
    if (spaceQueued) return;
    spaceQueued = true;
    queueMicrotask(() => { spaceQueued = false; if (dialog && view === 'qr' && !editing && !reader && !busy) renderSpace(context()); });
}
function paintTabs() {
    const tab = dialog?.querySelector('.cd-tabs .cd-tab'), total = archiveTotal();
    if (!tab) return;
    tab.querySelector('.cd-count')?.remove();
    if (total !== null) tab.append(el('span', 'cd-count', String(total)));
}
// null while part of it is still being read.
function archiveTotal(ctx = context()) {
    const many = manyChats(ctx);
    if (many && !(others?.status === 'ready' && others.key === othersKey(ctx)) || shownBot(ctx) && kept?.status !== 'ready') return null;
    const rest = many ? others.items.length : 0;
    return (target ? 0 : storedCount(ctx)) + rest + keptItems(ctx).length;
}
function renderSpace(ctx) {
    stopWatching();
    const bot = shownBot(ctx), locked = isLocked(), controls = el('div', 'cd-controls');
    controls.append(fillTabs(el('nav', 'cd-tabs'), ctx, archiveTotal(ctx), locked));
    if (!bot) {
        // It starts while a bot is being picked.
        spaceFor().warm();
        const box = el('div', 'cd-empty'); box.append(icon('bolt'), button('봇 고르기', () => { botsFrom = 'qr'; view = 'bots'; render(); }, 'cd-primary'));
        show(header(ctx, null, locked), controls, box, statusLine()); return;
    }
    const mine = spaceFor(), ready = mine.showing(bot);
    const failed = mine.state === 'error' && targetKey(mine.wanted) === targetKey(bot);
    if (!ready && !failed) mine.open(bot);
    const parts = [header(ctx, null, locked), controls];
    if (!ready) {
        const box = el('div', 'cd-loading');
        if (failed) box.append(el('p', '', mine.error), button('다시 열기', () => mine.open(bot), 'cd-primary'));
        else box.append(el('span', 'cd-spinner'), el('p', '', mine.stoppable ? `${mine.target?.name ?? ''} QR이 끝나면 엽니다` : 'QR 공간 여는 중'));
        parts.push(box);
    }
    if (ready && arrived) { arrived = null; updateWandIcon(); }
    // A popup in the space lies over everything here: the dock makes way for it.
    dialog.classList.toggle('cd-asking', ready && mine.asking);
    // The dock stays in place while its quick replies are the same: a line being swiped goes on moving, and
    // a search being typed keeps its field.
    const old = dialog.querySelector('.cd-quick'), groups = quickGroups(bot), sign = JSON.stringify([bot.avatar, quickFind === null, groups.map(group => [group.key, group.list.map(({ qr }) => [qr.id, qr.label, qr.icon, qr.showLabel])])]);
    const dock = old?.sign === sign ? old : quickDock(bot, groups);
    dock.sign = sign; dock.sync();
    show(...parts, dock, statusLine());
    if (dock !== old) dock.settle();
}
// Turned with a finger; a mouse wheel over the line turns it too.
function sideways(line) {
    line.addEventListener('wheel', event => { if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || line.scrollWidth <= line.clientWidth) return; line.scrollLeft += event.deltaY; event.preventDefault(); }, { passive: false });
    return line;
}
const FAVORITES = 'fav', RECENT = 'recent', quickKey = (set, qr) => `${set.name}\n${qr.id}`;
const quickList = name => prefs.read(name, []).map(String);
const quickAt = { key: '', line: 0, tabs: 0 };
// The quick replies fold down to a thin handle. Open, they lie over the end of the results, so nothing under them moves.
let dockOpen = true;
function openDock(on) {
    const dock = dialog?.querySelector('.cd-quick');
    if (!dock || dockOpen === on) return;
    dockOpen = on; dock.unfold();
}
// Favourites and the last ones used come first, then the sets of this bot, then those for every chat.
function quickGroups(bot) {
    const sets = setsFor(bot), every = new Map(sets.flatMap(({ set, list }) => list.map(qr => [quickKey(set, qr), { set, qr }])));
    const picked = name => quickList(name).map(key => every.get(key)).filter(Boolean), recent = picked('sideleaf.qrRecent');
    if (!sets.length) return [];
    return [{ key: FAVORITES, name: '즐겨찾기', icon: 'star', list: picked('sideleaf.qrFavorites') }, ...(recent.length ? [{ key: RECENT, name: '최근', icon: 'refresh', list: recent }] : []),
        ...sets.map(({ set, list }) => ({ key: `set:${set.name}`, name: set.name, set: true, list: list.map(qr => ({ set, qr })) }))];
}
function quickDock(bot, groups) {
    const dock = el('div', 'cd-quick'), panel = el('div', 'cd-quick-panel'), fold = el('div', 'cd-quick-fold'), inner = el('div', 'cd-quick-inner'), handle = el('button', 'cd-handle'), lift = el('div', 'cd-lift'), bar = el('div', 'cd-folders'), line = sideways(el('div', 'cd-quick-line'));
    if (!groups.some(group => group.key === quickSet)) quickSet = (groups.find(group => group.list.length) ?? groups[0])?.key ?? null;
    const press = (set, qr) => {
        const key = quickKey(set, qr);
        prefs.write('sideleaf.qrRecent', [key, ...quickList('sideleaf.qrRecent').filter(one => one !== key)].slice(0, 12));
        const bot = shownBot(), had = space?.showing(bot) ? space.count() : 0;
        spaceFor().run(bot, { set, qr, label: qr.label || qr.title || 'QR' })
            .then(() => { if (dialog) return; if (space.showing(bot) && space.count() > had) { arrived = bot; updateWandIcon(); } globalThis.toastr?.success(qr.label || 'QR', '별지'); }, error => { console.error('[Sideleaf]', error); note(error.message, true); });
    };
    const favorite = (set, qr) => {
        const key = quickKey(set, qr), list = quickList('sideleaf.qrFavorites'), had = list.includes(key);
        prefs.write('sideleaf.qrFavorites', had ? list.filter(one => one !== key) : [...list, key]);
        renderSpace(context()); note(had ? '즐겨찾기에서 뺐습니다.' : '즐겨찾기에 넣었습니다.');
    };
    const pill = ({ set, qr }) => {
        let held = false, timer = null, from = null;
        const node = button(qr.icon && !qr.showLabel ? '' : qr.label, event => { if (held) { held = false; event.preventDefault(); return; } press(set, qr); }, 'cd-quick-button');
        if (qr.icon) node.prepend(el('i', `fa-solid ${qr.icon}`));
        node.title = qr.title || qr.label;
        const hold = () => { clearTimeout(timer); timer = null; if (held || node.disabled) return; held = true; favorite(set, qr); }, drop = () => { clearTimeout(timer); timer = null; };
        node.addEventListener('pointerdown', event => { held = false; from = event; drop(); if (event.button === 0) timer = setTimeout(hold, 550); });
        node.addEventListener('pointermove', event => { if (timer && Math.hypot(event.clientX - from.clientX, event.clientY - from.clientY) > 8) drop(); });
        for (const name of ['pointerup', 'pointercancel', 'pointerleave']) node.addEventListener(name, drop);
        node.addEventListener('contextmenu', event => { event.preventDefault(); hold(); });
        return node;
    };
    const lock = () => { const off = isLocked() || Boolean(space?.working); for (const node of line.querySelectorAll('.cd-quick-button')) node.disabled = off; };
    const fill = () => {
        const query = (quickFind ?? '').trim().toLocaleLowerCase(), sets = groups.filter(group => group.set);
        const found = query ? sets.flatMap(group => group.list).filter(({ qr }) => `${qr.label} ${qr.title ?? ''}`.toLocaleLowerCase().includes(query)) : groups.find(group => group.key === quickSet)?.list ?? [];
        line.replaceChildren(...found.map(pill));
        if (!found.length) line.append(el('p', 'cd-hint', !groups.length ? '켜 둔 QR이 없습니다.' : query ? '찾는 QR이 없습니다.' : 'QR을 길게 누르면 여기에 모입니다.'));
        lock();
    };
    line.addEventListener('scroll', () => { if (line.isConnected && quickFind === null) { quickAt.key = quickSet; quickAt.line = line.scrollLeft; } });
    if (quickFind === null) {
        const tabs = sideways(el('div', 'cd-chips'));
        for (const group of groups) {
            const chip = button(group.name, () => { quickSet = group.key; for (const node of tabs.children) node.setAttribute('aria-pressed', String(node === chip)); fill(); line.scrollLeft = 0; quickAt.key = quickSet; quickAt.line = 0; }, 'cd-chip');
            if (group.icon) chip.prepend(icon(group.icon));
            chip.setAttribute('aria-pressed', String(group.key === quickSet)); tabs.append(chip);
        }
        tabs.addEventListener('scroll', () => { if (tabs.isConnected) quickAt.tabs = tabs.scrollLeft; });
        const empty = iconButton('trash', 'QR 결과 비우기', async () => {
            if (await confirmed('QR 결과를 모두 비울까요? 별지에 보관한 것은 남습니다.')) space.clear().catch(error => { console.error('[Sideleaf]', error); note(error.message, true); });
        });
        empty.classList.add('cd-empty-space'); bar.append(tabs, empty, iconButton('search', 'QR 검색', () => { quickFind = ''; render(); dialog.querySelector('.cd-quick .cd-search')?.focus(); }));
    } else {
        const field = el('label', 'cd-search-field'), input = el('input', 'cd-search'); input.type = 'search'; input.placeholder = 'QR 검색'; input.value = quickFind; input.setAttribute('aria-label', 'QR 검색');
        input.addEventListener('input', () => { quickFind = input.value; fill(); line.scrollLeft = 0; });
        field.append(icon('search'), input); bar.append(field, iconButton('close', '검색 닫기', () => { quickFind = null; render(); }));
    }
    // What is running, and the notes, float above the line's right and left ends.
    dock.sync = () => {
        const working = space?.working ?? null, was = lift.querySelector('.cd-working');
        if (working !== (was?.label ?? '') || Boolean(space?.stoppable) !== Boolean(was?.running)) {
            was?.remove();
            if (working) {
                const now = el('div', 'cd-working'); now.label = working; now.running = space.stoppable;
                now.append(el('span', 'cd-spinner'), el('span', 'cd-space-name', working)); if (space.stoppable) now.append(iconButton('stop', '멈추기', () => space.stop()));
                lift.prepend(now);
            }
        }
        lock();
        lift.querySelector('.cd-prompt-button')?.replaceWith(promptButton()); lift.querySelector('.cd-read-button')?.replaceWith(readButton());
        const empty = bar.querySelector('.cd-empty-space'), at = shownBot(); if (empty) empty.hidden = !(at && space?.showing(at) && !space.working && space.count());
    };
    // Once in the page: back to where the lines were.
    dock.settle = () => { const { key, line: x, tabs: y } = quickAt, tabs = bar.querySelector('.cd-chips'); if (tabs) tabs.scrollLeft = y; if (key === quickSet && quickFind === null) line.scrollLeft = x; dock.unfold(); };
    dock.unfold = () => {
        panel.classList.toggle('cd-open', dockOpen); fold.inert = !dockOpen;
        handle.title = dockOpen ? 'QR 접기' : 'QR 펼치기'; handle.setAttribute('aria-label', handle.title); handle.setAttribute('aria-expanded', String(dockOpen));
        space?.pad(dockOpen ? inner.scrollHeight : 0);
    };
    // A tap on the handle, or a swipe up or down anywhere on the panel. A swipe is no tap on what it began on.
    let from = null, swiped = false;
    handle.type = 'button'; handle.addEventListener('click', () => openDock(!dockOpen));
    panel.addEventListener('pointerdown', event => { swiped = false; from = event.target.closest('.cd-lift') ? null : event; if (event.target === handle) handle.setPointerCapture?.(event.pointerId); });
    panel.addEventListener('pointermove', event => {
        if (!from || event.pointerId !== from.pointerId) return;
        const x = event.clientX - from.clientX, y = event.clientY - from.clientY;
        if (Math.abs(y) < 18 || Math.abs(y) < Math.abs(x) * 1.3) return;
        from = null; swiped = true; openDock(y < 0);
    });
    for (const name of ['pointerup', 'pointercancel']) panel.addEventListener(name, () => { from = null; });
    panel.addEventListener('click', event => { if (!swiped) return; swiped = false; event.preventDefault(); event.stopPropagation(); }, true);
    fill(); lift.append(readButton(), promptButton(), noteButton()); inner.append(bar, line); fold.append(inner); panel.append(lift, handle, fold); dock.append(panel);
    return dock;
}

function moveEditor(item) {
    if (busy || pending) return;
    editing = item.key;
    const ids = archiveItems().map(x => x.key);
    const label = el('label', 'cd-field'); label.append(el('span', 'cd-field-label', `「${itemTitle(item, titleText(item, versionsOf(item)[0]), 40)}」을 몇 번째로 옮길까요?`));
    const input = el('input', 'cd-input'); input.type = 'number'; input.min = '1'; input.max = String(ids.length); input.value = String(ids.indexOf(item.key) + 1); input.inputMode = 'numeric';
    label.append(input);
    const save = () => {
        const n = Number(input.value);
        if (!Number.isInteger(n) || n < 1 || n > ids.length) { input.reportValidity(); return; }
        if (n === ids.indexOf(item.key) + 1) { editing = null; render(); return; }
        ids.splice(ids.indexOf(item.key), 1); ids.splice(n - 1, 0, item.key); commit('order', {order:ids});
    };
    input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); save(); } });
    formScreen('순서 이동', [label, el('p', 'cd-hint', `지금 보이는 정렬 기준으로 1~${ids.length}번째 위치입니다. 저장하면 ‘직접 정한 순서’로 바뀝니다. 편집 모드에서 손잡이를 끌어 옮길 수도 있어요.`)], () => { editing = null; render(); }, save);
    input.focus(); input.select();
}

// Relative luminance and contrast ratio (WCAG) of computed rgb()/rgba() colours.
function luminance(color) {
    const [r = 0, g = 0, b = 0] = (String(color).match(/[\d.]+/g) || []).map(Number);
    const channel = value => { value /= 255; return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
function contrast(a, b) {
    const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (light + 0.05) / (dark + 0.05);
}

// `tint` (a see-through colour) laid over a solid one.
function blended(under, tint) {
    const [r, g, b, a = 1] = (String(tint).match(/[\d.]+/g) || []).map(Number), below = (under.match(/[\d.]+/g) || []).map(Number);
    return `rgb(${[r, g, b].map((value, i) => Math.round(value * a + below[i] * (1 - a))).join(', ')})`;
}

// Reading space follows the live chat's computed font and background (read only; open() applies them).
function chatAppearance(settle = false) {
    const chat = document.querySelector('#chat');
    if (!chat) return {};
    const text = getComputedStyle(chat.querySelector('.mes_text') || chat);
    const out = {'--sl-chat-color':text.color, '--sl-chat-font':text.fontFamily, '--sl-chat-size':text.fontSize, '--sl-chat-line':text.lineHeight, '--sl-chat-spacing':text.letterSpacing};
    const layers = [], tints = [];
    let color = '';
    for (let node = chat; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.backgroundImage !== 'none') layers.push(style.backgroundImage);
        if (style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent') {
            layers.push(`linear-gradient(${style.backgroundColor}, ${style.backgroundColor})`);
            if (!style.backgroundColor.startsWith('rgba')) { color = style.backgroundColor; break; }
            tints.unshift(style.backgroundColor);
        }
    }
    const background = document.querySelector('#bg1');
    if (!color && background) { const style = getComputedStyle(background); if (style.backgroundImage !== 'none') layers.push(style.backgroundImage); color = style.backgroundColor; }
    // Themes with see-through panels (the chat shows a wallpaper) leave no solid colour to find. The text
    // colour then decides: a light page behind dark text and the other way round, so it always reads, with
    // the theme's own see-through colours over it as long as it still does.
    const opaque = color && !/^(?:transparent|rgba\(.*,\s*0(?:\.\d+)?\))$/.test(color);
    // A page its own text reads on is kept, even when the messages on it use a faint colour.
    const own = getComputedStyle(document.body).color;
    const readable = opaque && Math.max(contrast(color, text.color), contrast(color, own)) >= 3;
    if (!readable) {
        color = luminance(text.color) < 0.35 ? 'rgb(245, 242, 236)' : 'rgb(31, 32, 39)';
        const tinted = tints.filter(tint => tint.startsWith('rgba(')).reduce(blended, color);
        if (contrast(tinted, text.color) >= 3) color = tinted;
        layers.length = 0; // the translucent layers were part of what made it unreadable
    }
    // Themes that colour only the bubbles leave the text around them faint, and 별지 draws its smaller texts
    // fainter still: the page's own text colour then, or the same one moved away from the page until it reads.
    if (contrast(color, text.color) < 7) {
        const end = luminance(color) < 0.18 ? 'rgba(255, 255, 255, ' : 'rgba(0, 0, 0, ';
        let ink = contrast(color, own) > contrast(color, text.color) ? own : text.color;
        for (let step = 1; step <= 20 && contrast(color, ink) < 7; step++) ink = blended(ink, `${end}0.1)`);
        out['--sl-chat-color'] = ink;
    }
    out['--sl-base'] = color;
    out['--sl-layers'] = layers.length ? layers.join(',') : 'none';
    const message = chat.querySelector('.mes');
    if (message && settle) {
        // Right after a theme switch the message may still be fading: pause its transition for the read.
        // (Only then: the write makes the read restyle the whole page.)
        const transition = message.style.transition; message.style.transition = 'none';
        out['--sl-message-bg'] = getComputedStyle(message).backgroundColor;
        message.style.transition = transition;
    } else if (message) out['--sl-message-bg'] = getComputedStyle(message).backgroundColor;
    return out;
}

async function archiveFromMessage(button) {
    if (busy || pending || dialog?.open) return;
    const index = Number(button.closest('.mes')?.getAttribute('mesid'));
    const message = context().chat[index];
    if (!Number.isInteger(index) || !message) return;
    const swipes = await askSwipes([index]);
    if (swipes === null || busy || pending || dialog?.open) return;
    // The chat may have moved on while the question was up.
    if (context().chat[index] !== message) { globalThis.toastr?.warning('대화가 바뀌었습니다. 다시 눌러주세요.', '별지'); return; }
    openedChat = chatIdentity(context()); view = 'select'; snapshot = context().chat.slice(); selected = new Set([index]);
    await commit('archive', { swipes });
}
// Messages with other swipes: which of them to keep, as chat index → swipe numbers (true when there is
// nothing to choose). null when called off. Every swipe is listed with its text; unticked ones stay out of sight until a restore.
async function askSwipes(indices) {
    const ctx = context(), chat = ctx.chat;
    // Nothing to ask when archiving is about to be refused anyway (every message chosen, or a reply still coming).
    if (indices.length >= chat.length || isGenerating()) return true;
    const swiped = [...indices].sort((a, b) => a - b).filter(i => Array.isArray(chat[i]?.swipes) && chat[i].swipes.length > 1);
    if (!swiped.length || !canAsk(ctx)) return true;
    const box = el('div', 'sideleaf-pick'), lists = new Map();
    box.append(el('h3', 'sideleaf-pick-title', '보관할 스와이프'));
    for (const index of swiped) {
        const message = chat[index], count = message.swipes.length;
        const shown = Number.isInteger(message.swipe_id) && message.swipe_id >= 0 && message.swipe_id < count ? message.swipe_id : 0;
        const section = el('section', 'sideleaf-pick-message'), head = el('label', 'sideleaf-pick-head');
        const all = el('input'); all.type = 'checkbox'; all.checked = true; all.setAttribute('aria-label', '스와이프 모두 보관');
        const tally = el('span', 'sideleaf-pick-count');
        head.append(el('span', 'sideleaf-pick-name', `#${index}`), tally, all);
        section.append(head);
        const checks = message.swipes.map((text, at) => {
            const row = el('div', 'sideleaf-pick-row'), pick = el('label', 'sideleaf-pick-check');
            const check = el('input'); check.type = 'checkbox'; check.checked = true; check.setAttribute('aria-label', `스와이프 ${at + 1} 보관`);
            pick.append(check);
            const seen = at === shown ? message.extra?.display_text : message.swipe_info?.[at]?.extra?.display_text;
            const body = el('div', 'sideleaf-pick-text', plainText(typeof seen === 'string' && seen.trim() ? seen : text));
            body.tabIndex = 0; body.setAttribute('role', 'button'); body.title = '펼치기·접기';
            const unfold = () => body.classList.toggle('sideleaf-open');
            body.addEventListener('click', unfold);
            body.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); unfold(); } });
            row.append(el('span', 'sideleaf-pick-number', String(at + 1)), body, pick);
            section.append(row);
            return check;
        });
        const update = () => {
            const kept = checks.filter(check => check.checked).length;
            tally.textContent = `${kept}/${count}`;
            all.checked = kept === count;
        };
        // At least one stays: the message itself is what gets archived.
        for (const check of checks) check.addEventListener('change', () => { if (!checks.some(other => other.checked)) check.checked = true; update(); });
        all.addEventListener('change', () => { checks.forEach((check, at) => { check.checked = all.checked || at === shown; }); update(); });
        update();
        lists.set(index, checks);
        box.append(section);
    }
    const answer = await ctx.callGenericPopup(box, ctx.POPUP_TYPE.CONFIRM, '', { okButton: '보관', cancelButton: '취소', allowVerticalScrolling: true });
    if (answer !== 1 && answer !== true) return null;
    const keep = {};
    for (const [index, checks] of lists) keep[index] = checks.flatMap((check, at) => check.checked ? [at] : []);
    return keep;
}
// Message text for a quick look: markup and markdown marks out, line breaks kept.
function plainText(text) {
    return String(text ?? '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/[*~`]+/g, '').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim() || '(본문 없음)';
}
async function archiveSelected() {
    if (busy || pending) return;
    const picked = [...selected], before = context().chat;
    if (!picked.length) return;
    const swipes = await askSwipes(picked);
    if (swipes === null || busy || pending || context().chat !== before || picked.length !== selected.size || picked.some(i => !selected.has(i))) return;
    await commit('archive', { swipes });
}

// Same shape as SillyTavern's own message buttons (a Font Awesome glyph), so themes restyle it alike.
function messageButton() {
    const entry = el('div', 'sideleaf-archive-button mes_button fa-solid fa-star interactable');
    entry.tabIndex = 0; entry.setAttribute('role', 'button'); entry.title = '별지에 보관'; entry.setAttribute('aria-label', '별지에 보관');
    return entry;
}
// Inside the "…" group when there is one (where extension buttons belong, so themes that fold the
// row never put it in place of "…"), first in it; otherwise first in the button row.
// Whether the actions are folded behind "…" right now: read from a drawn message (theme and settings
// decide it); before any message is drawn, from SillyTavern's "expand message actions" setting.
function actionsFolded() {
    const row = [...document.querySelectorAll('#chat .mes[mesid] .mes_buttons')].at(-1);
    const hint = row?.querySelector(':scope > .extraMesButtonsHint');
    if (hint) return getComputedStyle(hint).display !== 'none';
    return !document.body.classList.contains('expandMessageActions');
}
// Folded: first inside the "…" group, where extension buttons belong (so it never takes the place of
// "…"). Shown inline: first in the whole row, so it stays at the left end.
function addButton(root, folded = actionsFolded()) {
    const box = root?.querySelector('.extraMesButtons'), row = root?.querySelector('.mes_buttons');
    const target = folded && box ? box : row || box;
    if (!target) return;
    // Extensions loading later prepend their own buttons too; move ours back to the front.
    const existing = root.querySelector('.sideleaf-archive-button');
    if (existing && existing === target.firstElementChild) return;
    target.prepend(existing || messageButton());
}
// Reading the theme's layout makes the browser recalculate the page's styles, which is slow on a busy
// SillyTavern page. So it is read only when the chat is (re)drawn or the setting changes, not for every
// new message; new messages already carry the button from the message template.
let folded = null;
function addMessageButtons(measure = false) {
    if (measure || folded === null) folded = actionsFolded();
    addButton(document.querySelector('#message_template .mes'), folded);
    for (const message of document.querySelectorAll('#chat .mes[mesid]')) addButton(message, folded);
}

const SETTINGS_KEY = 'sideleaf';
const settings = () => {
    const all = context().extensionSettings;
    if (!all) return { messageButton: true, qrSpace: true, scope: 'chat' };
    all[SETTINGS_KEY] ??= {};
    all[SETTINGS_KEY].messageButton ??= true;
    all[SETTINGS_KEY].qrSpace ??= true;
    all[SETTINGS_KEY].scope ??= 'chat';
    return all[SETTINGS_KEY];
};
// How many messages this chat keeps, read from the link stored with the chat (no file is read).
function storedCount(ctx = context()) {
    const pointer = ctx.chatMetadata?.[KEY];
    return pointer?.version === 2 ? Number(pointer.count) || 0 : Array.isArray(pointer?.items) ? pointer.items.length : 0;
}
// The other chats' count is remembered per character from the last time the character view loaded them.
const countKey = ctx => `sideleaf.others.${ctx.characters?.[ctx.characterId]?.avatar}`;
function rememberCharacterCount(ctx, count) {
    prefs.write(countKey(ctx), { chat: ctx.chatId, count });
}
function otherCount(ctx) {
    if (!characterScope(ctx)) return 0;
    if (others?.status === 'ready' && others.key === chatIdentity(ctx)) return others.items.length;
    // Saved while another chat was open, that count included this chat's; it only matters whether it is zero.
    return Number(prefs.read(countKey(ctx), {}).count) || 0;
}
// Wand menu: an outline star while nothing is kept, a filled one once something is.
function updateWandIcon() {
    const entry = document.getElementById('sideleaf-wand'), glyph = entry?.querySelector('.extensionsMenuExtensionButton');
    if (!glyph) return;
    const ctx = context(), count = storedCount(ctx) + otherCount(ctx);
    countAtLeast(currentBot(ctx)?.avatar, storedCount(ctx));
    entry.classList.toggle('sideleaf-new', Boolean(arrived)); document.getElementById('extensionsMenuButton')?.classList.toggle('sideleaf-new', Boolean(arrived));
    // SillyTavern bundles only the solid icon font, so the empty star is the solid one drawn as an outline.
    glyph.classList.toggle('sideleaf-empty-star', count === 0);
    entry.title = count ? '별지 보관함 열기' : '별지 보관함 열기 (아직 보관한 메시지 없음)';
}
function applySettings() {
    document.body.classList.toggle('sideleaf-no-message-button', !settings().messageButton);
    addMessageButtons(true);
}
// Archive-only files: a .json that 별지 can import again, or a plain .txt for reading elsewhere.
function exportItems(items, kind) {
    if (!items.length) { note('내보낼 항목을 골라주세요.', true); return; }
    const ctx = context(), base = backupName(target ? { chatId: target.name } : ctx, 'sideleaf').replace(/\.jsonl$/, '');
    let blob, name;
    if (kind === 'txt') {
        const text = items.map(item => {
            const version = chosenVersion(item, versionsOf(item));
            const meta = [speaker(item.message), numberLabel(item), new Date(item.archivedAt).toLocaleString()].filter(Boolean).join(' · ');
            return `${itemTitle(item, titleText(item, version))}\n${meta}\n\n${version.text}`;
        }).join('\n\n────────\n\n');
        blob = new Blob([text], { type: 'text/plain' }); name = `${base}.txt`;
    } else {
        blob = new Blob([JSON.stringify(exportArchiveData(currentDrawer(), items))], { type: 'application/json' }); name = `${base}.json`;
    }
    const url = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = url; link.download = name; link.hidden = true;
    (dialog || document.body).append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    note(`${items.length}개 항목을 내려받았습니다.`);
}
function importArchive() {
    if (isLocked()) return;
    const input = el('input'); input.type = 'file'; input.accept = '.json,application/json'; input.hidden = true;
    input.addEventListener('change', async () => {
        const file = input.files?.[0]; input.remove();
        if (!file) return;
        let data;
        try { data = JSON.parse(await file.text()); } catch { note('백업 파일을 읽지 못했습니다.', true); return; }
        if (data?.format !== 'sideleaf-archive-1') { note('별지 백업 파일이 아닙니다. 별지에서 받은 .json 파일을 골라주세요.', true); return; }
        let added;
        try { added = importPlan([], currentDrawer(), data, id).affected.length; } catch (error) { note(error.message, true); return; }
        // Everything in the file is already here: nothing to save.
        if (!added) { note('이미 모두 들어 있는 항목입니다.'); return; }
        commit('import', { data });
    });
    (dialog || document.body).append(input); input.click();
}
function searchScopeControl(locked, value = searchScope, onChange = null) {
    const wrap = el('span', 'cd-scope'); wrap.title = '검색 기준';
    const select = el('select'); select.setAttribute('aria-label', '검색 기준'); select.disabled = locked;
    for (const [key, text] of [['all', '통합'], ['title', '제목'], ['body', '본문']]) { const option = el('option', '', text); option.value = key; select.append(option); }
    select.value = value;
    const shown = el('span', '', select.selectedOptions[0]?.textContent ?? '통합');
    select.addEventListener('change', () => {
        if (onChange) { shown.textContent = select.selectedOptions[0]?.textContent ?? ''; onChange(select.value); return; }
        searchScope = select.value; turnToMatches(); prefs.set('sideleaf.searchScope', searchScope);
        page = 0; expanded.clear(); render();
    });
    wrap.append(shown, icon('down'), select);
    return wrap;
}

function settingsScreen() {
    if (busy || pending) return;
    editing = 'settings';
    dialog.classList.remove('cd-reading');
    const ctx = context();
    const bar = el('header', 'cd-header');
    const left = el('div', 'cd-brand');
    const back = () => { editing = null; render(); };
    left.append(iconButton('back', '돌아가기', back), el('h2', '', '설정'));
    bar.append(left);
    const body = el('div', 'cd-form cd-settings');
    const section = (title, ...nodes) => { const box = el('section', 'cd-setting'); box.append(el('h3', '', title), ...nodes); return box; };
    const toggle = el('label', 'cd-toggle');
    const listed = () => target ? [...(others?.status === 'ready' && others.key === othersKey() ? others.items : []), ...keptItems()] : archiveItems();
    const check = el('input'); check.type = 'checkbox'; check.checked = settings().messageButton;
    check.addEventListener('change', () => { settings().messageButton = check.checked; ctx.saveSettingsDebounced?.(); applySettings(); });
    toggle.append(check, el('span', '', '메시지 메뉴에 ★ 버튼 표시'));
    body.append(section('메시지 메뉴', toggle, el('p', 'cd-hint', '꺼도 별지 창의 ‘메시지 보관하기’에서 골라 보관할 수 있습니다.')));
    const qrLabel = el('label', 'cd-toggle'), qrCheck = el('input'); qrCheck.type = 'checkbox'; qrCheck.checked = settings().qrSpace;
    qrCheck.addEventListener('change', () => {
        settings().qrSpace = qrCheck.checked; ctx.saveSettingsDebounced?.();
        if (!qrCheck.checked) { arrived = null; updateWandIcon(); space?.drop(); }
    });
    qrLabel.append(qrCheck, el('span', '', 'QR 공간 사용'));
    body.append(section('QR 공간', qrLabel, el('p', 'cd-hint', '끄면 QR 탭이 사라집니다. 보관한 QR 결과는 그대로 남습니다.')));
    const scopeChoice = (value, text, hint) => {
        const label = el('label', 'cd-toggle cd-choice');
        const radio = el('input'); radio.type = 'radio'; radio.name = 'sideleaf-scope'; radio.value = value; radio.checked = settings().scope === value;
        radio.addEventListener('change', () => { if (!radio.checked) return; settings().scope = value; ctx.saveSettingsDebounced?.(); others = null; chatView = 'all'; updateWandIcon(); });
        const textBox = el('span', 'cd-choice-text'); textBox.append(el('span', '', text), el('small', '', hint));
        label.append(radio, textBox);
        return label;
    };
    body.append(section('보관함 보기',
        scopeChoice('chat', '채팅별', '지금 채팅에 보관한 메시지만 보여 줍니다.'),
        scopeChoice('character', '캐릭터별', '이 캐릭터의 모든 채팅에 보관한 메시지를 함께 보여 줍니다. 다른 채팅의 메시지를 대화로 되돌리려면 그 채팅을 엽니다.'),
        ...(ctx.groupId != null ? [el('p', 'cd-hint', '그룹 채팅에서는 언제나 채팅별로 보여 줍니다.')] : [])));
    const split = ctx.chatMetadata?.[KEY]?.version === 2;
    const backup = iconButton('download', '활성 채팅과 별지 전체를 JSONL 한 파일로 내려받기', exportArchive, '통합 백업 받기');
    const exportAll = iconButton('archive', `${target ? '이 봇' : '이 채팅'}의 별지 전체를 백업 파일(.json)로 내려받습니다. 불러오기로 다시 넣을 수 있습니다.`, () => exportItems(listed(), 'json'), '.json');
    const exportText = iconButton('doc', `${target ? '이 봇' : '이 채팅'}의 별지 전체를 읽기용 텍스트 파일(.txt)로 내려받습니다.`, () => exportItems(listed(), 'txt'), '.txt');
    const importButton = iconButton('upload', '별지 백업 파일(.json)을 이 채팅의 별지에 더합니다.', importArchive, '불러오기');
    exportAll.disabled = exportText.disabled = !listed().length;
    const fileRow = el('div', 'cd-setting-row'); fileRow.append(exportAll, exportText, ...(target ? [] : [importButton]));
    body.append(section(target ? `별지 백업 · ${target.name}` : '별지 백업', fileRow, el('p', 'cd-hint', `일부만 내보내려면 편집에서 항목을 고른 뒤 내보내기를 누릅니다.${target ? '' : ' 불러온 항목은 이 채팅의 별지에 더해집니다.'}`)));
    // The rest is about the open chat's own file.
    if (target) { show(bar, body, statusLine()); return; }
    const nodes = [el('p', 'cd-hint', split
        ? '이 채팅의 별지는 채팅 파일과 따로 저장되어 있어, 일반 채팅 내보내기에는 빠집니다. 다른 서버로 옮기거나 백업할 때는 통합 백업을 쓰세요.'
        : '이 채팅의 별지는 아직 채팅 파일 안에 있습니다. 분리 저장으로 바꾸면 평소 채팅 로딩이 가벼워지고, 보관·수정할 때도 자동으로 바뀝니다.'), backup];
    if (!split && currentDrawer().items.length) {
        const migrate = iconButton('split', '별지 본문을 채팅 파일 밖으로 분리해 저장', () => commit('migrate'), '분리 저장으로 바꾸기');
        migrate.disabled = isGenerating(); nodes.push(migrate);
    }
    body.append(section('백업 · 저장 방식', ...nodes));
    show(bar, body, statusLine());
}

// Runs as soon as the module loads, before the chat is drawn: the wand entry and the message
// button then appear together with SillyTavern's own, instead of after the chat has loaded.
let earlyDone = false;
function installEarly() {
    if (earlyDone) return;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;
    earlyDone = true;
    // Same markup as SillyTavern's own wand entries, so themes align the icon and label the same way.
    const container = el('div', 'extension_container interactable');
    const entry = el('div', 'list-group-item flex-container flexGap5 interactable');
    entry.id = 'sideleaf-wand'; entry.tabIndex = 0; entry.setAttribute('role', 'listitem'); entry.title = '별지 보관함 열기';
    // SillyTavern's bundled Font Awesome star, like every other entry: menu tweakers and themes
    // recognise and position font icons, but not custom SVGs.
    const glyph = el('div', 'fa-fw fa-solid fa-star extensionsMenuExtensionButton');
    entry.append(glyph, el('span', '', '별지'));
    entry.addEventListener('click', () => open());
    entry.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); } });
    container.append(entry); menu.append(container);
    // Unsupported host: keep only the menu entry (which explains why) and hook into nothing else.
    if (missingFeatures().length) return;
    applySettings();
    updateWandIcon();
    // The message template is copied for every message SillyTavern draws, so the button is part of
    // each message from the start (other extensions add theirs the same way).
    addButton(document.querySelector('#message_template .mes'));
    // One listener for every message, including ones drawn later.
    const activate = event => {
        const button = event.target instanceof Element ? event.target.closest('#chat .sideleaf-archive-button') : null;
        if (!button) return;
        if (event.type === 'keydown') { if (event.key !== 'Enter' && event.key !== ' ') return; event.preventDefault(); }
        archiveFromMessage(button);
    };
    document.addEventListener('click', activate);
    document.addEventListener('keydown', activate);
}

let initialized = false;
function initialize() {
    installEarly();
    if (initialized) return;
    initialized = true;
    if (!earlyDone) { console.warn('[Sideleaf] Wand menu unavailable'); return; }
    if (missingFeatures().length) { console.warn('[Sideleaf] Missing host features:', missingFeatures()); return; }
    const ctx = context();
    installQrSource(context);
    const on = (type, handler) => { if (ctx.eventTypes[type]) ctx.eventSource.on(ctx.eventTypes[type], handler); };
    let buttonsQueued = false;
    // Messages drawn before the template had the button (or by builds without a template) catch up here.
    // A short timer instead of requestAnimationFrame: rAF stalls while the tab is in the background.
    let measureNext = false;
    const queueButtons = measure => { measureNext ||= measure === true; if (buttonsQueued) return; buttonsQueued = true; setTimeout(() => { buttonsQueued = false; addMessageButtons(measureNext); measureNext = false; }, 16); };
    for (const event of ['CHARACTER_MESSAGE_RENDERED', 'USER_MESSAGE_RENDERED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'MORE_MESSAGES_LOADED']) on(event, () => queueButtons(false));
    on('CHAT_CHANGED', () => { queueButtons(true); updateWandIcon(); });
    for (const event of ['CHAT_CHANGED', 'CHAT_RENAMED', 'CHAT_DELETED', 'CHARACTER_RENAMED']) on(event, () => botChats.clear());
    on('CHARACTER_RENAMED', (from, to) => { if (!from || !to || from === to) return;
        const count = keptCounts()[from]; if (count) setCounts({ [from]: 0, [to]: count });
        moveChoices((avatar, chat) => [avatar === from ? to : avatar, chat]);
        keptResults.rename(from, to).catch(error => console.warn('[Sideleaf]', error));
        if (readNotes().some(note => note.bot === from)) writeNotes(readNotes().map(note => note.bot === from ? { ...note, bot: to } : note));
    });
    on('CHAT_RENAMED', data => {
        const [from, to] = [data?.oldFileName, data?.newFileName].map(name => String(name ?? '').replace(/\.jsonl$/, ''));
        if (data?.avatarId && !data.groupId && from && to && from !== to) moveChoices((avatar, chat) => [avatar, avatar === data.avatarId && chat === from ? to : chat]), keptResults.renameChat(data.avatarId, from, to).then(() => { if (kept?.avatar === data.avatarId) kept = null; }, error => console.warn('[Sideleaf]', error));
    });
    addMessageButtons(true);
    // Preview/dry-run generation also emits STARTED, sometimes without ENDED.
    // Read the core state instead of keeping a potentially stale event latch.
    // Only the generation-dependent controls change; rebuilding the list would reset scroll and drags.
    const updateGeneration = () => { if (dialog) setTimeout(refreshGenerationState, 0); };
    on('GENERATION_STARTED', updateGeneration);
    on('GENERATION_ENDED', updateGeneration);
    on('GENERATION_STOPPED', updateGeneration);
    on('CHAT_CHANGED', () => {
        if (!pending && !busy && (!dialog || openedChat !== chatIdentity(context()))) clearArchiveCache();
        if (openedChat !== chatIdentity(context()) && dialog) {
            if (pending) { note('채팅이 변경되었습니다. 저장 중이던 원래 채팅을 확인해주세요.', true); return; }
            // An unsaved title/body edit belongs to the previous chat; it cannot be saved here.
            close(true);
        }
    });
    if (ctx.SlashCommandParser && ctx.SlashCommand) ctx.SlashCommandParser.addCommandObject(ctx.SlashCommand.fromProps({
        name: 'sideleaf', callback: () => { open(); return ''; }, helpString: '현재 채팅의 메시지 보관함을 엽니다.',
    }));
}

installEarly();
const boot = context();
if (boot.eventTypes?.APP_READY && boot.eventSource) {
    boot.eventSource.on(boot.eventTypes.APP_READY, initialize);
    // Builds that do not replay APP_READY to late listeners: initialize once the UI is there anyway.
    setTimeout(initialize, 5000);
}
else initialize();
