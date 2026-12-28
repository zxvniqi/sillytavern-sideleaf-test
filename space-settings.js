// What a second SillyTavern asks the server for while it starts, put together from the modules of the one that
// is already open. Gathering the settings alone keeps the server busy for seconds, and it answers nothing else then.
const FILES = { script: 'script.js', openai: 'scripts/openai.js', textgen: 'scripts/textgen-settings.js', novel: 'scripts/nai-settings.js', kobold: 'scripts/kai-settings.js', horde: 'scripts/horde.js',
    backgrounds: 'scripts/backgrounds.js', instruct: 'scripts/instruct-mode.js', sysprompt: 'scripts/sysprompt.js', reasoning: 'scripts/reasoning.js', world: 'scripts/world-info.js', power: 'scripts/power-user.js',
    tags: 'scripts/tags.js', user: 'scripts/user.js', personas: 'scripts/personas.js', storage: 'scripts/util/AccountStorage.js', extensions: 'scripts/extensions.js', secrets: 'scripts/secrets.js',
    quick: 'scripts/extensions/quick-reply/src/QuickReplySet.js' };

// `quick`: whether quick replies are switched on. Loading their file would start them.
export async function openModules(at, quick = true) {
    const keys = Object.keys(FILES).filter(key => quick || key !== 'quick'), got = await Promise.all(keys.map(key => import(at(FILES[key])).catch(() => ({}))));
    return Object.fromEntries(keys.map((key, i) => [key, got[i]]));
}

// The settings as the server would give them, or null where something is not to be had: then it is asked.
// `own` is the settings file as an object whose parts still belong to the main page: read, or replaced, only.
export function gatherSettings(M, { themes, swipes }) {
    const { script, openai, textgen, novel, kobold, horde, power } = M;
    // Names come as a list; SillyTavern keeps them as { name: place in the list }.
    const names = found => Array.isArray(found) ? [...found] : Object.keys(found).sort((a, b) => found[a] - found[b]);
    // A preset not read yet stays that way: only looking at it would fetch it.
    const presets = list => Array.from({ length: list.length }, (_, i) => Object.getOwnPropertyDescriptor(list, i)?.get ? '{"__lazyPreset":true}' : JSON.stringify(list[i]));
    try {
        const own = {
            firstRun: false, accountStorage: M.storage.accountStorage.getState(), currentVersion: gatherVersion(M).pkgVersion, username: script.name1,
            active_character: script.active_character, active_group: script.active_group, user_avatar: M.personas.user_avatar, amount_gen: script.amount_gen, max_context: script.max_context, main_api: script.main_api,
            world_info_settings: M.world.getWorldInfoSettings(), textgenerationwebui_settings: textgen.textgenerationwebui_settings, swipes, horde_settings: horde.horde_settings, power_user: power.power_user,
            extension_settings: M.extensions.extension_settings, tags: M.tags.tags, tag_map: M.tags.tag_map, nai_settings: novel.nai_settings, kai_settings: kobold.kai_settings, oai_settings: openai.oai_settings,
            background: M.backgrounds.background_settings, proxies: openai.proxies, selected_proxy: openai.selected_proxy,
        };
        const all = {
            koboldai_settings: presets(kobold.koboldai_settings), koboldai_setting_names: names(kobold.koboldai_setting_names), world_names: [...M.world.world_names],
            novelai_settings: presets(novel.novelai_settings), novelai_setting_names: names(novel.novelai_setting_names), openai_settings: presets(openai.openai_settings), openai_setting_names: names(openai.openai_setting_names),
            textgenerationwebui_presets: presets(textgen.textgenerationwebui_presets), textgenerationwebui_preset_names: names(textgen.textgenerationwebui_preset_names),
            themes: themes.map(name => ({ name, __lazyFile: `${name}.json` })), movingUIPresets: [], instruct: M.instruct.instruct_presets, context: power.context_presets, sysprompt: M.sysprompt.system_prompts, reasoning: M.reasoning.reasoning_templates,
            quickReplyPresets: M.quick ? M.quick.QuickReplySet.list.map(set => set.toJSON()) : [], enable_extensions: true, enable_extensions_auto_update: false, enable_accounts: M.user.accountsEnabled,
        };
        if (Object.values(own).some(value => value === undefined) || Object.values(all).some(value => value === undefined) || !themes.length) return null;
        for (const kind of ['koboldai_setting', 'novelai_setting', 'openai_setting', 'textgenerationwebui_preset']) if (all[`${kind}s`].length !== all[`${kind}_names`].length) return null;
        // Copied at once: the main page goes on changing its own.
        for (const key of ['instruct', 'context', 'sysprompt', 'reasoning', 'quickReplyPresets']) all[key] = JSON.parse(JSON.stringify(all[key]));
        return { own, all };
    } catch { return null; }
}
// SillyTavern keeps the answer to /version only as the line it shows.
export function gatherVersion({ script }) {
    const found = /^SillyTavern (\S+)(?: '(.+)' \((\w+)\))?$/.exec(script.displayVersion ?? '');
    return found && script.CLIENT_VERSION ? { agent: script.CLIENT_VERSION, pkgVersion: found[1], gitBranch: found[2] ?? null, gitRevision: found[3] ?? null, isLatest: true } : null;
}
export function gatherExtensions({ extensions }) {
    const { extensionNames: names, extensionTypes: types, getExtensionManifest: manifest } = extensions;
    if (!names?.length || !types || !manifest) return null;
    return names.map(name => ({ name, type: types[name], manifest: manifest(name) }));
}
