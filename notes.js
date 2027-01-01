// Notes for quick replies in the QR space: short texts, each switched on or off, that go to the AI only there.
// { id, name, text, on, bot: avatar or '' for every bot, at: 'end' | 'start' | 'four' }
export const NOTE_PLACES = [['end', '대화 맨 끝'], ['start', '대화 맨 앞'], ['four', '끝에서 4번째']];
const places = NOTE_PLACES.map(([key]) => key);

export function parseNotes(text) {
    let list;
    try { list = JSON.parse(text || '[]'); } catch { return []; }
    if (!Array.isArray(list)) return [];
    return list.filter(note => note && typeof note.id === 'string' && typeof note.text === 'string')
        .map(note => ({ id: note.id, name: String(note.name ?? ''), text: note.text, on: note.on !== false, bot: typeof note.bot === 'string' ? note.bot : '', at: places.includes(note.at) ? note.at : 'end' }));
}
export const notesFor = (notes, avatar) => notes.filter(note => !note.bot || note.bot === avatar);
export const noteName = note => note.name.trim() || note.text.trim().split('\n')[0].slice(0, 20) || '새 지시';

// What goes to the AI for this bot: one text per place, in the order of the list. A place without any is ''.
export function notePrompts(notes, avatar) {
    const on = notesFor(notes, avatar).filter(note => note.on && note.text.trim());
    return Object.fromEntries(places.map(at => [at, on.filter(note => note.at === at).map(note => note.text.trim()).join('\n\n')]));
}

// Kept results as one text for the AI, oldest first: [{ title, text }].
export function keptPrompt(items) {
    const pieces = items.filter(({ text }) => text.trim()).map(({ title, text }) => `<piece${title ? ` title="${title.replace(/["<>\s]+/g, ' ').trim()}"` : ''}>\n${text.trim()}\n</piece>`);
    return pieces.length ? `[Side pieces written earlier for this chat, oldest first. What is written next can build on them.]\n${pieces.join('\n')}` : '';
}

// The last message of a chat as a few plain words, to tell chats apart: without the AI's thinking, folded
// parts, code, and blocks in tags of the card's own (a status window), unless nothing else is there.
// show(text): the text as display regexes leave it.
export function chatText(raw, limit = 180, show = null) {
    const plain = text => text.replace(/<[^>]*>/g, ' ').replace(/^[ \t]*(?:#{1,6}|>|[-*+])[ \t]+/gm, '').replace(/[*~`]+/g, '').replace(/\s+/g, ' ').trim();
    const cut = text => text.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
        .replace(/<(think(?:ing)?|reasoning|style|script|details|svg)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ').replace(/```[\s\S]*?(?:```|$)/g, ' ');
    const html = /^(?:a|b|i|u|s|p|em|strong|span|div|font|center|small|big|sub|sup|mark|q|blockquote|ul|ol|li|h[1-6]|section|article|table|tbody|thead|tr|td|th|ruby|rt|rb|del|ins|main|header|footer|label)$/i;
    const own = text => text.replace(/<([A-Za-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1\s*>/g, (all, tag) => html.test(tag) ? all : ' ')
        // [HUD|a|b] and [BAR]…[/BAR] are drawn as panels too.
        .replace(/\[(?!(?:color|size|center|quote)\b)([A-Za-z]\w{3,})\][\s\S]*?\[\/\1\]/gi, ' ').replace(/\[[A-Za-z]\w*(?:\|[^\]|]*){2,}\]/g, ' ');
    const story = cut(String(raw ?? '')), bare = own(story);
    return [...(show ? [own(cut(show(bare)))] : []), bare, story, String(raw ?? '')].map(plain).find(text => text.length >= 12)?.slice(0, limit) ?? plain(story).slice(0, limit);
}
// SillyTavern writes either an ISO time or "August 5, 2026 11:41pm".
export const chatTime = value => Date.parse(value) || Date.parse(String(value ?? '').replace(/(\d)\s*([ap]m)\b/i, '$1 $2')) || Number(value) || 0;
