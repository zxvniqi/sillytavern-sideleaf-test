export const KEY = 'sideleaf_v1';
// The archive list, the reader's list and scroll reading show this many items per page.
export const PAGE_SIZE = 10;
// Picking messages out of a chat wants more on one page than reading the archive does.
export const PICK_PAGE_SIZE = 30;
// Fields the screen adds to an item while showing it; they are never stored or exported.
const VIEW_FIELDS = ['key', 'index', 'otherChat', 'kept', 'chat'];
// A copy as it would be saved. Extensions leave live objects with functions in a chat (SillyTavern's quick
// replies do, in the chat's own settings), which structuredClone refuses to copy.
export const plainCopy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const stored = item => { const copy = plainCopy(item); for (const name of VIEW_FIELDS) delete copy[name]; return copy; };

export function readDrawer(metadata) {
    const data = metadata?.[KEY];
    if (data === undefined) return { version: 1, revision: '', items: [] };
    if (!data || data.version !== 1 || !Array.isArray(data.items)) throw new Error('지원하지 않는 별지 데이터입니다. 원본은 변경하지 않았습니다.');
    // Imported or hand-edited files must not push an empty message back into the chat on restore.
    if (data.items.some(item => typeof item?.id !== 'string' || !item.message || typeof item.message !== 'object')) {
        throw new Error('별지 항목 일부가 손상되어 열지 않았습니다. 원본은 변경하지 않았습니다.');
    }
    if (data.folders !== undefined && (!Array.isArray(data.folders) || data.folders.some(folder => typeof folder?.id !== 'string' || typeof folder?.name !== 'string'))) {
        throw new Error('별지 폴더 정보가 손상되어 열지 않았습니다. 원본은 변경하지 않았습니다.');
    }
    return data;
}

// Folders are optional: { folders: [{id, name}] } on the drawer and `folder` (an id) on items.
// An item whose folder no longer exists simply counts as unfiled.
export function folderOf(drawer, item) {
    return drawer.folders?.some(folder => folder.id === item.folder) ? item.folder : '';
}

