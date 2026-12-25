import { toBase64 } from './archive-files.js';

// Results kept from the QR space, one file per bot. They live beside the chats instead of inside one, so
// keeping a result never touches a chat file, whichever chat is open.
const FORMAT = 'sideleaf-qr-1';

// The same bot always gives the same file name (cyrb53, twice with different seeds; not for security).
function digest(text, seed) {
    let a = 0xdeadbeef ^ seed, b = 0x41c6ce57 ^ seed;
    for (const byte of new TextEncoder().encode(text)) { a = Math.imul(a ^ byte, 2654435761); b = Math.imul(b ^ byte, 1597334677); }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36).padStart(11, '0');
}
export const keptFile = avatar => `sideleaf-qr-${digest(avatar, 0)}${digest(avatar, 7)}.json`;

const valid = item => typeof item?.id === 'string' && typeof item.chat === 'string' && item.message && typeof item.message === 'object';

export class KeptResults {
    constructor({ request = (...args) => fetch(...args), headers }) {
        this.request = request; this.headers = headers; this.tail = Promise.resolve();
    }
    // A bot without the file has kept nothing yet. Any other failure is an error: writing over a file that
    // could not be read would lose what is in it.
    async load(avatar) {
        const response = await this.request(`/user/files/${keptFile(avatar)}`, { headers: this.headers(), cache: 'no-store', signal: AbortSignal.timeout(30000) });
        if (response.status === 404) return [];
        if (!response.ok) throw new Error('QR 결과 파일을 읽지 못했습니다. 연결을 확인해주세요.');
        const data = await response.json();
        if (data?.format !== FORMAT || data.avatar !== avatar || !Array.isArray(data.items) || !data.items.every(valid)) throw new Error('QR 결과 파일의 내용이 올바르지 않아 그대로 두었습니다.');
        return data.items;
    }
    // Reads the file again, applies `edit(items)` and checks what was written. One change at a time.
    change(avatar, edit) {
        const next = this.tail.then(async () => {
            const items = edit(await this.load(avatar)), json = JSON.stringify({ format: FORMAT, avatar, items });
            const response = await this.request('/api/files/upload', { method: 'POST', headers: this.headers(), signal: AbortSignal.timeout(30000), body: JSON.stringify({ name: keptFile(avatar), data: toBase64(json) }) });
            if (!response.ok) throw new Error('QR 결과를 저장하지 못했습니다.');
            const saved = await this.load(avatar);
            if (JSON.stringify(saved) !== JSON.stringify(items)) throw new Error('QR 결과가 저장됐는지 확인하지 못했습니다.');
            return saved;
        });
        this.tail = next.catch(() => {});
        return next;
    }
    // Results belong to a chat by its file name, so they follow when it is renamed.
    async renameChat(avatar, from, to) {
        if ((await this.load(avatar)).some(item => item.chat === from)) await this.change(avatar, items => items.map(item => item.chat === from ? { ...item, chat: to } : item));
    }
    // A renamed bot has a new avatar file; what was kept moves along.
    async rename(from, to) {
        const items = await this.load(from);
        if (!items.length) return;
        await this.change(to, there => [...there, ...items.filter(item => !there.some(other => other.id === item.id))]);
        await this.change(from, () => []);
    }
}