export function folderPlan(chat, drawer, action, idFactory) {
    const folders = [...(drawer.folders || [])];
    const name = String(action.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const exists = id => folders.some(folder => folder.id === id);
    let items = drawer.items, created = null;
    const move = (ids, folder) => {
        const picked = new Set(ids);
        if (!picked.size || [...picked].some(id => !drawer.items.some(item => item.id === id))) throw new Error('보관 항목이 바뀌었습니다. 다시 선택해주세요.');
        items = items.map(item => {
            if (!picked.has(item.id)) return item;
            const { folder: _, ...rest } = item;
            return folder ? { ...rest, folder } : rest;
        });
    };
    switch (action.type) {
        case 'create':
            if (!name) throw new Error('폴더 이름을 입력해주세요.');
            created = idFactory();
            folders.push({ id: created, name });
            if (action.ids?.length) move(action.ids, created);
            break;
        case 'rename': {
            if (!name) throw new Error('폴더 이름을 입력해주세요.');
            const at = folders.findIndex(folder => folder.id === action.id);
            if (at < 0) throw new Error('폴더가 바뀌었습니다. 다시 열어주세요.');
            folders[at] = { ...folders[at], name };
            break;
        }
        case 'remove': {
            // Only the folder goes; its items stay in 별지, unfiled.
            if (!exists(action.id)) throw new Error('폴더가 바뀌었습니다. 다시 열어주세요.');
            folders.splice(folders.findIndex(folder => folder.id === action.id), 1);
            items = items.map(item => { if (item.folder !== action.id) return item; const { folder: _, ...rest } = item; return rest; });
            break;
        }
        case 'move':
            if (action.folder && !exists(action.folder)) throw new Error('폴더가 바뀌었습니다. 다시 열어주세요.');
            move(action.ids || [], action.folder || '');
            break;
        default: throw new Error('지원하지 않는 폴더 작업입니다.');
    }
    return { chat: chat.slice(), drawer: { ...drawer, revision: idFactory(), folders, items }, folder: created };
}

export function itemTitle(item, text, limit = 80) {
    return item.title || preview({ mes: text }, limit);
}

// Swipes kept with an archived message: how many there are to turn through (1 when none), and the one
// that was showing when it was archived.
export const swipeCount = item => Array.isArray(item?.message?.swipes) && item.message.swipes.length > 1 ? item.message.swipes.length : 1;
export const savedSwipe = item => { const at = item?.message?.swipe_id; return Number.isInteger(at) && at >= 0 && at < swipeCount(item) ? at : 0; };
// The message as it shows, without its other swipes.
function withoutSwipes(message) {
    const { swipes: _, swipe_info: __, swipe_id: ___, ...rest } = message;
    return rest;
}

// Another swipe takes over as the one showing: its text, extras and dates, as SillyTavern does on a swipe.
function showSwipe(message, text, info) {
    const { display_text: _, ...extra } = message.extra ?? {};
    message.mes = text;
    message.extra = info?.extra ? plainCopy(info.extra) : extra;
    if (info?.send_date) message.send_date = info.send_date;
    for (const name of ['gen_started', 'gen_finished']) {
        if (info?.[name]) message[name] = info[name]; else delete message[name];
    }
}

// Which swipes of a message a choice keeps (the one showing when it names none), and which one is showing.
function chosenSwipes(message, keep) {
    const all = Array.isArray(message.swipes) ? message.swipes : [];
    const shown = Number.isInteger(message.swipe_id) && message.swipe_id >= 0 && message.swipe_id < all.length ? message.swipe_id : 0;
    const kept = [...new Set(keep)].filter(i => Number.isInteger(i) && i >= 0 && i < all.length).sort((a, b) => a - b);
    return { all, shown, kept: kept.length || !all.length ? kept : [shown] };
}
// What SillyTavern notes of a swipe, taken from the message showing it.
function showingInfo(message, info) {
    const own = { ...info, extra: plainCopy(message.extra ?? {}) };
    for (const name of ['send_date', 'gen_started', 'gen_finished']) if (message[name] !== undefined) own[name] = message[name];
    return own;
}
// The swipes a choice leaves out, each with its place (`at`) among all of them. An item carries them out
// of sight as `leftOut`, and a restore puts them back.
export function leftOutSwipes(message, keep) {
    const { all, shown, kept } = chosenSwipes(message, keep);
    if (all.length < 2) return [];
    return all.flatMap((text, at) => {
        if (kept.includes(at)) return [];
        const info = at === shown ? showingInfo(message, message.swipe_info?.[at]) : message.swipe_info?.[at];
        return [{ at, text, ...(info ? { info: plainCopy(info) } : {}) }];
    });
}
// The message as it goes back into the chat: its kept swipes and the ones left out, in their old order.
export function wholeMessage(item) {
    const message = plainCopy(item.message);
    const out = new Map((Array.isArray(item.leftOut) ? item.leftOut : []).filter(one => Number.isInteger(one?.at) && one.at >= 0 && typeof one.text === 'string').map(one => [one.at, one]));
    if (!out.size) return message;
    const many = Array.isArray(message.swipes) && message.swipes.length > 0;
    const texts = many ? message.swipes : [message.mes], infos = message.swipe_info, shown = many ? savedSwipe(item) : 0;
    const swipes = [], swipe_info = [];
    let next = 0;
    const put = (text, info) => { swipes.push(text); swipe_info.push(info ?? { extra: {} }); };
    const putKept = () => {
        if (next === shown) message.swipe_id = swipes.length;
        put(texts[next], infos?.[next] ?? (next === shown ? showingInfo(message) : undefined)); next++;
    };
    for (const at of [...out.keys()].sort((a, b) => a - b)) {
        while (swipes.length < at && next < texts.length) putKept();
        put(out.get(at).text, plainCopy(out.get(at).info));
    }
    while (next < texts.length) putKept();
    return Object.assign(message, { swipes, swipe_info });
}

// Only the chosen swipes of a message. When the one showing is not among them, the next kept one (or the
// last) shows instead; a single kept swipe leaves a plain message.
export function pickSwipes(message, keep) {
    const { all, shown, kept } = chosenSwipes(message, keep);
    if (all.length < 2 || kept.length === all.length) return message;
    const next = { ...message };
    if (!kept.includes(shown)) {
        const to = kept.find(i => i > shown) ?? kept.at(-1);
        showSwipe(next, all[to], message.swipe_info?.[to]);
        next.swipe_id = kept.indexOf(to);
    } else next.swipe_id = kept.indexOf(shown);
    if (kept.length === 1) return withoutSwipes(next);
    next.swipes = kept.map(i => all[i]);
    if (Array.isArray(message.swipe_info)) next.swipe_info = kept.map(i => message.swipe_info[i]);
    return next;
}

// `keepSwipes` false archives only the swipe that is showing; the others are dropped with the message.
// An object of chat index → swipe numbers shows just those of that message (all of the others');
// the rest stay with the item, out of sight, until it goes back into the chat.
export function archivePlan(chat, drawer, indices, idFactory, now = Date.now(), keepSwipes = true) {
    const ids = [...new Set(indices)].sort((a, b) => a - b);
    if (!ids.length || ids.some(i => !Number.isInteger(i) || i < 0 || i >= chat.length)) throw new Error('메시지 선택을 다시 확인해주세요.');
    // Keep at least one message: ST regenerates the greeting when an empty chat loads.
    if (ids.length === chat.length) throw new Error('대화에는 메시지를 하나 이상 남겨주세요.');
    const picked = new Set(ids);
    const leftOut = index => Array.isArray(keepSwipes?.[index]) ? leftOutSwipes(chat[index], keepSwipes[index]) : [];
    const added = ids.map(index => ({ index, out: leftOut(index) })).map(({ index, out }) => ({
        id: idFactory(), archivedAt: now, originalIndex: index,
        message: keepSwipes === true ? plainCopy(chat[index])
            : !keepSwipes ? withoutSwipes(plainCopy(chat[index]))
            : Array.isArray(keepSwipes[index]) ? pickSwipes(plainCopy(chat[index]), keepSwipes[index]) : plainCopy(chat[index]),
        ...(out.length ? { leftOut: out } : {}),
        ...(chat[index]?.extra?.sideleafSource ? { title: sourceTitle(chat[index].extra.sideleafSource) } : {}),
    }));
    return {
        chat: chat.filter((_, i) => !picked.has(i)),
        drawer: { ...drawer, revision: idFactory(), items: [...drawer.items, ...added] },
        affected: added,
    };
}

export function sourceTitle(source) {
    const subject = typeof source?.subject === 'string' ? source.subject.trim() : '';
    const label = typeof source?.label === 'string' ? source.label.trim() : '';
    // "QR name · input", so results of one QR with different subjects stay apart and recognisable.
    const title = label && subject && subject !== label ? `${label} · ${subject}` : subject || label;
    return title.replace(/\s+/g, ' ').slice(0, 160);
}

export function orderedItems(drawer, mode = 'desc') {
    // Stable chronological order: archive time first, then original array position.
    const chronological = drawer.items
        .map((item, index) => ({ item, index }))
        .sort((a, b) => (a.item.archivedAt - b.item.archivedAt) || a.index - b.index)
        .map(entry => entry.item);
    if (mode === 'asc') return chronological;
    if (mode !== 'manual' || !Array.isArray(drawer.order)) return chronological.reverse();
    // Manual order: unknown/duplicate ids are skipped; items added later come first, newest on top.
    const byId = new Map(drawer.items.map(item => [item.id, item]));
    const seen = new Set();
    const saved = [];
    for (const key of drawer.order) {
        if (!byId.has(key) || seen.has(key)) continue;
        seen.add(key);
        saved.push(byId.get(key));
    }
    return [...chronological.reverse().filter(item => !seen.has(item.id)), ...saved];
}

export function reorderPlan(chat, drawer, order, idFactory) {
    const keys = new Set(drawer.items.map(item=>item.id));
    if (order.length !== keys.size || new Set(order).size !== keys.size || order.some(key=>!keys.has(key))) throw new Error('보관 목록이 변경되었습니다. 순서를 다시 지정해주세요.');
    return { chat: chat.slice(), drawer: {...drawer, order:[...order], revision:idFactory()} };
}

// place 'end' appends; 'original' puts each message back at the index it had when archived.
// Archives are undone newest-first (each batch ascending), which rebuilds the exact order as long as
// the chat was not edited in between; positions past the current end fall back to the end.
export function restorePlan(chat, drawer, ids, idFactory, place = 'end') {
    const picked = new Set(ids);
    const restored = drawer.items.filter(item => picked.has(item.id));
    if (!restored.length || restored.length !== picked.size) throw new Error('보관 항목이 바뀌었습니다. 다시 선택해주세요.');
    const next = chat.slice();
    if (place === 'original') {
        const order = restored.map((item, index) => ({ item, index }))
            .sort((a, b) => (b.item.archivedAt - a.item.archivedAt) || (a.item.originalIndex - b.item.originalIndex) || a.index - b.index);
        for (const { item } of order) {
            const at = Number.isInteger(item.originalIndex) && item.originalIndex >= 0 ? Math.min(item.originalIndex, next.length) : next.length;
            next.splice(at, 0, wholeMessage(item));
        }
    } else next.push(...restored.map(wholeMessage));
    return {
        chat: next,
        drawer: { ...drawer, revision: idFactory(), items: drawer.items.filter(item => !picked.has(item.id)) },
        affected: restored,
    };
}

export function chatIdentity(context) {
    if (!context.chatId) return null;
    if (context.groupId != null) return JSON.stringify(['group', context.groupId, context.chatId]);
    const avatar = context.characters?.[context.characterId]?.avatar;
    return avatar ? JSON.stringify(['character', avatar, context.chatId]) : null;
}

// A readable one-line excerpt: code blocks, tags and markdown markers are dropped.
export function preview(message, limit = 160) {
    const text = String(message?.mes ?? '').slice(0, limit * 12)
        .replace(/```[\s\S]*?(?:```|$)/g, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/^[ \t]*(?:#{1,6}|>|[-*+])[ \t]+/gm, '')
        .replace(/[*~`]+/g, '')
        .replace(/\s+/g, ' ').trim();
    return text.slice(0, limit) || '(본문 없는 메시지)';
}

// The script most of a text is written in (Hangul, Latin, Han, kana, Cyrillic), markup and code left out;
// -1 when there is too little to tell.
const SCRIPTS = [/[\uac00-\ud7a3]/g, /[A-Za-z]/g, /[\u4e00-\u9fff]/g, /[\u3040-\u30ff]/g, /[\u0400-\u04ff]/g];
function mainScript(text) {
    const plain = String(text ?? '').replace(/<style[\s\S]*?<\/style>|```[\s\S]*?```|<[^>]*>/gi, ' ');
    const counts = SCRIPTS.map(script => plain.match(script)?.length ?? 0), most = Math.max(...counts);
    return most >= 20 ? counts.indexOf(most) : -1;
}

// `swipe` picks which kept swipe to read; the one archived as showing has every version, another has
// its own text and, when it was translated, its translation.
export function readingVersions(item, swipe = savedSwipe(item)) {
    const versions = [];
    if (swipe !== savedSwipe(item) && typeof item.message?.swipes?.[swipe] === 'string') {
        const text = item.message.swipes[swipe], shown = item.message.swipe_info?.[swipe]?.extra?.display_text;
        const label = (key, name) => item.swipeEdits?.[swipe]?.includes(key) ? `${name}(수정)` : name;
        if (typeof shown === 'string' && shown.trim() && shown !== text) versions.push({ key: 'translation', label: label('translation', '번역·표시문'), text: shown });
        versions.push({ key: 'original', label: label('original', '원문'), text });
        return versions;
    }
    // Versions changed in 별지 carry a "(수정)" mark so the edit stays visible.
    const label = (key, text) => item.editedKeys?.includes(key) ? `${text}(수정)` : text;
    const originals = [item.message?.mes, item.message?.extra?.display_text, item.screenText];
    // Reading copies from earlier releases stay readable; new edits change the version itself.
    if (typeof item.editedText === 'string' && !originals.includes(item.editedText)) versions.push({ key: 'edited', label: '수정본', text: item.editedText });
    const translated = item.message?.extra?.display_text;
    if (typeof translated === 'string' && translated.trim() && translated !== item.message.mes) versions.push({ key: 'translation', label: label('translation', '번역·표시문'), text: translated });
    // The original is rendered like the chat (formatting, regex screens), so it leads; the plain-text
    // screen capture stays available for display-only changes such as on-screen translations.
    const original = { key: 'original', label: label('original', '원문'), text: String(item.message?.mes ?? '') };
    const screen = item.screenText?.trim() && ![...versions, original].some(v => v.text === item.screenText) ? { key:'screen', label:label('screen', '보관 당시 화면'), text:item.screenText } : null;
    // A translation that was only on screen (nothing stored in the message) is what was being read, so it
    // leads: taken as one when the screen is in another script than the original.
    const from = mainScript(original.text), to = screen ? mainScript(screen.text) : -1;
    const screenFirst = screen && !versions.some(v => v.key === 'translation') && from >= 0 && to >= 0 && from !== to;
    versions.push(...(screenFirst ? [screen, original] : screen ? [original, screen] : [original]));
    return versions;
}

// `change` replaces the version being read ({key, text}); without it only the title changes.
// Editing the original rewrites the archived message itself, so a restore brings the edit back.
export function editPlan(chat, drawer, itemId, title, change, idFactory, now = Date.now()) {
    if (!drawer.items.some(item => item.id === itemId)) throw new Error('보관 항목이 변경되었습니다. 다시 열어주세요.');
    const update = item => {
        const next = { ...item, title: String(title).trim().slice(0, 160) };
        if (!change) return next;
        const text = String(change.text);
        if (Number.isInteger(change.swipe) && change.swipe !== savedSwipe(item)) {
            // Another kept swipe: its own text or translation changes, the showing message stays as it is.
            const message = plainCopy(item.message), at = change.swipe;
            if (typeof message.swipes?.[at] !== 'string') throw new Error('수정할 본문을 다시 골라주세요.');
            if (change.key === 'original') message.swipes[at] = text;
            else if (change.key === 'translation') {
                message.swipe_info = Array.isArray(message.swipe_info) ? message.swipe_info : [];
                message.swipe_info[at] = { ...message.swipe_info[at], extra: { ...message.swipe_info[at]?.extra, display_text: text } };
            } else throw new Error('수정할 본문을 다시 골라주세요.');
            // Which versions of the other swipes were changed, one entry per swipe ("(수정)" marks).
            const swipeEdits = message.swipes.map((_, i) => item.swipeEdits?.[i] ?? []);
            swipeEdits[at] = [...new Set([...swipeEdits[at], change.key])];
            return { ...next, message, swipeEdits, editedAt: now };
        }
        if (change.key === 'original' || change.key === 'translation') {
            // A new message object, so the archive stores a new payload and earlier saves stay intact.
            const message = plainCopy(item.message);
            if (change.key === 'original') {
                message.mes = text;
                // Keep the selected swipe in step with the message text, as SillyTavern does.
                if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id) && message.swipe_id in message.swipes) message.swipes[message.swipe_id] = text;
            } else message.extra = { ...message.extra, display_text: text };
            next.message = message;
        } else if (change.key === 'screen') {
            Object.assign(next, { screenText: text, screenTextComplete: true });
        } else if (change.key === 'edited') {
            next.editedText = text;
        } else throw new Error('수정할 본문을 다시 골라주세요.');
        return { ...next, editedAt: now, editedKeys: [...new Set([...(item.editedKeys || []), change.key])] };
    };
    const items = drawer.items.map(item => item.id === itemId ? update(item) : item);
    return { chat: chat.slice(), drawer: { ...drawer, revision: idFactory(), items } };
}

// A file of archived items only (all or some), independent of any chat. Folders travel by name.
export const ARCHIVE_FORMAT = 'sideleaf-archive-1';
export function exportArchiveData(drawer, items, now = Date.now()) {
    const used = new Set(items.map(item => folderOf(drawer, item)).filter(Boolean));
    const folders = (drawer.folders || []).filter(folder => used.has(folder.id));
    return { format: ARCHIVE_FORMAT, exportedAt: now, folders, items: items.map(stored) };
}
// Adds the items of such a file with new ids. Items already here (same message and archive time) are skipped,
// so importing the same file twice adds nothing; folders join an existing folder of the same name.
export function importPlan(chat, drawer, data, idFactory) {
    if (data?.format !== ARCHIVE_FORMAT || !Array.isArray(data.items)) throw new Error('별지 백업 파일이 아닙니다.');
    if (data.items.some(item => !item?.message || typeof item.message !== 'object')) throw new Error('백업 파일 일부가 손상되어 불러오지 않았습니다.');
    const folders = [...(drawer.folders || [])];
    const folderIds = new Map();
    for (const folder of Array.isArray(data.folders) ? data.folders : []) {
        if (typeof folder?.id !== 'string' || typeof folder?.name !== 'string') continue;
        const same = folders.find(existing => existing.name === folder.name);
        if (same) folderIds.set(folder.id, same.id);
        else { const id = idFactory(); folders.push({ id, name: folder.name.slice(0, 40) }); folderIds.set(folder.id, id); }
    }
    const seen = new Set(drawer.items.map(item => `${item.archivedAt}\u0000${JSON.stringify(item.message)}`));
    const added = [];
    for (const source of data.items) {
        const key = `${source.archivedAt}\u0000${JSON.stringify(source.message)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const { id: _, folder, ...rest } = stored(source);
        const item = { ...rest, id: idFactory(), archivedAt: Number.isFinite(source.archivedAt) ? source.archivedAt : Date.now() };
        if (folderIds.has(folder)) item.folder = folderIds.get(folder);
        added.push(item);
    }
    const next = { ...drawer, revision: idFactory(), items: [...drawer.items, ...added] };
    if (folders.length) next.folders = folders;
    return { chat: chat.slice(), drawer: next, affected: added };
}

// Removes one kept swipe. When it was the one showing, the next one (or the last) takes its place, as in SillyTavern.
export function deleteSwipePlan(chat, drawer, itemId, at, idFactory, now = Date.now()) {
    const item = drawer.items.find(entry => entry.id === itemId);
    if (!item || swipeCount(item) < 2 || !Number.isInteger(at) || typeof item.message.swipes[at] !== 'string') throw new Error('보관 항목이 바뀌었습니다. 다시 선택해주세요.');
    const message = plainCopy(item.message), shown = savedSwipe(item);
    message.swipes.splice(at, 1);
    if (Array.isArray(message.swipe_info)) message.swipe_info.splice(at, 1);
    let next = { ...item, message, editedAt: now };
    if (item.leftOut) {
        // The ones out of sight close up behind the removed one, so they still know their places.
        const places = new Set(item.leftOut.map(one => one.at));
        let place = 0;
        for (let left = at; places.has(place) || left > 0; place++) if (!places.has(place)) left--;
        next.leftOut = item.leftOut.map(one => one.at > place ? { ...one, at: one.at - 1 } : one);
    }
    if (item.swipeEdits) next.swipeEdits = item.swipeEdits.filter((_, i) => i !== at);
    if (at === shown) {
        const to = Math.min(at, message.swipes.length - 1);
        message.swipe_id = to;
        showSwipe(message, message.swipes[to], message.swipe_info?.[to]);
        // What was captured or rewritten for the removed text goes with it.
        const { screenText: __, screenTextComplete: ___, editedText: ____, editedKeys: _____, ...rest } = next;
        next = rest;
        if (next.swipeEdits?.[to]?.length) next.editedKeys = [...next.swipeEdits[to]];
    } else message.swipe_id = at < shown ? shown - 1 : shown;
    const items = drawer.items.map(entry => entry.id === itemId ? next : entry);
    return { chat: chat.slice(), drawer: { ...drawer, revision: idFactory(), items }, affected: [item] };
}

export function deletePlan(chat, drawer, ids, idFactory) {
    const picked = new Set(ids);
    const items = drawer.items.filter(item => !picked.has(item.id));
    if (!picked.size || drawer.items.length - items.length !== picked.size) throw new Error('보관 항목이 바뀌었습니다. 다시 선택해주세요.');
    const next = { ...drawer, revision: idFactory(), items };
    if (Array.isArray(drawer.order)) next.order = drawer.order.filter(key => !picked.has(key));
    return { chat: chat.slice(), drawer: next, affected: drawer.items.filter(item => picked.has(item.id)) };
}
