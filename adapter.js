/**
 * SillyTavern bridge for 砚台·人设馆.
 * The native persona store remains the source of truth.
 */
export const EXTENSION_ID = 'yantai-persona-studio';
let nativeModulePromise = null;
let cachedNativeModule = null;
let scriptModulePromise = null;
let cachedScriptModule = null;

export function getStContext(root = globalThis) {
  try {
    const getter = root?.SillyTavern?.getContext;
    const value = typeof getter === 'function' ? getter() : null;
    return value && typeof value === 'object' ? value : {};
  } catch (error) {
    console.warn('[砚台·人设馆] unable to read SillyTavern context', error);
    return {};
  }
}
export function getCurrentCharacter(context = getStContext()) {
  const index = Array.isArray(context?.characterId) ? context.characterId[0] : context?.characterId;
  return context?.characters?.[index] ?? context?.character ?? null;
}
export function getCurrentChat(context = getStContext()) { return context?.chat ?? context?.chatId ?? context?.chatName ?? null; }
export function getChatId(context = getStContext()) { return context?.chatId ?? context?.chat_id ?? context?.chatName ?? context?.chatMetadata?.chatId ?? context?.chat_metadata?.chat_id ?? null; }
export function getCharacterId(context = getStContext()) {
  const character = getCurrentCharacter(context);
  return character?.avatar ?? character?.id ?? (Array.isArray(context?.characterId) ? context.characterId[0] : context?.characterId) ?? null;
}
function fnv1a(value) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) { hash ^= value.charCodeAt(i); hash = Math.imul(hash, 0x01000193); }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
export function characterFingerprint(character = {}, context = {}) {
  const data = character?.data || character || {};
  const source = [character?.avatar, data?.name, data?.description, data?.personality, data?.scenario, data?.first_mes, data?.creator, data?.creator_notes].filter(value => value !== undefined && value !== null).join('\u001f');
  return 'card_' + fnv1a(source);
}
export function getCardFingerprint(context = getStContext()) { return characterFingerprint(getCurrentCharacter(context), context); }
// Prefer the native card/avatar file id. The full content fingerprint changes
// whenever a card is edited and therefore is only a legacy migration alias.
export function getStableCardKey(context = getStContext()) {
  const id = getCharacterId(context);
  return id ? 'card_id_' + encodeURIComponent(String(id)) : getCardFingerprint(context);
}

/**
 * Stable identity for a persona-assistant conversation. It deliberately uses
 * only the current card and chat, so a phone and a desktop open the same
 * conversation instead of creating device-specific silos. UI selection is
 * kept local to each browser; this key is only for shared records.
 */
export function personaTargetKey(target = {}) {
  const clean = value => String(value ?? '').trim().replace(/[|\s]+/g, '_') || 'none';
  return [clean(target.cardKey || target.cardFingerprint || 'no-card'), clean(target.chatId || target.chatKey || 'no-chat')].join('|');
}

export function threadMatchesTarget(thread = {}, target = {}) {
  if (!thread || typeof thread !== 'object') return false;
  const record = thread.target && typeof thread.target === 'object' ? thread.target : thread;
  const clean = value => String(value ?? '').trim();
  const cards = [record.cardKey, record.cardFingerprint, record.legacyCardKey].map(clean).filter(Boolean);
  const wantedCards = [target.cardKey, target.cardFingerprint, target.legacyCardKey].map(clean).filter(Boolean);
  const chat = clean(record.chatId || record.chatKey);
  const wantedChat = clean(target.chatId || target.chatKey);
  // SillyTavern can expose a card's content fingerprint before its avatar
  // file id is available, then switch to the stable id once the card finishes
  // loading. Treat those two identities as aliases for the same card so a
  // pending assistant response is not discarded during that transition.
  return Boolean(cards.length && wantedCards.length && chat && wantedChat
    && chat === wantedChat && cards.some(card => wantedCards.includes(card)));
}

function normalizeBinding(value) {
  if (!value) return null;
  if (typeof value === 'string') return value === 'none' ? { mode: 'none' } : { mode: 'bind', personaId: value };
  if (value.mode === 'none' || value.none === true) return { mode: 'none' };
  const personaId = value.personaId ?? value.id ?? value.persona ?? value.avatar;
  return personaId ? { mode: 'bind', personaId: String(personaId) } : null;
}
export function resolveBinding(bindings = {}, context = getStContext()) {
  const cardKey = bindings.cardKey ?? getCardFingerprint(context);
  const chatKey = bindings.chatKey ?? getChatId(context);
  const card = bindings.card?.[cardKey] ?? bindings.card;
  const chat = bindings.chat?.[chatKey] ?? bindings.chat;
  for (const [scope, binding] of [['session', normalizeBinding(bindings.session)], ['chat', normalizeBinding(chat)], ['card', normalizeBinding(card)], ['global', normalizeBinding(bindings.global)]]) {
    if (binding) return { ...binding, scope, cardKey, chatKey };
  }
  return { mode: 'none', scope: 'none', cardKey, chatKey };
}

export function getExtensionSettings(context = getStContext(), extensionId = EXTENSION_ID) { return context?.extensionSettings?.[extensionId] ?? {}; }
export async function saveExtensionSettings(patch = {}, context = getStContext(), extensionId = EXTENSION_ID) {
  await syncNativePersonasFromServer({ context, preferServer: false });
  const settings = context.extensionSettings ?? (context.extensionSettings = {});
  settings[extensionId] = { ...(settings[extensionId] ?? {}), ...patch };
  const saver = context.saveSettingsDebounced ?? context.saveSettings;
  if (typeof saver === 'function') await Promise.resolve(saver.call(context));
  return settings[extensionId];
}
export function getChatMetadata(context = getStContext()) { return context?.chatMetadata ?? context?.chat_metadata ?? {}; }
export async function saveChatMetadata(patch = {}, context = getStContext()) {
  const metadata = context.chatMetadata ?? context.chat_metadata ?? (context.chatMetadata = {});
  Object.assign(metadata, patch);
  const saver = context.saveMetadata ?? context.saveChatDebounced ?? context.saveChat;
  if (typeof saver === 'function') await Promise.resolve(saver.call(context));
  return metadata;
}

function powerSettings(context) { return context?.powerUserSettings ?? context?.power_user ?? context?.settings?.power_user ?? {}; }
async function emitNativeEvent(context, name, payload) {
  const type = context?.eventTypes?.[name] ?? context?.event_types?.[name] ?? name;
  if (context?.eventSource?.emit && type) await Promise.resolve(context.eventSource.emit(type, payload));
}
function descriptionRecord(value) {
  if (typeof value === 'string') return { description: value, title: '' };
  if (!value || typeof value !== 'object') return { description: '', title: '' };
  return { ...value, description: String(value.description ?? value.content ?? value.text ?? ''), title: String(value.title ?? ''), position: value.position, depth: value.depth, role: value.role };
}
const LOCAL_PERSONA_EDIT_GUARD_MS = 15000;
const locallyDeletedPersonas = new Set();
const locallyModifiedPersonas = new Map();
let lastLocalPersonaMutationAt = 0;
let knownExistingAvatars = null;
export function markPersonaDeletedLocally(id) {
  const key = String(id || '').trim();
  if (key) {
    locallyDeletedPersonas.add(key);
    locallyModifiedPersonas.delete(key);
  }
}
export function isPersonaDeletedLocally(id) {
  const key = String(id || '').trim();
  return Boolean(key && locallyDeletedPersonas.has(key));
}
export function markAvatarFileAdded(id) {
  const key = avatarFileName(id) || String(id || '').trim();
  if (key && knownExistingAvatars instanceof Set) {
    knownExistingAvatars.add(key);
  }
}
export function markAvatarFileRemoved(id) {
  const key = avatarFileName(id) || String(id || '').trim();
  if (key && knownExistingAvatars instanceof Set) {
    knownExistingAvatars.delete(key);
  }
}
export function markPersonaModifiedLocally(id, at = Date.now()) {
  const stamp = Number(at || Date.now()) || Date.now();
  lastLocalPersonaMutationAt = Math.max(lastLocalPersonaMutationAt, stamp);
  const key = String(id || '').trim();
  if (key) locallyModifiedPersonas.set(key, stamp);
}
export function isPersonaModifiedLocally(id, now = Date.now(), windowMs = LOCAL_PERSONA_EDIT_GUARD_MS) {
  const key = String(id || '').trim();
  if (!key) return false;
  const stamp = Number(locallyModifiedPersonas.get(key) || 0);
  if (!stamp) return false;
  if (now - stamp > windowMs) {
    locallyModifiedPersonas.delete(key);
    return false;
  }
  return true;
}
export function hasRecentLocalPersonaMutation(now = Date.now(), windowMs = LOCAL_PERSONA_EDIT_GUARD_MS) {
  return lastLocalPersonaMutationAt > 0 && (now - lastLocalPersonaMutationAt) <= windowMs;
}
export function clearLocalPersonaModificationsForTest() {
  locallyDeletedPersonas.clear();
  locallyModifiedPersonas.clear();
  lastLocalPersonaMutationAt = 0;
  knownExistingAvatars = null;
}
export function isPlaceholderPersonaName(name) {
  const cleanName = String(name ?? '').trim();
  return !cleanName || cleanName === '[Unnamed Persona]';
}
export function isPlaceholderPersonaBody(descriptor = {}) {
  const desc = descriptionRecord(descriptor);
  return !(
    String(desc.description || '').trim()
    || String(desc.title || '').trim()
    || String(desc.lorebook || '').trim()
  );
}
export function isPlaceholderPersonaRecord(name, descriptor = {}) {
  return isPlaceholderPersonaName(name) && isPlaceholderPersonaBody(descriptor);
}
/**
 * Merge server-side power_user.personas / persona_descriptions into the live
 * in-memory context before a stale tab saves settings or after it regains
 * focus. Never overwrites a real local persona with a [Unnamed Persona]
 * placeholder, and heals partial corruption when only the name or only the
 * description was lost.
 */
export function mergeNativePersonasFromPayload(rawSettings, { context = getStContext(), api = null, preferServer = false, excludeId = '', deletedIds = null } = {}) {
  const remotePower = rawSettings?.power_user ?? rawSettings?.powerUserSettings ?? rawSettings ?? {};
  const remotePersonas = remotePower?.personas && typeof remotePower.personas === 'object' ? remotePower.personas : null;
  if (!remotePersonas) return { changed: false, added: [], updated: [], removed: [] };
  const remoteDescriptions = remotePower?.persona_descriptions && typeof remotePower.persona_descriptions === 'object'
    ? remotePower.persona_descriptions
    : {};
  const settings = powerSettings(context);
  if (!settings || typeof settings !== 'object') return { changed: false, added: [], updated: [], removed: [] };
  settings.personas = settings.personas && typeof settings.personas === 'object' ? settings.personas : {};
  settings.persona_descriptions = settings.persona_descriptions && typeof settings.persona_descriptions === 'object'
    ? settings.persona_descriptions
    : {};
  const extMeta = rawSettings?.extension_settings?.[EXTENSION_ID]?.personaMeta
    || rawSettings?.extensionSettings?.[EXTENSION_ID]?.personaMeta
    || {};
  const tombstoneSet = new Set(deletedIds ? [...deletedIds].map(String) : []);
  for (const [metaId, metaVal] of Object.entries(extMeta)) {
    if (metaVal && Number(metaVal.deletedAt || 0) > Number(metaVal?.snapshot?.updatedAt || 0)) {
      tombstoneSet.add(String(metaId));
    }
  }
  const skipId = String(excludeId || '').trim();
  const now = Date.now();
  const added = [];
  const updated = [];
  const removed = [];
  for (const [avatarId, remoteNameRaw] of Object.entries(remotePersonas)) {
    const id = String(avatarId || '').trim();
    if (!id || id === skipId || locallyDeletedPersonas.has(id) || tombstoneSet.has(id)) continue;
    const locallyModified = isPersonaModifiedLocally(id, now);
    const allowPreferServer = Boolean(preferServer && !locallyModified);
    const remoteName = String(remoteNameRaw ?? id);
    const remoteDescRaw = remoteDescriptions[id];
    const remoteDesc = remoteDescRaw && typeof remoteDescRaw === 'object'
      ? { ...remoteDescRaw }
      : descriptionRecord(remoteDescRaw);
    const remoteNamePlaceholder = isPlaceholderPersonaName(remoteName);
    const remoteBodyPlaceholder = isPlaceholderPersonaBody(remoteDesc);
    const hasLocal = Object.prototype.hasOwnProperty.call(settings.personas, id);
    if (!hasLocal) {
      settings.personas[id] = remoteName;
      if (remoteDescRaw !== undefined) settings.persona_descriptions[id] = { ...remoteDesc };
      added.push(id);
      continue;
    }
    const localName = String(settings.personas[id] ?? id);
    const localDescRaw = settings.persona_descriptions[id];
    const localDesc = localDescRaw && typeof localDescRaw === 'object'
      ? localDescRaw
      : descriptionRecord(localDescRaw);
    const localNamePlaceholder = isPlaceholderPersonaName(localName);
    const localBodyPlaceholder = isPlaceholderPersonaBody(localDesc);
    let itemUpdated = false;
    if (localNamePlaceholder && !remoteNamePlaceholder) {
      settings.personas[id] = remoteName;
      itemUpdated = true;
    } else if (allowPreferServer && !remoteNamePlaceholder && localName !== remoteName) {
      settings.personas[id] = remoteName;
      itemUpdated = true;
    }
    if (localBodyPlaceholder && !remoteBodyPlaceholder) {
      settings.persona_descriptions[id] = { ...localDesc, ...remoteDesc };
      itemUpdated = true;
    } else if (allowPreferServer && !remoteBodyPlaceholder) {
      const localNorm = descriptionRecord(localDesc);
      const remoteNorm = descriptionRecord(remoteDesc);
      const changedBody = String(localNorm.description || '') !== String(remoteNorm.description || '')
        || String(localNorm.title || '') !== String(remoteNorm.title || '')
        || String(localNorm.lorebook || '') !== String(remoteNorm.lorebook || '')
        || localNorm.position !== remoteNorm.position
        || localNorm.depth !== remoteNorm.depth
        || localNorm.role !== remoteNorm.role;
      if (changedBody) {
        settings.persona_descriptions[id] = { ...localDesc, ...remoteDesc };
        itemUpdated = true;
      }
    }
    if (itemUpdated) updated.push(id);
  }
  const currentId = String(currentNativeId(context, api) || rawSettings?.user_avatar || '');
  for (const localId of Object.keys(settings.personas)) {
    if (!localId || localId === skipId || localId === currentId || isPersonaModifiedLocally(localId, now)) continue;
    if (Object.prototype.hasOwnProperty.call(remotePersonas, localId)) continue;
    if (locallyDeletedPersonas.has(localId) || tombstoneSet.has(localId)) {
      delete settings.personas[localId];
      delete settings.persona_descriptions[localId];
      removed.push(localId);
    }
  }
  if (currentId && (added.includes(currentId) || updated.includes(currentId)) && settings.persona_descriptions[currentId]) {
    settings.persona_description = String(settings.persona_descriptions[currentId].description ?? '');
    if (settings.persona_descriptions[currentId].lorebook !== undefined) {
      settings.persona_description_lorebook = String(settings.persona_descriptions[currentId].lorebook || '');
    }
  }
  return { changed: added.length > 0 || updated.length > 0 || removed.length > 0, added, updated, removed };
}
export async function syncNativePersonasFromServer({ context = getStContext(), api = null, preferServer = false, excludeId = '', deletedIds = null, timeoutMs = 4500 } = {}) {
  if (typeof globalThis.fetch !== 'function') return { ok: false, changed: false, added: [], updated: [], removed: [], raw: null };
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeoutGuard = timeoutMs > 0
    ? new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { controller?.abort(); } catch (_) {}
        reject(new Error('SETTINGS_FETCH_TIMEOUT'));
      }, timeoutMs);
    })
    : null;
  try {
    const getter = context?.getRequestHeaders || globalThis.getRequestHeaders;
    const headers = typeof getter === 'function' ? (getter.call(context, { omitContentType: false }) || {}) : {};
    const fetchPromise = Promise.resolve().then(() => globalThis.fetch('/api/settings/get', {
      method: 'POST',
      headers,
      cache: 'no-store',
      credentials: 'same-origin',
      ...(controller ? { signal: controller.signal } : {}),
    })).then(async response => {
      if (!response?.ok) return null;
      return response.json();
    });
    fetchPromise.catch(() => {});
    const payload = timeoutGuard ? await Promise.race([fetchPromise, timeoutGuard]) : await fetchPromise;
    if (!payload) return { ok: false, changed: false, added: [], updated: [], removed: [], raw: null };
    const raw = typeof payload?.settings === 'string' ? JSON.parse(payload.settings) : payload?.settings;
    if (!raw || typeof raw !== 'object') return { ok: false, changed: false, added: [], updated: [], removed: [], raw: null };
    const merged = mergeNativePersonasFromPayload(raw, { context, api, preferServer, excludeId, deletedIds });
    await syncActivePersonaUserName(context, api);
    return { ok: true, ...merged, raw };
  } catch (_) {
    return { ok: false, changed: false, added: [], updated: [], removed: [], raw: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
async function nativeApi() {
  if (cachedNativeModule) return cachedNativeModule;
  if (!nativeModulePromise) {
    nativeModulePromise = import('/scripts/personas.js')
      .catch(() => import(new URL('../../../personas.js', import.meta.url).href))
      .then(mod => {
        if (mod) cachedNativeModule = mod;
        else nativeModulePromise = null;
        return mod || null;
      })
      .catch(() => {
        nativeModulePromise = null;
        return null;
      });
  }
  return nativeModulePromise;
}
async function scriptApi() {
  if (cachedScriptModule) return cachedScriptModule;
  if (!scriptModulePromise) {
    scriptModulePromise = import('/script.js')
      .catch(() => import('/scripts/script.js'))
      .catch(() => import(new URL('../../../../script.js', import.meta.url).href))
      .then(mod => {
        if (mod) cachedScriptModule = mod;
        else scriptModulePromise = null;
        return mod || null;
      })
      .catch(() => {
        scriptModulePromise = null;
        return null;
      });
  }
  return scriptModulePromise;
}

export const PERSONA_TAG_PALETTE = [
  '#6e8577', // 苔青
  '#8b6f8e', // 烟紫
  '#b88454', // 琥珀
  '#a86762', // 陶红
  '#5f7f96', // 石青
  '#7a825d', // 橄榄
  '#967680', // 藕粉
  '#6b7280', // 黛灰
];

const SAFE_TAG_COLOR_RE = /^(?:#[0-9a-f]{3}|#[0-9a-f]{6}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)|hsl\(\s*\d{1,3}(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%\s*\))$/i;

export function normalizeTagColor(color, fallbackName = '') {
  const raw = String(color || '').trim();
  if (raw && SAFE_TAG_COLOR_RE.test(raw)) return raw;
  const seed = String(fallbackName || '').trim().toLocaleLowerCase();
  if (!seed) return PERSONA_TAG_PALETTE[0];
  const hash = parseInt(fnv1a(seed), 16) || 0;
  return PERSONA_TAG_PALETTE[hash % PERSONA_TAG_PALETTE.length];
}

export function contrastTagTextColor(color) {
  const raw = String(color || '').trim();
  let r = 110; let g = 133; let b = 119;
  const hex3 = raw.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
  const hex6 = raw.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  const rgb = raw.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i);
  if (hex3) {
    r = parseInt(hex3[1] + hex3[1], 16);
    g = parseInt(hex3[2] + hex3[2], 16);
    b = parseInt(hex3[3] + hex3[3], 16);
  } else if (hex6) {
    r = parseInt(hex6[1], 16);
    g = parseInt(hex6[2], 16);
    b = parseInt(hex6[3], 16);
  } else if (rgb) {
    r = Math.min(255, Number(rgb[1]) || 0);
    g = Math.min(255, Number(rgb[2]) || 0);
    b = Math.min(255, Number(rgb[3]) || 0);
  } else {
    return '#f8f6f2';
  }
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.62 ? '#1e1c1a' : '#f8f6f2';
}

export function normalizePersonaTagList(tags) {
  const items = Array.isArray(tags)
    ? tags
    : (typeof tags === 'string' ? tags.split(/[,，、;\n]+/) : []);
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const raw = typeof item === 'object' && item !== null ? item.name : item;
    const label = String(raw ?? '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 24);
    if (!label) continue;
    const key = label.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= 16) break;
  }
  return out;
}

export function normalizePersonaTagCatalog(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const byKey = new Map();
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const name = String(entry.name || '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 24);
    if (!name) continue;
    const key = name.toLocaleLowerCase();
    const updatedAt = Number(entry.updatedAt || entry.createdAt || 0) || 1;
    const prev = byKey.get(key);
    if (!prev || updatedAt >= prev.updatedAt) {
      byKey.set(key, {
        name,
        color: normalizeTagColor(entry.color, name),
        updatedAt,
      });
    }
  }
  return [...byKey.values()];
}

/**
 * Non-destructively read persona tags created by popular third-party SillyTavern
 * persona tag plugins (`XiaoBai20001212/persona-tags`, `LukaTheHero/SillyTavern-PersonaTools`,
 * and `Samueras/PersonaTags`) so existing tagged personas display immediately with zero migration.
 */
export function readExternalPersonaTags(context = getStContext(), scriptMod = cachedScriptModule) {
  const byPersonaId = {};
  const catalogByKey = new Map();
  const ext = context?.extensionSettings && typeof context.extensionSettings === 'object'
    ? context.extensionSettings
    : {};
  const sources = [
    ['persona-tags', ext.personaTags],
    ['persona-tags', ext['persona-tags']],
    ['PersonaTools', ext.PersonaTools],
    ['PersonaTools', ext['SillyTavern-PersonaTools']],
    ['PersonaTags', scriptMod?.settings],
    ['PersonaTags', context?.settings],
    ['PersonaTags', ext],
    ['PersonaTags', ext.PersonaTags],
  ];

  const seenObjects = new Set();
  for (const [sourceName, container] of sources) {
    if (!container || typeof container !== 'object' || seenObjects.has(container)) continue;
    seenObjects.add(container);
    const rawTags = Array.isArray(container.persona_tags)
      ? container.persona_tags
      : (Array.isArray(container.personaTags) ? container.personaTags : null);
    const rawMap = (container.persona_tag_map && typeof container.persona_tag_map === 'object' && !Array.isArray(container.persona_tag_map))
      ? container.persona_tag_map
      : ((container.personaTagMap && typeof container.personaTagMap === 'object' && !Array.isArray(container.personaTagMap))
        ? container.personaTagMap
        : ((container.tagMap && typeof container.tagMap === 'object' && !Array.isArray(container.tagMap))
          ? container.tagMap
          : null));
    const rawOrder = Array.isArray(container.tagOrder) ? container.tagOrder : null;
    if (!rawTags && !rawMap) continue;

    const idToDef = new Map();
    for (const rawDef of rawTags || []) {
      if (!rawDef || typeof rawDef !== 'object') continue;
      const name = String(rawDef.name || '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 24);
      if (!name) continue;
      const color = normalizeTagColor(rawDef.color, name);
      const idKey = rawDef.id !== undefined && rawDef.id !== null ? String(rawDef.id) : name;
      const def = { name, color, source: sourceName };
      idToDef.set(idKey, def);
      idToDef.set(name.toLocaleLowerCase(), def);
      const lower = name.toLocaleLowerCase();
      if (!catalogByKey.has(lower)) {
        catalogByKey.set(lower, def);
      }
    }

    if (rawOrder) {
      for (const orderedNameRaw of rawOrder) {
        const name = String(orderedNameRaw || '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 24);
        if (!name) continue;
        const lower = name.toLocaleLowerCase();
        if (!catalogByKey.has(lower)) {
          catalogByKey.set(lower, { name, color: normalizeTagColor('', name), source: sourceName });
        }
      }
    }

    if (!rawMap) continue;
    for (const [avatarIdRaw, assigned] of Object.entries(rawMap)) {
      const avatarId = String(avatarIdRaw || '').trim();
      if (!avatarId || !Array.isArray(assigned) || !assigned.length) continue;
      const list = byPersonaId[avatarId] || (byPersonaId[avatarId] = []);
      const existingLower = new Set(list.map(t => t.name.toLocaleLowerCase()));
      for (const token of assigned) {
        if (token === null || token === undefined) continue;
        const tokenStr = typeof token === 'object' ? String(token.id ?? token.name ?? '').trim() : String(token).trim();
        if (!tokenStr) continue;
        const resolved = idToDef.get(tokenStr) || idToDef.get(tokenStr.toLocaleLowerCase());
        const name = resolved
          ? resolved.name
          : (typeof token === 'object' && token.name ? String(token.name).trim().slice(0, 24) : (!rawTags?.length ? tokenStr.slice(0, 24) : ''));
        if (!name) continue;
        const lower = name.toLocaleLowerCase();
        if (existingLower.has(lower)) continue;
        existingLower.add(lower);
        const color = resolved
          ? resolved.color
          : normalizeTagColor(typeof token === 'object' ? token.color : '', name);
        const entry = { name, color, source: sourceName };
        list.push(entry);
        if (!catalogByKey.has(lower)) {
          catalogByKey.set(lower, entry);
        }
      }
    }
  }

  // Non-destructively support One-click Snapshot's built-in personaManager tags
  // (`extensionSettings.one_click_snapshot.personaManager.meta[avatarId].tags`, referencing global `tags`).
  const ocsMeta = ext.one_click_snapshot?.personaManager?.meta;
  const globalTags = Array.isArray(context?.tags)
    ? context.tags
    : (Array.isArray(scriptMod?.tags) ? scriptMod.tags : (Array.isArray(globalThis.tags) ? globalThis.tags : null));
  if (ocsMeta && typeof ocsMeta === 'object' && !Array.isArray(ocsMeta) && Array.isArray(globalTags) && globalTags.length) {
    const globalTagById = new Map();
    for (const rawTag of globalTags) {
      if (!rawTag || typeof rawTag !== 'object') continue;
      const name = String(rawTag.name || '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 24);
      if (!name) continue;
      const idKey = rawTag.id !== undefined && rawTag.id !== null ? String(rawTag.id) : '';
      if (!idKey) continue;
      globalTagById.set(idKey, { name, color: normalizeTagColor(rawTag.color, name), source: 'one-click-snapshot' });
    }
    for (const [avatarIdRaw, record] of Object.entries(ocsMeta)) {
      const avatarId = String(avatarIdRaw || '').trim();
      const tagIds = Array.isArray(record?.tags) ? record.tags : null;
      if (!avatarId || !tagIds?.length) continue;
      const list = byPersonaId[avatarId] || (byPersonaId[avatarId] = []);
      const existingLower = new Set(list.map(t => t.name.toLocaleLowerCase()));
      for (const tid of tagIds) {
        if (tid === null || tid === undefined) continue;
        const resolved = globalTagById.get(String(tid).trim());
        if (!resolved) continue;
        const lower = resolved.name.toLocaleLowerCase();
        if (!existingLower.has(lower)) {
          existingLower.add(lower);
          list.push(resolved);
        }
        if (!catalogByKey.has(lower)) {
          catalogByKey.set(lower, resolved);
        }
      }
    }
  }

  return { byPersonaId, catalog: [...catalogByKey.values()] };
}

function sanitizeExternalAvatarPath(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.length > 1024) return '';
  if (/^(?:javascript|vbscript|data):/i.test(raw)) return '';
  return raw;
}

/**
 * Non-destructively read the active external persona version (e.g. from
 * `dream-ice/sillytavern-one-click-snapshot`) for a persona avatar id.
 */
export function readExternalPersonaVersion(personaId = '', context = getStContext(), api = null) {
  const targetId = String(personaId || currentNativeId(context, api) || '').trim();
  if (!targetId) return null;
  const ext = context?.extensionSettings && typeof context.extensionSettings === 'object'
    ? context.extensionSettings
    : {};
  const ocs = ext.one_click_snapshot && typeof ext.one_click_snapshot === 'object'
    ? ext.one_click_snapshot
    : null;
  if (ocs) {
    const activeVersionId = String(ocs.activePersonaVersions?.[targetId] || '').trim();
    const versionList = Array.isArray(ocs.personaVersions?.[targetId]) ? ocs.personaVersions[targetId] : [];
    const matched = activeVersionId
      ? versionList.find(item => String(item?.id || '').trim() === activeVersionId) || null
      : null;
    if (matched) {
      let avatarPath = '';
      const hasGallery = Array.isArray(ext.userGalleryImages) && ext.userGalleryImages.length > 0;
      if (hasGallery) {
        const theme = String(globalThis.document?.getElementById?.('themes')?.value || 'default');
        const bound = ext.avatarThemeBindings?.[theme]?.[targetId];
        const cropped = bound ? ext.avatarThemeCrops?.[theme]?.[targetId]?.[bound] : '';
        avatarPath = sanitizeExternalAvatarPath(cropped || bound || '');
      } else {
        avatarPath = sanitizeExternalAvatarPath(matched.avatarPath || '');
      }
      return {
        source: 'one_click_snapshot',
        versionId: activeVersionId,
        name: String(matched.name || '').trim(),
        avatarPath,
      };
    }
  }
  const activeId = String(currentNativeId(context, api) || '').trim();
  if (activeId && activeId === targetId && typeof globalThis.document !== 'undefined') {
    const hintText = String(globalThis.document.getElementById?.('one_click_snapshot_persona_version_hint')?.textContent || '').trim();
    if (hintText) {
      return {
        source: 'one_click_snapshot',
        versionId: '',
        name: hintText,
        avatarPath: '',
      };
    }
  }
  return null;
}

/**
 * Compact deterministic fingerprint of the live native persona + external
 * active version so silent mutations (such as same-avatar version switches
 * where SillyTavern's setUserAvatar returns early without emitting events)
 * can be detected accurately.
 */
export function readLiveNativePersonaSignature(context = getStContext(), api = null) {
  const native = readNativePersona(context, api);
  const id = String(native?.id || '').trim();
  const extVer = id ? readExternalPersonaVersion(id, context, api) : null;
  return JSON.stringify([
    id,
    String(native?.name || ''),
    String(native?.title || ''),
    String(native?.description || ''),
    String(native?.lorebook || ''),
    native?.position ?? null,
    native?.depth ?? null,
    native?.role ?? null,
    String(extVer?.versionId || ''),
    String(extVer?.name || ''),
    String(extVer?.avatarPath || ''),
  ]);
}

function avatarFileName(value) {
  let raw = String(value || '').trim();
  if (!raw) return '';
  const looksLikePathOrUrl = /[\\/]/.test(raw) || /^https?:/i.test(raw);
  if (looksLikePathOrUrl) {
    raw = raw.split(/[?#]/, 1)[0].replace(/\\/g, '/');
  }
  try { raw = decodeURIComponent(raw); } catch (_) { /* keep the original path */ }
  if (looksLikePathOrUrl) {
    const marker = raw.toLowerCase().lastIndexOf('/user avatars/');
    if (marker >= 0) raw = raw.slice(marker + '/user avatars/'.length);
    return raw.split('/').filter(Boolean).pop() || '';
  }
  return raw;
}

const AVATAR_BUST_STORAGE_KEY = 'yantai-persona-studio.avatar-bust.v1';
const avatarBustMemory = new Map();
let avatarBustHydrated = false;
function hydrateAvatarBustMemory() {
  if (avatarBustHydrated) return;
  avatarBustHydrated = true;
  try {
    const raw = globalThis.sessionStorage?.getItem?.(AVATAR_BUST_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object') {
      for (const [key, value] of Object.entries(parsed)) {
        const num = Number(value) || 0;
        if (key && num > 0) avatarBustMemory.set(key, num);
      }
    }
  } catch (_) { /* ignore storage quota or private-mode errors */ }
}
function persistAvatarBustMemory() {
  try {
    const payload = {};
    for (const [key, value] of avatarBustMemory.entries()) payload[key] = value;
    globalThis.sessionStorage?.setItem?.(AVATAR_BUST_STORAGE_KEY, JSON.stringify(payload));
  } catch (_) { /* ignore storage quota or private-mode errors */ }
}
export function bustPersonaAvatarCache(file, stamp = Date.now()) {
  hydrateAvatarBustMemory();
  const key = avatarFileName(file) || String(file || '').trim();
  if (!key) return 0;
  const prev = avatarBustMemory.get(key) || 0;
  const next = Math.max(Number(stamp) || Date.now(), prev + 1);
  avatarBustMemory.set(key, next);
  persistAvatarBustMemory();
  return next;
}
export function getPersonaAvatarCacheBust(file) {
  hydrateAvatarBustMemory();
  const key = avatarFileName(file) || String(file || '').trim();
  return key ? (avatarBustMemory.get(key) || 0) : 0;
}
export function clearPersonaAvatarCacheBustForTest() {
  avatarBustMemory.clear();
  avatarBustHydrated = true;
  try { globalThis.sessionStorage?.removeItem?.(AVATAR_BUST_STORAGE_KEY); } catch (_) {}
}
function refreshNativeDomAvatarImages(avatarId, bust, context, native) {
  const cleanId = avatarFileName(avatarId) || String(avatarId || '').trim();
  if (!cleanId || !bust) return;
  const thumbSrc = '/thumbnail?type=persona&file=' + encodeURIComponent(cleanId) + '&v=' + bust;
  const blocks = globalThis.document?.querySelectorAll?.('#user_avatar_block .avatar-container') || [];
  for (const container of blocks) {
    if (String(container?.getAttribute?.('data-avatar-id') || '') !== cleanId) continue;
    const img = container.querySelector?.('img');
    if (img) img.src = thumbSrc;
  }
  if (String(currentNativeId(context, native) || '') === cleanId) {
    const chatImgs = globalThis.document?.querySelectorAll?.('.mes[is_user="true"]:not([force_avatar="true"]) .avatar img') || [];
    for (const img of chatImgs) {
      img.src = thumbSrc;
    }
  }
}

async function nativeAvatarUrl(file, context = {}, native = null) {
  const avatarId = avatarFileName(file);
  if (!avatarId) return '';
  try {
    const url = await Promise.resolve(context?.getThumbnailUrl?.('persona', avatarId));
    if (url) return String(url);
  } catch (_) { /* use the stable thumbnail fallback below */ }
  try {
    const url = await Promise.resolve(native?.getUserAvatar?.(avatarId));
    if (url) return String(url);
  } catch (_) { /* use the stable thumbnail fallback below */ }
  return '/thumbnail?type=persona&file=' + encodeURIComponent(avatarId);
}
function originalAvatarUrl(file) {
  const avatarId = avatarFileName(file);
  return avatarId ? '/User Avatars/' + encodeURIComponent(avatarId) : '';
}

function fileToBase64(file) {
  return file.arrayBuffer().then(buffer => {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
    }
    return btoa(binary);
  });
}

function detectImageMimeFromBytes(bytes, fallbackType = '') {
  if (bytes && bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
    if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
  }
  const clean = String(fallbackType || '').trim().toLowerCase();
  if (clean.startsWith('image/')) return clean;
  return 'image/png';
}

function extensionForImageMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
  if (m.includes('webp')) return '.webp';
  if (m.includes('gif')) return '.gif';
  if (m.includes('bmp')) return '.bmp';
  return '.png';
}

/**
 * Materialize any Blob/File (especially an iOS Safari IndexedDB Blob) into a
 * fresh RAM-backed File with accurate MIME type and clean ASCII filename.
 * Prevents iOS WebKit FormData stream truncation (which triggers Express/multer
 * HTTP 500 Internal Server Error) and non-ASCII filename encoding issues.
 */
async function materializeAvatarUploadFile(rawFile) {
  if (!rawFile || typeof rawFile.arrayBuffer !== 'function') {
    throw new Error('请选择一个图片文件。');
  }
  let buffer;
  try {
    buffer = await rawFile.arrayBuffer();
  } catch {
    throw new Error('无法读取该图片内容（可能已被浏览器清理缓存），请重新导入后再试。');
  }
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('图片内容为空或已失效，请重新导入后再试。');
  }
  const bytes = new Uint8Array(buffer);
  const mime = detectImageMimeFromBytes(bytes, rawFile.type);
  const fileName = `avatar${extensionForImageMime(mime)}`;
  if (typeof File === 'function') {
    return new File([bytes], fileName, { type: mime });
  }
  const blob = new Blob([bytes], { type: mime });
  try { Object.defineProperty(blob, 'name', { value: fileName }); } catch (_) { /* ignore */ }
  return blob;
}

function buildMultipartRequestHeaders(getHeaders) {
  const raw = typeof getHeaders === 'function' ? getHeaders({ omitContentType: true }) : {};
  const headers = raw && typeof raw === 'object' ? { ...raw } : {};
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'content-type') delete headers[key];
  }
  return headers;
}

async function formatUploadHttpError(prefix, response) {
  const statusPart = response?.status ? `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}` : (response?.statusText || '请求失败');
  let detail = '';
  try {
    const text = typeof response?.text === 'function' ? await response.text() : '';
    detail = String(text || '')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);
  } catch (_) { /* ignore body read error */ }
  return detail && detail.toLowerCase() !== String(response?.statusText || '').toLowerCase()
    ? `${prefix}（${statusPart}）：${detail}`
    : `${prefix}（${statusPart}）`;
}

async function reencodeImageToCleanPng(file) {
  if (typeof document === 'undefined' || typeof Image === 'undefined' || typeof URL?.createObjectURL !== 'function') {
    return null;
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const node = new Image();
      node.onload = () => resolve(node);
      node.onerror = () => reject(new Error('decode failed'));
      node.src = objectUrl;
    });
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (!w || !h) return null;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx2d = canvas.getContext?.('2d');
    if (!ctx2d) return null;
    ctx2d.drawImage(img, 0, 0, w, h);
    const pngBlob = await new Promise(resolve => {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob(b => resolve(b || null), 'image/png');
      } else {
        resolve(null);
      }
    });
    if (!pngBlob || !pngBlob.size) return null;
    return await materializeAvatarUploadFile(pngBlob);
  } catch {
    return null;
  } finally {
    try { URL.revokeObjectURL(objectUrl); } catch (_) { /* ignore */ }
  }
}

/**
 * Upload an image through SillyTavern's own avatar endpoint.  Keeping this
 * here (rather than storing a blob URL only in the extension) means the image
 * survives reloads and can be used by the native persona store.  The crop
 * dialog and crop query are the same ones used by personas.js.
 */
export async function uploadNativeAvatar(file, { resizePrompt = true, overwriteName = '', createPersona = true, context = getStContext() } = {}) {
  // IndexedDB may restore a Blob from another realm (or an evicted iOS WebKit
  // Blob handle), so always materialize fresh in-memory bytes first.
  if (!file || typeof file.arrayBuffer !== 'function') throw new Error('请选择一个图片文件。');
  if (!overwriteName && createPersona === false) throw new Error('应用头像时必须指定已有的人设。');
  const safeSourceFile = await materializeAvatarUploadFile(file);
  const [native, popupModule, utilsModule, scriptModule] = await Promise.all([
    nativeApi(),
    import('/scripts/popup.js').catch(() => ({})),
    import('/scripts/utils.js').catch(() => ({})),
    scriptApi().then(mod => mod || {}),
  ]);
  const { Popup, POPUP_TYPE } = popupModule;
  const getBase64Async = utilsModule.getBase64Async;
  const ensureImageFormatSupported = utilsModule.ensureImageFormatSupported;
  const power = powerSettings(context);
  let url = '/api/avatars/upload';
  if (resizePrompt && !power.never_resize_avatars && typeof Popup === 'function' && POPUP_TYPE?.CROP && typeof getBase64Async === 'function') {
    const dataUrl = await getBase64Async(safeSourceFile);
    const dialog = new Popup('设置头像裁切位置', POPUP_TYPE.CROP, '', { cropImage: dataUrl });
    const result = await dialog.show();
    if (!result) return { cancelled: true };
    if (dialog.cropData !== undefined) url += `?crop=${encodeURIComponent(JSON.stringify(dialog.cropData))}`;
  }
  const convertedFile = typeof ensureImageFormatSupported === 'function'
    ? await ensureImageFormatSupported(safeSourceFile)
    : safeSourceFile;
  const uploadFile = convertedFile === safeSourceFile
    ? safeSourceFile
    : await materializeAvatarUploadFile(convertedFile);
  const getHeaders = scriptModule.getRequestHeaders || context?.getRequestHeaders || globalThis.getRequestHeaders;
  const sendUpload = async candidateFile => {
    const formData = new FormData();
    formData.append('avatar', candidateFile, candidateFile.name || 'avatar.png');
    if (overwriteName) formData.append('overwrite_name', overwriteName);
    const headers = buildMultipartRequestHeaders(getHeaders);
    return await fetch(url, { method: 'POST', headers, cache: 'no-cache', body: formData });
  };
  let response = await sendUpload(uploadFile);
  // 若服务端 Jimp 因 iOS Display-P3/EXIF/特殊压缩格式或异常图元数据拒收，自动本地重编码为干净标准 PNG 重试一次（保持像素尺寸不变以精确兼容 crop 坐标）
  if (!response.ok && response.status >= 400 && response.status < 600) {
    const cleanPng = await reencodeImageToCleanPng(uploadFile);
    if (cleanPng) {
      const retryResp = await sendUpload(cleanPng);
      if (retryResp.ok) response = retryResp;
    }
  }
  if (!response.ok) throw new Error(await formatUploadHttpError('头像上传失败', response));
  const data = await response.json().catch(() => ({}));
  const avatarId = String(data?.path || data?.file || overwriteName || '');
  if (!avatarId) throw new Error('酒馆没有返回头像文件名。');
  markAvatarFileAdded(avatarId);
  let bust = 0;
  if (overwriteName) {
    const cleanKey = avatarFileName(avatarId) || avatarId;
    const isExistingPersona = Boolean(resizePrompt || Object.prototype.hasOwnProperty.call(power?.personas || {}, cleanKey));
    if (isExistingPersona) {
      bust = bustPersonaAvatarCache(cleanKey);
      markPersonaModifiedLocally(cleanKey);
    }
    await fetch('/User Avatars/' + encodeURIComponent(avatarId), { cache: 'reload' }).catch(() => {});
    await fetch('/thumbnail?type=persona&file=' + encodeURIComponent(avatarId), { cache: 'reload' }).catch(() => {});
    if (bust) refreshNativeDomAvatarImages(cleanKey, bust, context, native);
  } else {
    // Match changeUserAvatar(): refresh the native list before opening the
    // name/description prompt, then focus the newly-created persona.
    await native?.getUserAvatars?.(false);
    if (createPersona && typeof native?.createPersona === 'function') await native.createPersona(avatarId);
  }
  // A rendered avatar-list refresh calls addMissingPersonas() in SillyTavern.
  // The overwrite path already targets an existing persona, so only refresh
  // the raw list here; this avoids turning an unrelated gallery file into a
  // new [Unnamed Persona].
  await native?.getUserAvatars?.(false, avatarId);
  if (bust) await emitNativeEvent(context, 'PERSONA_UPDATED', avatarId);
  return { avatarId, bust, created: !overwriteName && createPersona };
}

/**
 * Store a gallery image in SillyTavern's per-user image directory.  The
 * avatar endpoint must never be used here: getUserAvatars() treats every file
 * in User Avatars as a persona and silently creates [Unnamed Persona] records.
 * The image endpoint is shared across clients but is not enumerated by the
 * persona manager.
 */
export async function uploadGalleryAsset(file, { assetId = '', context = getStContext() } = {}) {
  if (!file || typeof file.arrayBuffer !== 'function') throw new Error('请选择一个图片文件。');
  const utilsModule = await import('/scripts/utils.js').catch(() => ({}));
  const scriptModule = (await scriptApi()) || {};
  const ensureImageFormatSupported = utilsModule.ensureImageFormatSupported;
  const convertImageFile = utilsModule.convertImageFile;
  let uploadFile = typeof ensureImageFormatSupported === 'function' ? await ensureImageFormatSupported(file) : file;
  let mime = String(uploadFile.type || file.type || 'image/png').toLowerCase();
  if (!/^image\/(?:png|jpe?g|webp|gif|bmp|jfif)$/i.test(mime)) {
    if (typeof convertImageFile !== 'function') throw new Error('酒馆当前版本不支持这种图片格式，请改用 PNG、JPG、WEBP、GIF 或 BMP。');
    uploadFile = await convertImageFile(uploadFile, 'image/png');
    mime = 'image/png';
  }
  const ext = mime.includes('jpeg') || mime.includes('jpg') ? '.jpg'
    : mime.includes('webp') ? '.webp'
      : mime.includes('gif') ? '.gif'
        : mime.includes('bmp') ? '.bmp'
          : mime.includes('jfif') ? '.jfif' : '.png';
  const base = String(assetId || file.name || `asset-${Date.now()}`)
    .replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90) || `asset-${Date.now()}`;
  const overwriteName = `ytps-${base}${ext}`;
  const encoded = await fileToBase64(uploadFile);
  const getHeaders = scriptModule.getRequestHeaders || context?.getRequestHeaders || globalThis.getRequestHeaders;
  const headers = typeof getHeaders === 'function' ? getHeaders() : {};
  headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/images/upload', {
    method: 'POST', headers, cache: 'no-cache',
    body: JSON.stringify({ image: encoded, format: ext.slice(1), filename: overwriteName }),
  });
  if (!response.ok) throw new Error(`图库上传失败：${response.statusText}`);
  const result = await response.json().catch(() => ({}));
  const returnedPath = String(result?.path || `/user/images/${encodeURIComponent(overwriteName)}`).trim();
  const remoteUrl = returnedPath.startsWith('/') ? returnedPath : '/' + returnedPath;
  if (!remoteUrl) throw new Error('酒馆没有返回图库文件地址。');
  await fetch(remoteUrl, { cache: 'reload' }).catch(() => {});
  return { avatarId: overwriteName, fileName: overwriteName, remoteUrl };
}

/** Delete a server-backed gallery image without touching persona settings. */
export async function deleteGalleryAsset(remoteUrl, { context = getStContext() } = {}) {
  const value = String(remoteUrl || '').trim();
  if (!/^\/?user\/images\//i.test(value)) return false;
  const scriptModule = (await scriptApi()) || {};
  const getHeaders = scriptModule.getRequestHeaders || context?.getRequestHeaders || globalThis.getRequestHeaders;
  const headers = typeof getHeaders === 'function' ? getHeaders() : {};
  headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/images/delete', {
    method: 'POST', headers, cache: 'no-cache', body: JSON.stringify({ path: value.replace(/^\//, '') }),
  });
  return response.ok;
}

/** Remove a legacy gallery file that was accidentally uploaded as an avatar. */
export async function removeLegacyGalleryAvatar(file, { context = getStContext(), cleanupSettings = false } = {}) {
  const avatar = avatarFileName(file);
  if (!avatar || !/^ytps-/i.test(avatar)) return false;
  const settings = powerSettings(context);
  const personaName = settings.personas?.[avatar];
  const current = currentNativeId(context);
  const defaultId = settings.default_persona ?? settings.defaultPersona ?? null;
  // Never remove a file that has become a real/current/default persona.  An
  // unregistered file, or the exact silent placeholder created by ST's
  // addMissingPersonas(), is safe to clean after its gallery copy is moved.
  if (String(current || '') === avatar || String(defaultId || '') === avatar) return false;
  if (personaName && personaName !== '[Unnamed Persona]') return false;
  const scriptModule = (await scriptApi()) || {};
  const getHeaders = scriptModule.getRequestHeaders || context?.getRequestHeaders || globalThis.getRequestHeaders;
  const headers = typeof getHeaders === 'function' ? getHeaders() : {};
  headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/avatars/delete', {
    method: 'POST', headers, cache: 'no-cache', body: JSON.stringify({ avatar }),
  });
  if (!response.ok) return false;
  markAvatarFileRemoved(avatar);
  if ((cleanupSettings || isPlaceholderPersonaBody(settings.persona_descriptions?.[avatar])) && personaName === '[Unnamed Persona]') {
    markPersonaDeletedLocally(avatar);
    delete settings.personas[avatar];
    if (settings.persona_descriptions) delete settings.persona_descriptions[avatar];
    await flushNativeSettingsSave(context);
    await emitNativeEvent(context, 'PERSONA_DELETED', avatar);
  }
  return true;
}

/** Create a persona directly from the extension workspace without opening the native drawer. */
export async function createNativePersona({ name, title = '', description = '', position, depth, role, lorebook = '', sourceAvatarId = '' } = {}, context = getStContext(), api = null) {
  const personaName = String(name || '').trim();
  if (!personaName) throw new Error('请先填写人设名称。');
  const native = api || await nativeApi();
  await syncNativePersonasFromServer({ context, api: native, preferServer: true });
  const settings = powerSettings(context);
  const slug = personaName.replace(/[^a-zA-Z0-9]+/g, '').slice(0, 40) || 'persona';
  let avatarId = `${Date.now()}-${slug}.png`;
  while (settings.personas?.[avatarId]) avatarId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${slug}.png`;
  locallyDeletedPersonas.delete(avatarId);
  markPersonaModifiedLocally(avatarId);
  const descriptor = { description: String(description || ''), title: String(title || ''), position, depth, role, lorebook: String(lorebook || '') };

  let response = null;
  const cleanSourceId = String(sourceAvatarId || '').trim();
  if (cleanSourceId) {
    const rawAvatarUrl = typeof native?.getUserAvatar === 'function' ? String(native.getUserAvatar(cleanSourceId) || '') : '';
    const sourceUrl = /^(?:https?:|data:|blob:)/i.test(rawAvatarUrl)
      ? rawAvatarUrl
      : '/User Avatars/' + encodeURIComponent(avatarFileName(cleanSourceId) || cleanSourceId);
    response = await fetch(sourceUrl, { cache: 'no-cache' }).catch(() => null);
  }
  if (!response?.ok) {
    response = await fetch('/img/user-default.png', { cache: 'no-cache' });
  }
  if (!response.ok) throw new Error(`创建人设头像失败：${response.statusText}`);
  const blob = await response.blob();
  const file = typeof File === 'function' ? new File([blob], 'persona-default.png', { type: blob.type || 'image/png' }) : blob;
  await uploadNativeAvatar(file, { resizePrompt: false, overwriteName: avatarId, createPersona: false, context });
  await syncNativePersonasFromServer({ context, api: native, preferServer: true, excludeId: avatarId });
  if (typeof native?.initPersona === 'function') {
    await native.initPersona(avatarId, personaName, descriptor.description, descriptor.title, { silent: true, position, depth, role, lorebook: descriptor.lorebook });
  } else {
    settings.personas = settings.personas || {};
    settings.persona_descriptions = settings.persona_descriptions || {};
    settings.personas[avatarId] = personaName;
    settings.persona_descriptions[avatarId] = { ...descriptor };
    const saver = context.saveSettingsDebounced ?? context.saveSettings;
    if (typeof saver === 'function') await Promise.resolve(saver.call(context));
  }
  markPersonaModifiedLocally(avatarId);
  await native?.getUserAvatars?.(false, avatarId);
  await emitNativeEvent(context, 'PERSONA_CREATED', { avatarId, name: personaName, description: descriptor.description, title: descriptor.title });
  return { id: avatarId, avatarId, name: personaName };
}
function currentNativeId(context, api = null) {
  const settings = powerSettings(context);
  const mod = api || cachedNativeModule;
  const fromDom = globalThis.document?.querySelector?.('#user_avatar_block .avatar-container.selected')?.getAttribute?.('data-avatar-id') || null;
  return mod?.user_avatar ?? context?.user_avatar ?? settings.user_avatar ?? context?.currentAvatar ?? fromDom ?? null;
}
export function syncActivePersonaRuntimeFields(context = getStContext(), api = null, explicitId = '') {
  const settings = powerSettings(context);
  const currentId = String(explicitId || currentNativeId(context, api) || '').trim();
  if (!currentId || !settings?.persona_descriptions || typeof settings.persona_descriptions !== 'object') {
    return false;
  }
  if (!Object.prototype.hasOwnProperty.call(settings.persona_descriptions, currentId)) {
    return false;
  }
  const rawDesc = settings.persona_descriptions[currentId];
  if (!rawDesc || typeof rawDesc !== 'object') return false;
  const expectedLore = String(rawDesc.lorebook ?? '');
  const expectedDesc = String(rawDesc.description ?? '');
  let changed = false;
  if (String(settings.persona_description_lorebook ?? '') !== expectedLore) {
    settings.persona_description_lorebook = expectedLore;
    changed = true;
  }
  if (String(settings.persona_description ?? '') !== expectedDesc) {
    settings.persona_description = expectedDesc;
    changed = true;
  }
  if (rawDesc.position !== undefined && Number.isFinite(Number(rawDesc.position))) {
    const pos = Number(rawDesc.position);
    if (settings.persona_description_position !== pos) {
      settings.persona_description_position = pos;
      changed = true;
    }
  }
  if (rawDesc.depth !== undefined && Number.isFinite(Number(rawDesc.depth))) {
    const depth = Number(rawDesc.depth);
    if (settings.persona_description_depth !== depth) {
      settings.persona_description_depth = depth;
      changed = true;
    }
  }
  if (rawDesc.role !== undefined && Number.isFinite(Number(rawDesc.role))) {
    const role = Number(rawDesc.role);
    if (settings.persona_description_role !== role) {
      settings.persona_description_role = role;
      changed = true;
    }
  }
  try {
    const loreBtn = globalThis.document?.getElementById?.('persona_lore_button');
    loreBtn?.classList?.toggle?.('world_set', Boolean(expectedLore));
  } catch (_) { /* ignore */ }
  return changed;
}
export async function syncActivePersonaUserName(context = getStContext(), api = null, explicitName = '') {
  let native = api || cachedNativeModule;
  let currentId = String(currentNativeId(context, native) || '').trim();
  if (!currentId && !native) {
    native = await nativeApi();
    currentId = String(currentNativeId(context, native) || '').trim();
  }
  const runtimeSynced = syncActivePersonaRuntimeFields(context, native, currentId);
  const settings = powerSettings(context);
  const personaName = String(
    explicitName
    || (currentId && settings?.personas ? settings.personas[currentId] : '')
    || '',
  ).trim();
  if (!personaName || isPlaceholderPersonaName(personaName)) return runtimeSynced;
  const scriptMod = cachedScriptModule || (context?.name1 !== undefined && typeof context?.setUserName === 'function' ? null : await scriptApi());
  const liveName = String(scriptMod?.name1 ?? context?.name1 ?? '').trim();
  const domName = String(globalThis.document?.querySelector?.('#your_name')?.textContent ?? '').trim();
  const chatList = Array.isArray(context?.chat) ? context.chat : [];
  const hasUnnamedChatMsg = chatList.some(msg => msg && msg.is_user && String(msg.name || '').trim() === '[Unnamed Persona]');
  const needsUpdate = Boolean(explicitName)
    || !liveName
    || liveName === '[Unnamed Persona]'
    || liveName !== personaName
    || (domName && domName !== personaName)
    || hasUnnamedChatMsg;
  if (!needsUpdate) return runtimeSynced;
  const setter = [
    context?.setUserName,
    native?.setUserName,
    scriptMod?.setUserName,
    globalThis?.setUserName,
  ].find(fn => typeof fn === 'function');
  if (setter) {
    await Promise.resolve(setter.call(context, personaName, { toastPersonaNameChange: false }));
  }
  if (context && typeof context === 'object' && 'name1' in context) {
    try { context.name1 = personaName; } catch (_) { /* getter-only in some contexts */ }
  }
  const nameNode = globalThis.document?.querySelector?.('#your_name');
  if (nameNode && nameNode.textContent !== personaName) {
    nameNode.textContent = personaName;
  }
  if (hasUnnamedChatMsg) {
    for (const msg of chatList) {
      if (msg && msg.is_user && String(msg.name || '').trim() === '[Unnamed Persona]') {
        msg.name = personaName;
      }
    }
    const domNodes = globalThis.document?.querySelectorAll?.('.mes[is_user="true"] .name_text') || [];
    for (const node of domNodes) {
      if (String(node.textContent || '').trim() === '[Unnamed Persona]') {
        node.textContent = personaName;
      }
    }
    const chatSaver = context?.saveChatDebounced ?? context?.saveChat;
    if (typeof chatSaver === 'function') {
      try { await Promise.resolve(chatSaver.call(context)); } catch (_) { /* ignore chat save error */ }
    }
  }
  return true;
}
function personaImageUrl(context, avatarId, api = null) {
  const id = String(avatarId || '');
  if (!id) return '';
  if (/^(?:https?:|data:|blob:)/i.test(id)) return id;
  try {
    if (typeof api?.getUserAvatar === 'function') {
      const candidate = String(api.getUserAvatar(id) || '');
      if (/^(?:https?:|data:|blob:)/i.test(candidate)) return candidate;
    }
  } catch (_) { /* use the stable encoded native endpoint below */ }
  // Encode the filename explicitly: SillyTavern's native getUserAvatar() does
  // raw string concatenation (`User Avatars/${id}`), which breaks on `#`, `?`,
  // `%` or spaces in TauriTavern WebViews.
  const file = avatarFileName(id) || id;
  const bust = getPersonaAvatarCacheBust(file);
  return '/User Avatars/' + encodeURIComponent(file) + (bust ? '?v=' + bust : '');
}

/** Read every persona already present in the native store. No import step. */
export function listNativePersonas(context = getStContext(), api = null) {
  const settings = powerSettings(context);
  const names = settings.personas && typeof settings.personas === 'object' ? settings.personas : {};
  const descriptions = settings.persona_descriptions && typeof settings.persona_descriptions === 'object' ? settings.persona_descriptions : {};
  const currentId = currentNativeId(context, api);
  const defaultId = settings.default_persona ?? settings.defaultPersona ?? null;
  return Object.entries(names).map(([nativeId, name]) => {
    const record = descriptionRecord(descriptions[nativeId]);
    const fileKey = avatarFileName(nativeId) || String(nativeId);
    const avatarMissing = knownExistingAvatars instanceof Set ? !knownExistingAvatars.has(fileKey) : false;
    return { id: String(nativeId), nativeId: String(nativeId), name: String(name || nativeId), description: record.description, title: record.title, lorebook: String(record.lorebook || ''), connections: Array.isArray(record.connections) ? record.connections : [], position: record.position, depth: record.depth, role: record.role, avatarRef: personaImageUrl(context, nativeId, api), avatarMissing, isCurrent: String(nativeId) === String(currentId ?? ''), isDefault: String(nativeId) === String(defaultId ?? ''), source: 'native', raw: record };
  });
}
export function readNativePersona(context = getStContext(), api = null) {
  const id = currentNativeId(context, api);
  const item = listNativePersonas(context, api).find(persona => String(persona.id) === String(id));
  if (item) return item;
  const fallback = context?.persona ?? context?.currentPersona ?? context?.userPersona ?? {};
  const settings = powerSettings(context);
  return {
    id: fallback?.id || fallback?.name || id || null,
    name: String(fallback?.name || fallback?.title || ''),
    description: String(fallback?.description || fallback?.content || fallback?.text || ''),
    title: String(fallback?.title || ''),
    lorebook: String(fallback?.lorebook || settings?.persona_description_lorebook || settings?.personaDescriptionLorebook || ''),
    raw: fallback,
  };
}
function nativeLockCandidates(settings, context) {
  const chatMeta = getChatMetadata(context);
  const cardKey = getCharacterId(context) || getCardFingerprint(context);
  const currentCharacterId = getCharacterId(context);
  const groupId = context?.groupId ?? context?.selected_group ?? context?.selectedGroup ?? null;
  const connection = groupId ? { type: 'group', id: String(groupId) } : currentCharacterId ? { type: 'character', id: String(currentCharacterId) } : null;
  let character = null;
  // SillyTavern stores character locks on each persona descriptor rather than
  // in a separate persona_links map. Keep the returned shape small, but use
  // the native connection records as the source of truth.
  const descriptions = settings?.persona_descriptions && typeof settings.persona_descriptions === 'object'
    ? settings.persona_descriptions
    : {};
  if (connection) {
    const persona = Object.entries(descriptions).find(([, descriptor]) =>
      Array.isArray(descriptor?.connections)
      && descriptor.connections.some(item => item?.type === connection.type && String(item.id) === connection.id));
    if (persona) character = persona[0];
  }
  return { session: null, chat: chatMeta.persona ?? chatMeta.personaId ?? chatMeta.user_persona ?? null, card: character, global: settings.default_persona ?? settings.defaultPersona ?? null, cardKey: getCardFingerprint(context), chatKey: getChatId(context) };
}
export function readPersonaBindings(context = getStContext(), extensionId = EXTENSION_ID) {
  const own = getExtensionSettings(context, extensionId);
  const native = nativeLockCandidates(powerSettings(context), context);
  return { session: own.sessionBinding ?? null, chat: native.chat ?? own.chatBinding ?? null, card: native.card ?? own.cardBindings ?? null, global: native.global ?? own.defaultPersonaId ?? null, cardKey: native.cardKey, chatKey: native.chatKey };
}
export function getEffectivePersonaBinding(context = getStContext(), extensionId = EXTENSION_ID) { return resolveBinding(readPersonaBindings(context, extensionId), context); }

async function executeNativeCommand(command, context) {
  const runners = [context?.executeSlashCommands, context?.executeSlashCommandsWithOptions, globalThis?.executeSlashCommands];
  const runner = runners.find(fn => typeof fn === 'function');
  // Keep an unavailable runner distinct from a command that returned false
  // (for example, when the user cancels the native confirmation dialog).
  if (!runner) return null;
  return await Promise.resolve(runner.call(context, command));
}
function escapeSelector(value) { return globalThis.CSS?.escape ? CSS.escape(String(value)) : String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&'); }
function findNativeCard(id) { return document.querySelector('#user_avatar_block .avatar-container[data-avatar-id="' + escapeSelector(id) + '"], #user_avatar_block [data-avatar-id="' + escapeSelector(id) + '"]'); }
let openingSwipeGuardDepth = 0;
let capturedOpeningSwipeSnap = null;

function captureOpeningSwipeState(context) {
  if (!context || context.groupId) return null;
  const chat = context.chat;
  if (!Array.isArray(chat) || chat.length !== 1) return null;
  const msg0 = chat[0];
  if (!msg0 || msg0.is_user || msg0.is_system) return null;
  const swipeId = Number(msg0.swipe_id);
  if (!Number.isInteger(swipeId) || swipeId <= 0) return null;
  if (!Array.isArray(msg0.swipes) || swipeId >= msg0.swipes.length) return null;
  const infoItem = Array.isArray(msg0.swipe_info) ? msg0.swipe_info[swipeId] : null;
  return {
    characterId: String(context.characterId ?? ''),
    chatKey: String(getChatId(context) || ''),
    swipeId,
    swipeInfo: infoItem && typeof infoItem === 'object' ? JSON.parse(JSON.stringify(infoItem)) : null,
  };
}

async function restoreOpeningSwipeState(snap, context = getStContext()) {
  if (!snap || !context || context.groupId) return false;
  if (String(context.characterId ?? '') !== snap.characterId) return false;
  const curChatKey = String(getChatId(context) || '');
  if (snap.chatKey && curChatKey && curChatKey !== snap.chatKey) return false;

  const chat = context.chat;
  if (!Array.isArray(chat) || chat.length !== 1) return false;
  const msg0 = chat[0];
  if (!msg0 || msg0.is_user || msg0.is_system) return false;
  if (!Array.isArray(msg0.swipes) || snap.swipeId >= msg0.swipes.length) return false;
  if (Number(msg0.swipe_id) === snap.swipeId) return false;

  const rawTemplate = String(msg0.swipes[snap.swipeId] ?? '');
  msg0.swipe_id = snap.swipeId;
  msg0.mes = rawTemplate;
  if (snap.swipeInfo && Array.isArray(msg0.swipe_info)) {
    msg0.swipe_info[snap.swipeId] = {
      ...(msg0.swipe_info[snap.swipeId] && typeof msg0.swipe_info[snap.swipeId] === 'object'
        ? msg0.swipe_info[snap.swipeId]
        : {}),
      ...snap.swipeInfo,
    };
  }
  if (msg0.extra && typeof msg0.extra === 'object' && 'display_text' in msg0.extra) {
    delete msg0.extra.display_text;
  }

  const scriptMod =
    cachedScriptModule ||
    (typeof context?.updateMessageBlock === 'function' ? null : await scriptApi());
  const updateBlock = context?.updateMessageBlock || scriptMod?.updateMessageBlock;
  let renderedByHost = false;
  if (typeof updateBlock === 'function') {
    try {
      updateBlock.call(context, 0, msg0, { rerenderMessage: true });
      renderedByHost = true;
    } catch {
      renderedByHost = false;
    }
  }

  const liveUser = String(scriptMod?.name1 ?? context?.name1 ?? '').trim();
  const liveChar = String(
    msg0.name ?? context?.characters?.[context?.characterId]?.name ?? context?.name2 ?? '',
  ).trim();
  if (msg0.mes === rawTemplate && typeof context?.substituteParams === 'function') {
    try {
      msg0.mes = context.substituteParams(rawTemplate, liveUser || undefined, liveChar || undefined);
    } catch {
      // ignore
    }
  } else if (msg0.mes === rawTemplate && liveUser) {
    msg0.mes = rawTemplate.replace(/\{\{user\}\}/gi, liveUser);
  }
  if (Array.isArray(msg0.swipes) && snap.swipeId < msg0.swipes.length) {
    msg0.swipes[snap.swipeId] = msg0.mes;
  }

  const doc = globalThis.document;
  const mesNode = doc?.querySelector?.('#chat .mes[mesid="0"]') || null;
  if (mesNode) {
    if (!renderedByHost) {
      const textEl = mesNode.querySelector?.('.mes_text');
      if (textEl) {
        if (typeof context?.messageFormatting === 'function') {
          textEl.innerHTML = context.messageFormatting(
            rawTemplate,
            liveChar,
            Boolean(msg0.is_system),
            Boolean(msg0.is_user),
            0,
          );
        } else {
          textEl.textContent = msg0.mes;
        }
      }
    }
    const counterEl = mesNode.querySelector?.('.swipes-counter');
    if (counterEl && msg0.swipes.length > 1) {
      counterEl.textContent = `${snap.swipeId + 1}/${msg0.swipes.length}`;
    }
  }

  try {
    context?.swipe?.refresh?.();
  } catch {
    // ignore
  }

  await emitNativeEvent(context, 'MESSAGE_SWIPED', 0);
  const chatSaver =
    context?.saveChatConditional ??
    scriptMod?.saveChatConditional ??
    context?.saveChat ??
    scriptMod?.saveChat;
  if (typeof chatSaver === 'function') {
    try {
      await Promise.resolve(chatSaver.call(context));
    } catch {
      // ignore
    }
  }
  return true;
}

export async function withPreservedOpeningSwipe(fn, context = getStContext()) {
  if (openingSwipeGuardDepth === 0) {
    capturedOpeningSwipeSnap = captureOpeningSwipeState(context);
  }
  openingSwipeGuardDepth += 1;
  try {
    return await fn();
  } finally {
    openingSwipeGuardDepth = Math.max(0, openingSwipeGuardDepth - 1);
    if (openingSwipeGuardDepth === 0) {
      const snap = capturedOpeningSwipeSnap;
      capturedOpeningSwipeSnap = null;
      if (snap) {
        await restoreOpeningSwipeState(snap, context);
      }
    }
  }
}

export async function selectNativePersona(id, context = getStContext(), api = null) {
  if (!id) return false;
  return withPreservedOpeningSwipe(async () => {
    const setter = [api?.setUserAvatar, api?.selectPersona, api?.setPersona, context?.selectPersona, context?.setPersona, context?.setUserAvatar].find(fn => typeof fn === 'function');
    if (setter) {
      await Promise.resolve(setter.call(api || context, id));
      syncActivePersonaRuntimeFields(context, api, id);
      await syncActivePersonaUserName(context, api);
      return true;
    }
    const card = findNativeCard(id);
    if (card) {
      card.click();
      syncActivePersonaRuntimeFields(context, api, id);
      await syncActivePersonaUserName(context, api);
      return true;
    }
    return false;
  }, context);
}
export async function setNativeDefaultPersona(id, context = getStContext(), api = null) {
  await syncNativePersonasFromServer({ context, api, preferServer: true });
  const settings = powerSettings(context);
  if (id && !(String(id) in (settings.personas || {}))) return false;
  if (typeof api?.setDefaultPersona === 'function') {
    await Promise.resolve(api.setDefaultPersona(id || null));
    await emitNativeEvent(context, 'PERSONA_UPDATED', id || null);
    return true;
  }
  if (id) settings.default_persona = id;
  else delete settings.default_persona;
  const saver = context.saveSettingsDebounced ?? context.saveSettings;
  if (typeof saver === 'function') await Promise.resolve(saver.call(context));
  await emitNativeEvent(context, 'PERSONA_UPDATED', id || null);
  return true;
}

/**
 * Update the small, user-facing part of a persona without opening the
 * crowded native editor.  The native persona store remains the source of
 * truth; this only writes the same power-user records that personas.js uses.
 */
export async function updateNativePersona(id, patch = {}, context = getStContext(), api = null) {
  const avatarId = String(id || '');
  if (!avatarId) return false;
  const wasModified = isPersonaModifiedLocally(avatarId);
  markPersonaModifiedLocally(avatarId);
  await syncNativePersonasFromServer({ context, api, preferServer: true, excludeId: avatarId });
  const settings = powerSettings(context);
  if (!settings.personas || !(avatarId in settings.personas)) {
    if (!wasModified) locallyModifiedPersonas.delete(avatarId);
    return false;
  }
  const descriptor = settings.persona_descriptions?.[avatarId] || {
    description: '', position: 0, depth: 4, role: 0, lorebook: '', title: '',
  };
  if (patch.name !== undefined) settings.personas[avatarId] = String(patch.name || avatarId);
  settings.persona_descriptions = settings.persona_descriptions || {};
  settings.persona_descriptions[avatarId] = {
    ...descriptor,
    ...(patch.description !== undefined ? { description: String(patch.description || '') } : {}),
    ...(patch.note !== undefined ? { title: String(patch.note || '') } : {}),
    ...(patch.title !== undefined ? { title: String(patch.title || '') } : {}),
    ...(patch.lorebook !== undefined ? { lorebook: String(patch.lorebook || '') } : {}),
    ...(patch.position !== undefined ? { position: Number(patch.position) } : {}),
    ...(patch.depth !== undefined ? { depth: Number(patch.depth) } : {}),
    ...(patch.role !== undefined ? { role: Number(patch.role) } : {}),
  };
  if (!isPlaceholderPersonaRecord(settings.personas[avatarId], settings.persona_descriptions[avatarId])) {
    locallyDeletedPersonas.delete(avatarId);
  }
  markPersonaModifiedLocally(avatarId);
  const native = api || await nativeApi();
  const current = currentNativeId(context, native);
  if (String(current || '') === avatarId) {
    if (patch.description !== undefined) settings.persona_description = String(patch.description || '');
    if (patch.lorebook !== undefined) settings.persona_description_lorebook = String(patch.lorebook || '');
    if (patch.position !== undefined) settings.persona_description_position = Number(patch.position);
    if (patch.depth !== undefined) settings.persona_description_depth = Number(patch.depth);
    if (patch.role !== undefined) settings.persona_description_role = Number(patch.role);
    if (!isPlaceholderPersonaName(settings.personas[avatarId])) {
      await syncActivePersonaUserName(context, native, settings.personas[avatarId]);
    }
  }
  const saver = context.saveSettingsDebounced ?? context.saveSettings;
  if (typeof saver === 'function') await Promise.resolve(saver.call(context));
  const scriptMod = cachedScriptModule || await scriptApi();
  if (typeof scriptMod?.saveSettings === 'function') {
    try { await Promise.resolve(scriptMod.saveSettings()); } catch (_) { /* debounced saver remains active */ }
  }
  // SillyTavern keeps the persona editor textarea and the rendered avatar
  // list separate from the power-user records above.  A plain
  // getUserAvatars(false) only reads the list; it does not repaint either
  // surface.  Refresh the native UI after the settings write, but never
  // re-select the target persona: setUserAvatar() early-returns for the
  // already-selected id and can touch chat/default locks on older clients.
  if (String(current || '') === avatarId && typeof native?.setPersonaDescription === 'function') {
    try {
      await Promise.resolve(native.setPersonaDescription());
    } catch (error) {
      console.debug('[砚台·人设馆] native persona description refresh unavailable', error);
    }
  }
  if (typeof native?.getUserAvatars === 'function') {
    try {
      await Promise.resolve(native.getUserAvatars(true, avatarId));
    } catch (error) {
      // Older/Tauri builds may only accept the read-only signature. Keep the
      // existing fallback so the data write still succeeds there.
      console.debug('[砚台·人设馆] native persona list render refresh unavailable', error);
      try { await Promise.resolve(native.getUserAvatars(false, avatarId)); } catch (_) { /* keep the saved native record */ }
    }
  }
  await emitNativeEvent(context, 'PERSONA_UPDATED', avatarId);
  return true;
}

export async function flushNativeSettingsSave(context = getStContext()) {
  const saver = context?.saveSettingsDebounced ?? context?.saveSettings;
  if (typeof saver === 'function') await Promise.resolve(saver.call(context));
  const scriptMod = cachedScriptModule || await scriptApi();
  if (typeof scriptMod?.saveSettings === 'function') {
    try { await Promise.resolve(scriptMod.saveSettings()); } catch (_) { /* debounced saver remains active */ }
  }
}

export async function fetchExistingAvatarFiles({ context = getStContext(), timeoutMs = 4000 } = {}) {
  if (typeof globalThis.fetch !== 'function') return { ok: false, files: null };
  const scriptMod = cachedScriptModule;
  const getter = context?.getRequestHeaders || scriptMod?.getRequestHeaders || globalThis.getRequestHeaders;
  const headers = typeof getter === 'function' ? (getter.call(context, { omitContentType: true }) || {}) : {};
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeoutGuard = new Promise(resolve => {
    timer = setTimeout(() => {
      try { controller?.abort(); } catch (_) {}
      resolve(null);
    }, timeoutMs);
  });
  try {
    const fetchPromise = Promise.resolve().then(() => fetch('/api/avatars/get', {
      method: 'POST',
      headers,
      cache: 'no-store',
      credentials: 'same-origin',
      ...(controller ? { signal: controller.signal } : {}),
    })).then(async response => {
      if (!response?.ok) return null;
      return await response.json();
    });
    fetchPromise.catch(() => {});
    const list = await Promise.race([fetchPromise, timeoutGuard]);
    if (!Array.isArray(list)) return { ok: false, files: null };
    const files = new Set(list.map(item => avatarFileName(item) || String(item || '').trim()).filter(Boolean));
    knownExistingAvatars = files;
    return { ok: true, files };
  } catch (_) {
    return { ok: false, files: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function escapeHtmlLite(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function confirmNativePersonaDelete(title, htmlBody, plainBody, context = getStContext()) {
  if (typeof context?.Popup?.show?.confirm === 'function') {
    return Boolean(await context.Popup.show.confirm(title, htmlBody));
  }
  if (typeof globalThis?.Popup?.show?.confirm === 'function') {
    return Boolean(await globalThis.Popup.show.confirm(title, htmlBody));
  }
  const popupModule = await import('/scripts/popup.js').catch(() => ({}));
  if (typeof popupModule?.Popup?.show?.confirm === 'function') {
    return Boolean(await popupModule.Popup.show.confirm(title, htmlBody));
  }
  if (typeof globalThis.confirm === 'function') {
    return Boolean(globalThis.confirm(plainBody));
  }
  return true;
}

export async function purgeNativePersonaRecords(ids = [], { context = getStContext(), api = null, emitEvents = true } = {}) {
  const settings = powerSettings(context);
  const targetIds = [...new Set((Array.isArray(ids) ? ids : [ids]).map(v => String(v || '').trim()).filter(Boolean))];
  if (!targetIds.length) return { removed: [] };
  const native = api || await nativeApi();
  const currentId = String(currentNativeId(context, native) || '');
  const chatMeta = getChatMetadata(context);
  let chatMetaDirty = false;
  const removedEntries = [];
  for (const avatarId of targetIds) {
    const name = String(settings.personas?.[avatarId] || '');
    const existed = Boolean(
      (settings.personas && Object.prototype.hasOwnProperty.call(settings.personas, avatarId))
      || (settings.persona_descriptions && Object.prototype.hasOwnProperty.call(settings.persona_descriptions, avatarId)),
    );
    markPersonaDeletedLocally(avatarId);
    markAvatarFileRemoved(avatarId);
    if (settings.personas) delete settings.personas[avatarId];
    if (settings.persona_descriptions) delete settings.persona_descriptions[avatarId];
    if (settings.default_persona === avatarId) settings.default_persona = null;
    if (settings.defaultPersona === avatarId) delete settings.defaultPersona;
    if (chatMeta && typeof chatMeta === 'object') {
      for (const field of ['persona', 'personaId', 'user_persona']) {
        if (chatMeta[field] === avatarId) {
          delete chatMeta[field];
          chatMetaDirty = true;
        }
      }
    }
    if (existed) removedEntries.push({ avatarId, name });
  }
  if (chatMetaDirty) {
    try { await saveChatMetadata({}, context); } catch (_) {}
  }
  if (currentId && targetIds.includes(currentId)) {
    const remainingIds = Object.keys(settings.personas || {});
    const defaultCandidate = settings.default_persona && settings.personas?.[settings.default_persona]
      ? String(settings.default_persona)
      : '';
    const existingCandidate = knownExistingAvatars instanceof Set
      ? remainingIds.find(k => knownExistingAvatars.has(avatarFileName(k) || k))
      : '';
    const fallbackId = (defaultCandidate && (!(knownExistingAvatars instanceof Set) || knownExistingAvatars.has(avatarFileName(defaultCandidate) || defaultCandidate)) ? defaultCandidate : '')
      || existingCandidate
      || defaultCandidate
      || remainingIds[0]
      || '';
    if (fallbackId) {
      try { await selectNativePersona(fallbackId, context, native); } catch (_) {}
    }
  }
  if (removedEntries.length > 0 || chatMetaDirty) {
    await flushNativeSettingsSave(context);
    if (typeof native?.getUserAvatars === 'function') {
      try {
        await Promise.resolve(native.getUserAvatars(true));
      } catch (_) {
        try { await Promise.resolve(native.getUserAvatars(false)); } catch (__) {}
      }
    }
  }
  if (emitEvents) {
    for (const item of removedEntries) {
      await emitNativeEvent(context, 'PERSONA_DELETED', item);
    }
  }
  return { removed: removedEntries.map(item => item.avatarId) };
}

export async function reconcileMissingAvatarPersonas({ context = getStContext(), api = null } = {}) {
  const inv = await fetchExistingAvatarFiles({ context });
  if (!inv.ok || !(inv.files instanceof Set)) {
    return { ok: false, files: null, removedPlaceholders: [], orphanIds: [] };
  }
  const settings = powerSettings(context);
  const personas = settings.personas && typeof settings.personas === 'object' ? settings.personas : {};
  const descriptions = settings.persona_descriptions && typeof settings.persona_descriptions === 'object'
    ? settings.persona_descriptions
    : {};
  const currentId = String(currentNativeId(context, api) || '');
  const defaultId = String(settings.default_persona ?? settings.defaultPersona ?? '');
  const placeholderGhosts = [];
  const orphanIds = [];
  const now = Date.now();
  for (const id of Object.keys(personas)) {
    const fileKey = avatarFileName(id) || String(id || '').trim();
    if (!fileKey || inv.files.has(fileKey) || isPersonaModifiedLocally(id, now)) continue;
    if (id !== currentId && id !== defaultId && isPlaceholderPersonaRecord(personas[id], descriptions[id])) {
      placeholderGhosts.push(id);
    } else {
      orphanIds.push(id);
    }
  }
  if (placeholderGhosts.length > 0) {
    await purgeNativePersonaRecords(placeholderGhosts, { context, api, emitEvents: true });
  }
  return { ok: true, files: inv.files, removedPlaceholders: placeholderGhosts, orphanIds };
}

export async function purgeOrphanNativePersonas(ids = null, { context = getStContext(), api = null, skipConfirm = false } = {}) {
  const inv = await fetchExistingAvatarFiles({ context });
  const settings = powerSettings(context);
  const personas = settings.personas && typeof settings.personas === 'object' ? settings.personas : {};
  const candidates = Array.isArray(ids) && ids.length
    ? ids.map(v => String(v || '').trim()).filter(id => id && Object.prototype.hasOwnProperty.call(personas, id))
    : Object.keys(personas);
  const orphanIds = inv.ok && inv.files instanceof Set
    ? candidates.filter(id => !inv.files.has(avatarFileName(id) || id))
    : (Array.isArray(ids) && ids.length ? candidates : []);
  if (!orphanIds.length) return { ok: true, removed: [], cancelled: false };
  if (!skipConfirm) {
    const count = orphanIds.length;
    const confirmed = await confirmNativePersonaDelete(
      `清理残留人设（共 ${count} 份）`,
      `检测到 <b>${count}</b> 份原头像小图已被删除的残留人设记录。<br>确认将它们一键彻底移除吗？（若想保留某份设定，请先点取消并进入「编辑」重新上传头像）`,
      `确认一键彻底移除这 ${count} 份原头像已删除的残留人设记录吗？`,
      context,
    );
    if (!confirmed) return { ok: false, removed: [], cancelled: true };
  }
  const res = await purgeNativePersonaRecords(orphanIds, { context, api, emitEvents: true });
  return { ok: true, removed: res.removed, cancelled: false };
}

/**
 * Delete a persona's avatar file via SillyTavern's standard HTTP endpoint.
 * Treats HTTP 404 as already-gone so stale/orphan records can still be cleaned up.
 */
async function deleteAvatarFileOnServer(avatarId, context = getStContext()) {
  const target = String(avatarId || '').trim();
  if (!target) return { ok: false, status: 0 };
  if (typeof fetch !== 'function') return { ok: true, status: 200, skipped: true };
  try {
    const getHeaders = context?.getRequestHeaders || globalThis.getRequestHeaders;
    const rawHeaders = typeof getHeaders === 'function' ? getHeaders() : {};
    const headers = { 'Content-Type': 'application/json', ...(rawHeaders && typeof rawHeaders === 'object' ? rawHeaders : {}) };
    const response = await fetch('/api/avatars/delete', {
      method: 'POST',
      headers,
      cache: 'no-cache',
      body: JSON.stringify({ avatar: target }),
    });
    if (response?.ok || response?.status === 404) {
      return { ok: true, status: Number(response?.status || 200) };
    }
    return { ok: false, status: Number(response?.status || 0) };
  } catch (error) {
    return { ok: false, status: 0, error };
  }
}

/**
 * Delete a single persona cleanly across ALL SillyTavern versions via
 * `/api/avatars/delete` + `purgeNativePersonaRecords`, avoiding the
 * `/persona-delete` slash command (which is missing on older ST builds and
 * triggers lingering SlashCommandParserError red toasts) and never switching
 * away from unrelated active/default bindings.
 */
export async function deleteNativePersona(id, context = getStContext(), api = null, { skipConfirm = false } = {}) {
  const avatarId = String(id || '').trim();
  if (!avatarId) return false;

  const settings = powerSettings(context);
  const personaName = String(settings.personas?.[avatarId] || avatarId);
  const fileKey = avatarFileName(avatarId) || avatarId;
  const inv = await fetchExistingAvatarFiles({ context });
  const avatarMissing = Boolean(inv.ok && inv.files instanceof Set && !inv.files.has(fileKey));

  if (!skipConfirm) {
    const safeName = escapeHtmlLite(personaName);
    const title = `删除人设：${personaName}`;
    const bodyHtml = avatarMissing
      ? `该人设的原头像小图文件已不存在。<br>确认直接清理「<b>${safeName}</b>」的残留设定记录吗？`
      : `确认彻底删除人设「<b>${safeName}</b>」及其关联头像吗？<br>删除后无法恢复。`;
    const fallbackText = avatarMissing
      ? `确认清理人设「${personaName}」的残留记录吗？（原头像小图已不存在）`
      : `确认彻底删除人设「${personaName}」及其关联头像吗？删除后无法恢复。`;
    const confirmed = await confirmNativePersonaDelete(title, bodyHtml, fallbackText, context);
    if (!confirmed) return 'cancelled';
  }

  if (!avatarMissing) {
    const delRes = await deleteAvatarFileOnServer(avatarId, context);
    if (!delRes.ok) return false;
  }

  await purgeNativePersonaRecords([avatarId], { context, api, emitEvents: true });
  return true;
}

/**
 * Batch-delete multiple personas with a single confirmation dialog, single
 * settings flush, and single native avatar list refresh.
 */
export async function deleteNativePersonasBatch(ids = [], { context = getStContext(), api = null, skipConfirm = false } = {}) {
  const settings = powerSettings(context);
  const personas = settings.personas && typeof settings.personas === 'object' ? settings.personas : {};
  const targetIds = [...new Set((Array.isArray(ids) ? ids : []).map(v => String(v || '').trim()).filter(id => id && Object.prototype.hasOwnProperty.call(personas, id)))];
  if (!targetIds.length) return { ok: true, removed: [], failed: [], cancelled: false };

  const native = api || await nativeApi();
  const currentId = String(currentNativeId(context, native) || '');
  const defaultId = String(settings.default_persona ?? settings.defaultPersona ?? '');

  if (!skipConfirm) {
    const count = targetIds.length;
    const previewNames = targetIds.slice(0, 5).map(id => String(personas[id] || id));
    const namesSummary = previewNames.map(n => `「${escapeHtmlLite(n)}」`).join('、') + (count > 5 ? ` 等共 ${count} 份` : '');
    const notices = [];
    if (currentId && targetIds.includes(currentId)) notices.push('包含<b>当前正在使用</b>的人设（删后将自动切换至剩余人设）');
    if (defaultId && targetIds.includes(defaultId)) notices.push('包含<b>全局默认</b>人设');
    const warnHtml = notices.length ? `<br><small style="opacity:.86;">提示：${notices.join('；')}。</small>` : '';
    const confirmed = await confirmNativePersonaDelete(
      `批量删除人设（共 ${count} 份）`,
      `确认彻底删除已选中的 ${namesSummary} 吗？<br>删除后无法恢复。${warnHtml}`,
      `确认彻底删除已选中的 ${count} 份人设吗？删除后无法恢复。`,
      context,
    );
    if (!confirmed) return { ok: false, removed: [], failed: [], cancelled: true };
  }

  const inv = await fetchExistingAvatarFiles({ context });
  const deletedIds = [];
  const failedIds = [];
  for (const avatarId of targetIds) {
    const fileKey = avatarFileName(avatarId) || avatarId;
    const avatarMissing = Boolean(inv.ok && inv.files instanceof Set && !inv.files.has(fileKey));
    if (avatarMissing) {
      deletedIds.push(avatarId);
      continue;
    }
    const delRes = await deleteAvatarFileOnServer(avatarId, context);
    if (delRes.ok) deletedIds.push(avatarId);
    else failedIds.push(avatarId);
  }

  let removed = [];
  if (deletedIds.length > 0) {
    const purged = await purgeNativePersonaRecords(deletedIds, { context, api: native, emitEvents: true });
    removed = Array.isArray(purged?.removed) ? purged.removed : deletedIds;
  }
  return { ok: removed.length > 0 || failedIds.length === 0, removed, failed: failedIds, cancelled: false };
}

/** Duplicate a persona through SillyTavern's public persona helpers. */
export async function duplicateNativePersona(id, context = getStContext(), api = null) {
  const avatarId = String(id || '');
  if (!avatarId) return false;
  const native = api || await nativeApi();
  await syncNativePersonasFromServer({ context, api: native, preferServer: true });
  const settings = powerSettings(context);
  const personaName = String(settings.personas?.[avatarId] || '');
  if (!personaName) return false;

  // The native slash command always emits an English toast and has no quiet
  // option. Reproduce its public operation without changing the active persona.
  const newAvatarId = `${Date.now()}-${personaName.replace(/[^a-zA-Z0-9]/g, '')}.png`;
  locallyDeletedPersonas.delete(newAvatarId);
  markPersonaModifiedLocally(newAvatarId);
  const descriptor = settings.persona_descriptions?.[avatarId] || {};
  const rawAvatarUrl = typeof native?.getUserAvatar === 'function' ? String(native.getUserAvatar(avatarId) || '') : '';
  const sourceUrl = /^(?:https?:|data:|blob:)/i.test(rawAvatarUrl)
    ? rawAvatarUrl
    : '/User Avatars/' + encodeURIComponent(avatarFileName(avatarId) || avatarId);
  let sourceResponse = await fetch(sourceUrl, { cache: 'no-cache' }).catch(() => null);
  if (!sourceResponse?.ok) {
    sourceResponse = await fetch('/img/user-default.png', { cache: 'no-cache' });
  }
  if (!sourceResponse.ok) throw new Error(`复制人设头像失败：${sourceResponse.statusText}`);
  const sourceBlob = await sourceResponse.blob();
  const uploadFile = await materializeAvatarUploadFile(sourceBlob);
  const formData = new FormData();
  formData.append('avatar', uploadFile, uploadFile.name || 'avatar.png');
  formData.append('overwrite_name', newAvatarId);
  const getHeaders = context?.getRequestHeaders || globalThis.getRequestHeaders;
  const headers = buildMultipartRequestHeaders(getHeaders);
  const uploadResponse = await fetch('/api/avatars/upload', { method: 'POST', headers, cache: 'no-cache', body: formData });
  if (!uploadResponse.ok) throw new Error(await formatUploadHttpError('复制人设头像失败', uploadResponse));
  markAvatarFileAdded(newAvatarId);

  await syncNativePersonasFromServer({ context, api: native, preferServer: true, excludeId: newAvatarId });
  if (typeof native?.initPersona === 'function') {
    await native.initPersona(newAvatarId, personaName, descriptor.description || '', descriptor.title || '', {
      silent: true,
      position: descriptor.position,
      depth: descriptor.depth,
      role: descriptor.role,
      lorebook: descriptor.lorebook || '',
    });
  } else {
    settings.personas[newAvatarId] = personaName;
    settings.persona_descriptions = settings.persona_descriptions || {};
    settings.persona_descriptions[newAvatarId] = { ...descriptor };
    const saver = context.saveSettingsDebounced ?? context.saveSettings;
    if (typeof saver === 'function') await Promise.resolve(saver.call(context));
  }
  markPersonaModifiedLocally(newAvatarId);
  await native?.getUserAvatars?.(false, newAvatarId);
  await emitNativeEvent(context, 'PERSONA_CREATED', { avatarId: newAvatarId, name: personaName, description: descriptor.description || '', title: descriptor.title || '', duplicatedFromAvatarId: avatarId });
  const toast = globalThis.toastr?.success;
  if (typeof toast === 'function') toast.call(globalThis.toastr, `人设“${personaName}”已成功复制`, '砚台 · 人设馆');
  return newAvatarId;
}

/**
 * Open SillyTavern's native persona-lorebook selector for a target persona.
 * The active persona is never changed; callers receive {cancelled, lorebook}.
 */
export async function choosePersonaLorebook(id, context = getStContext(), api = null) {
  const avatarId = String(id || currentNativeId(context, api) || '');
  const settings = powerSettings(context);
  const descriptor = settings.persona_descriptions?.[avatarId] || {};
  const initialLorebook = String(descriptor.lorebook || (String(currentNativeId(context, api) || '') === avatarId ? settings.persona_description_lorebook || '' : ''));
  if (!avatarId || !settings.personas?.[avatarId]) return { cancelled: true, lorebook: initialLorebook };

  const [worldInfo, popup, templates] = await Promise.all([
    import('/scripts/world-info.js').catch(() => ({})),
    import('/scripts/popup.js').catch(() => ({})),
    import('/scripts/templates.js').catch(() => ({})),
  ]);
  if (typeof templates.renderTemplateAsync !== 'function' || typeof popup.callGenericPopup !== 'function') {
    throw new Error('酒馆原生世界书选择器尚未加载。');
  }
  const rendered = await templates.renderTemplateAsync('personaLorebook', {}, true, true);
  if (!rendered || !globalThis.document) throw new Error('无法打开酒馆世界书选择器。');
  const host = document.createElement('div');
  host.innerHTML = String(rendered).trim();
  const content = host.firstElementChild || host;
  const select = content.querySelector?.('.persona_world_info_selector, select');
  if (!select) throw new Error('酒馆世界书选择器缺少下拉框。');
  const names = Array.isArray(worldInfo.world_names) ? worldInfo.world_names : [];
  for (const worldName of names) {
    const option = document.createElement('option');
    option.value = String(worldName);
    option.textContent = String(worldName);
    option.selected = initialLorebook === String(worldName);
    select.appendChild(option);
  }
  select.value = initialLorebook;
  const result = await popup.callGenericPopup(content, popup.POPUP_TYPE?.TEXT ?? 1);
  if (!result) return { cancelled: true, lorebook: initialLorebook };
  const lorebook = String(select.value || '');
  await updateNativePersona(avatarId, { lorebook }, context, api || await nativeApi());
  return { cancelled: false, lorebook };
}

/**
 * 一键打开人设绑定的世界书：
 * 1. 若已启用 SillyTavern 伴侣并暴露 `openWorldBook(bookName)` 桥接接口，直接展开伴侣世界书工作台并定位到该书（关闭伴侣世界书接管时伴侣内部也会自动兜底原生抽屉）；
 * 2. 否则直接调用酒馆官方 `openWorldInfoEditor(bookName)`（与原生人设页小地球按钮行为完全一致），不可用时再兜底点击原生 `#WI-SP-button` 并切换 `#world_editor_select`。
 */
export async function openPersonaLorebook(
  bookName,
  {
    root = globalThis,
    doc = globalThis.document,
    worldInfoLoader = null,
  } = {},
) {
  const cleanBook = String(bookName || '').trim();
  if (!cleanBook) return { ok: false, reason: 'empty', bookName: '' };

  try {
    const reg = root?.[Symbol.for('yantai.control.registry.v1')];
    const stMateHandle = reg?.modules instanceof Map ? reg.modules.get('st-mate') : null;
    const stMateStatus = typeof stMateHandle?.getStatus === 'function' ? stMateHandle.getStatus() : null;
    const stMateActive = stMateHandle && (stMateStatus ? stMateStatus.enabled !== false : true);
    if (stMateActive && typeof stMateHandle.openWorldBook === 'function') {
      stMateHandle.openWorldBook(cleanBook);
      return { ok: true, target: 'st-mate', bookName: cleanBook };
    }
    const stMateRuntime = root?.[Symbol.for('st.mate.runtime.v1')];
    if (stMateRuntime && typeof stMateRuntime.openWorldBook === 'function' && (!stMateStatus || stMateStatus.enabled !== false)) {
      stMateRuntime.openWorldBook(cleanBook);
      return { ok: true, target: 'st-mate', bookName: cleanBook };
    }
  } catch {
    // fall through to native SillyTavern world editor
  }

  try {
    const worldInfo = typeof worldInfoLoader === 'function'
      ? await worldInfoLoader()
      : await import('/scripts/world-info.js').catch(() => ({}));
    if (typeof worldInfo?.openWorldInfoEditor === 'function') {
      await worldInfo.openWorldInfoEditor(cleanBook);
      return { ok: true, target: 'native-api', bookName: cleanBook };
    }
  } catch {
    // fall through to DOM drawer fallback
  }

  if (doc) {
    const wiDrawer = doc.getElementById?.('WorldInfo');
    const wiToggle = doc.querySelector?.('#WI-SP-button > .drawer-toggle') || doc.getElementById?.('WI-SP-button');
    if (wiDrawer && !wiDrawer.classList?.contains?.('openDrawer') && typeof wiToggle?.click === 'function') {
      wiToggle.click();
    } else if (!wiDrawer && typeof wiToggle?.click === 'function') {
      wiToggle.click();
    }
    const selectEl = doc.getElementById?.('world_editor_select');
    if (selectEl) {
      const opts = Array.from(selectEl.options || []);
      const hit = opts.find(o => String(o?.textContent || '').trim() === cleanBook || String(o?.value || '').trim() === cleanBook);
      if (hit) {
        selectEl.value = hit.value;
        if (typeof root?.Event === 'function') {
          selectEl.dispatchEvent?.(new root.Event('change', { bubbles: true }));
        }
        return { ok: true, target: 'native-dom', bookName: cleanBook };
      }
    }
  }
  return { ok: false, reason: 'unavailable', bookName: cleanBook };
}
/**
 * 将当前生效人设一键同步到当前对话：
 * 1. 若尚停留在单人角色卡开场白第 0 楼（尚无任何用户发言），经二次确认后按角色卡原始开场白模板
 *    用新人设名称刷新第 0 楼的 {{user}}（并同步更新各开场白分支、100% 保留当前选中的 swipe_id）；
 * 2. 若本对话已有用户历史发言，直接调用酒馆原生 `#sync_name_button`（兜底 `/persona-sync quiet=false`），
 *    经原生确认框把所有用户发言的发送者名称与头像一键同步为当前人设。
 */
export async function syncCurrentPersonaToChat(
  context = getStContext(),
  api = null,
  { confirmDialog = null, personaId = '', personaName = '' } = {},
) {
  if (!context || typeof context !== 'object') {
    return { ok: false, reason: 'no_context', message: '当前酒馆上下文不可用。' };
  }

  const chat = context.chat;
  if (!Array.isArray(chat) || chat.length === 0) {
    return { ok: false, reason: 'no_chat', message: '请先进入一个聊天对话后再同步。' };
  }

  const native = api || null;
  const allPersonas = listNativePersonas(context, native);
  const liveCurrentId = String(currentNativeId(context, native) || '').trim();
  const effectiveBinding = getEffectivePersonaBinding(context);
  const boundId = String(effectiveBinding?.personaId || '').trim();
  const explicitId = String(personaId || '').trim();
  const targetId = explicitId || boundId || liveCurrentId;
  const targetRecord =
    (targetId && allPersonas.find(item => String(item.id) === targetId)) ||
    readNativePersona(context, native);
  const scriptMod = cachedScriptModule || null;
  const activeName = String(
    personaName ||
      targetRecord?.name ||
      scriptMod?.name1 ||
      context?.name1 ||
      '',
  ).trim();

  async function ensureHostPersonaAligned() {
    const currentIdNow = String(currentNativeId(context, native) || '').trim();
    if (targetId && currentIdNow !== targetId) {
      await selectNativePersona(targetId, context, native);
    }
    await syncActivePersonaUserName(context, native, activeName);
  }

  const hasUserMessages = chat.some(msg => Boolean(msg && msg.is_user));
  const isOpeningOnly = Boolean(
    !hasUserMessages &&
      !context.groupId &&
      chat.length === 1 &&
      chat[0] &&
      !chat[0].is_user &&
      !chat[0].is_system,
  );

  // 情况 1：刚开卡停在第 0 楼开场白（尚无用户发言）-> 刷新开场白里的 {{user}} 并保住当前 swipe_id
  if (isOpeningOnly) {
    const char = context.characters?.[context.characterId] || null;
    const msg0 = chat[0];
    const swipeId =
      Number.isInteger(Number(msg0.swipe_id)) && Number(msg0.swipe_id) >= 0
        ? Number(msg0.swipe_id)
        : 0;
    const firstMesRaw = String(char?.first_mes ?? char?.data?.first_mes ?? '');
    const altList = Array.isArray(char?.data?.alternate_greetings)
      ? char.data.alternate_greetings
      : Array.isArray(char?.alternate_greetings)
        ? char.alternate_greetings
        : [];
    const templates = [firstMesRaw, ...altList.map(item => String(item ?? ''))];
    const rawTemplate = templates[swipeId] || '';

    if (!rawTemplate) {
      return {
        ok: false,
        reason: 'no_template',
        message: '未读取到角色卡原始开场白模板，且当前对话暂无用户发言可同步。',
      };
    }

    const displayName = activeName || '当前人设';
    const plainPrompt = `当前停在开场白第 0 楼，将按当前人设名称「${displayName}」重新刷新开场白里的 {{user}}（保留当前第 ${swipeId + 1} 条开场白，不改动角色卡原稿）。确认刷新吗？`;
    const htmlPrompt = `<p>当前停在开场白第 0 楼，将按当前人设名称 <b>${escapeHtmlLite(displayName)}</b> 重新刷新开场白里的 <code>{{user}}</code>。</p><p style="opacity:.82;font-size:.9em;">会完整保留你当前选中的第 <b>${swipeId + 1}</b> 条开场白分支，不会修改角色卡原稿。</p>`;
    const confirmed =
      typeof confirmDialog === 'function'
        ? Boolean(await confirmDialog('刷新开场白 U 名', htmlPrompt, plainPrompt))
        : await confirmNativePersonaDelete('刷新开场白 U 名', htmlPrompt, plainPrompt, context);
    if (!confirmed) {
      return { ok: false, cancelled: true };
    }

    // 确认后先将酒馆底层激活人设与全局 name1 对齐到面板显示的生效人设，
    // 确保下方 updateMessageBlock 触发卡片正则/前端状态栏渲染时读取到的是新人设名而非旧的 user_avatar。
    await ensureHostPersonaAligned();

    const liveMsg0 = (Array.isArray(context.chat) && context.chat[0]) || msg0;
    const liveChar = String(liveMsg0.name ?? char?.name ?? context?.name2 ?? '').trim();
    const renderTemplate = tpl => {
      const text = String(tpl ?? '');
      if (!text) return '';
      if (typeof context.substituteParams === 'function') {
        try {
          return context.substituteParams(text, activeName || undefined, liveChar || undefined);
        } catch {
          // fallback below
        }
      }
      return activeName ? text.replace(/\{\{user\}\}/gi, activeName) : text;
    };

    const renderedActive = renderTemplate(rawTemplate);
    liveMsg0.swipe_id = swipeId;
    liveMsg0.mes = renderedActive;
    if (Array.isArray(liveMsg0.swipes)) {
      for (let i = 0; i < liveMsg0.swipes.length; i += 1) {
        if (i < templates.length && templates[i]) {
          liveMsg0.swipes[i] = renderTemplate(templates[i]);
        }
      }
      if (swipeId < liveMsg0.swipes.length) {
        liveMsg0.swipes[swipeId] = renderedActive;
      }
    }
    if (liveMsg0.extra && typeof liveMsg0.extra === 'object' && 'display_text' in liveMsg0.extra) {
      delete liveMsg0.extra.display_text;
    }

    const loadedScript =
      cachedScriptModule ||
      (typeof context?.updateMessageBlock === 'function' ? null : await scriptApi().catch(() => null));
    const updateBlock = context?.updateMessageBlock || loadedScript?.updateMessageBlock;
    let renderedByHost = false;
    if (typeof updateBlock === 'function') {
      try {
        updateBlock.call(context, 0, liveMsg0, { rerenderMessage: true });
        renderedByHost = true;
      } catch {
        renderedByHost = false;
      }
    }

    const doc = globalThis.document;
    const mesNode = doc?.querySelector?.('#chat .mes[mesid="0"]') || null;
    if (mesNode && !renderedByHost) {
      const textEl = mesNode.querySelector?.('.mes_text');
      if (textEl) {
        if (typeof context?.messageFormatting === 'function') {
          textEl.innerHTML = context.messageFormatting(
            renderedActive,
            liveChar,
            Boolean(liveMsg0.is_system),
            Boolean(liveMsg0.is_user),
            0,
          );
        } else {
          textEl.textContent = renderedActive;
        }
      }
    }

    await emitNativeEvent(context, 'MESSAGE_UPDATED', 0);
    await emitNativeEvent(context, 'CHARACTER_MESSAGE_RENDERED', 0);

    const chatSaver =
      context?.saveChatConditional ??
      loadedScript?.saveChatConditional ??
      context?.saveChat ??
      loadedScript?.saveChat;
    if (typeof chatSaver === 'function') {
      try {
        await Promise.resolve(chatSaver.call(context));
      } catch {
        // ignore
      }
    }

    return {
      ok: true,
      mode: 'opening',
      swipeId,
      name: displayName,
      message: `已按「${displayName}」刷新开场白中的 U 名（已保留第 ${swipeId + 1} 条开场白）。`,
    };
  }

  // 情况 2：对话已有用户历史发言 -> 先对齐酒馆底层激活人设，再走酒馆原生同步（带原生二次确认框）
  if (hasUserMessages) {
    await ensureHostPersonaAligned();
    const syncBtn = globalThis.document?.getElementById?.('sync_name_button') || null;
    if (syncBtn && typeof syncBtn.click === 'function') {
      syncBtn.click();
      return { ok: true, mode: 'messages', via: 'native_button', name: activeName };
    }
    const cmdRes = await executeNativeCommand('/persona-sync quiet=false', context);
    if (cmdRes !== null) {
      return { ok: true, mode: 'messages', via: 'slash_command', name: activeName };
    }
    return {
      ok: false,
      reason: 'unavailable',
      message: '当前环境未找到酒馆原生同步入口，可在输入框手动发送 /persona-sync 完成同步。',
    };
  }

  return {
    ok: false,
    reason: 'no_user_messages',
    message: '当前对话里还没有你的历史发言可同步。',
  };
}

export async function setNativeBinding(scope, id, context = getStContext(), api = null) {
  return withPreservedOpeningSwipe(async () => {
    const native = api || await nativeApi();
    if (scope === 'global') {
      if (!id) {
        const settings = powerSettings(context);
        const locked = settings.default_persona ?? settings.defaultPersona ?? null;
        if (locked) {
          if (typeof native?.setPersonaLockState === 'function') {
            await selectNativePersona(locked, context, native);
            await native.setPersonaLockState(false, 'default');
          } else {
            delete settings.default_persona;
            delete settings.defaultPersona;
            const saver = context.saveSettingsDebounced ?? context.saveSettings;
            if (typeof saver === 'function') await Promise.resolve(saver.call(context));
          }
          await emitNativeEvent(context, 'PERSONA_UPDATED', null);
        }
        return true;
      }
      const settings = powerSettings(context);
      if (String(settings.default_persona) !== String(id)) {
        await selectNativePersona(id, context, native);
        if (typeof native?.setPersonaLockState === 'function') await native.setPersonaLockState(true, 'default');
        else await setNativeDefaultPersona(id, context, native);
      }
      return true;
    }
    if (scope === 'session') return id ? selectNativePersona(id, context, native) : false;

    const settings = powerSettings(context);
    if (scope === 'chat') {
      const metadata = getChatMetadata(context);
      if (id) {
        await selectNativePersona(id, context, native);
        if (typeof native?.setPersonaLockState === 'function') await native.setPersonaLockState(true, 'chat');
        else metadata.persona = String(id);
      } else {
        const locked = metadata.persona;
        if (locked) {
          await selectNativePersona(locked, context, native);
          if (typeof native?.setPersonaLockState === 'function') await native.setPersonaLockState(false, 'chat');
          else delete metadata.persona;
        }
      }
      if (typeof native?.setPersonaLockState !== 'function') {
        const saver = context.saveMetadata ?? context.saveMetadataDebounced ?? context.saveChatDebounced;
        if (typeof saver === 'function') await Promise.resolve(saver.call(context));
      }
      await emitNativeEvent(context, 'PERSONA_UPDATED', id || null);
      return true;
    }

    if (scope === 'card') {
      if (typeof native?.setPersonaLockState !== 'function') return false;
      const locked = nativeLockCandidates(settings, context).card;
      if (id) {
        await selectNativePersona(id, context, native);
        await native.setPersonaLockState(true, 'character');
      } else if (locked) {
        await selectNativePersona(locked, context, native);
        await native.setPersonaLockState(false, 'character');
      }
      await emitNativeEvent(context, 'PERSONA_UPDATED', id || null);
      return true;
    }

    return false;
  }, context);
}
export function isElementVisible(item) {
  if (!item || item.hidden) return false;
  const style = typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle(item) : null;
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  if (typeof item.getBoundingClientRect === 'function') {
    const rect = item.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) return true;
  }
  if (typeof item.getClientRects === 'function' && item.getClientRects().length > 0) return true;
  // `position: fixed` drawers (TauriTavern 2.4.0, pinned .fillLeft/.fillRight,
  // MovingUI, and custom themes) always report `offsetParent === null`.
  if (style && style.position === 'fixed' && style.display !== 'none') return true;
  return item.offsetParent !== null;
}
export function findNativePersonaPanel() {
  const blocks = [...document.querySelectorAll('#persona-management-block')];
  return blocks.find(item => isElementVisible(item)) || blocks[0] || null;
}
export async function openNativePersonaPanel() {
  const panel = () => findNativePersonaPanel();
  const isOpen = () => isNativePersonaPanelOpen();
  if (!isOpen()) {
    const button = document.querySelector('#persona-management-button > .drawer-toggle')
      || document.querySelector('#persona-management-button .drawer-toggle')
      || document.querySelector('[data-i18n="Persona Management"]')
      || document.querySelector('#persona-management-button');
    button?.click();
  }
  // The native drawer may render after the click on mobile layouts. Wait for
  // the real block instead of falling back to document.body and creating a
  // detached second page.
  for (let attempt = 0; attempt < 24; attempt += 1) {
    const block = panel();
    if (block && (isOpen() || attempt > 3)) return block;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return panel();
}
export function isNativePersonaPanelOpen() {
  const drawers = [...document.querySelectorAll('#PersonaManagement, #PersonaManagement.drawer-content, #persona-management-button .drawer-content')];
  if (drawers.some(item => {
    if (item.classList?.contains('openDrawer')) {
      const style = typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle(item) : null;
      return !style || (style.display !== 'none' && style.visibility !== 'hidden');
    }
    if (item.classList?.contains('closedDrawer')) return false;
    return isElementVisible(item);
  })) return true;
  const icon = document.querySelector('#persona-management-button .drawer-icon');
  if (icon?.classList?.contains('openIcon')) return true;
  const block = document.querySelector('#persona-management-block');
  return Boolean(block && !block.closest('.closedDrawer') && isElementVisible(block));
}
function syncTakeoverHeaderBarSuppression(drawer, suppress) {
  if (!drawer || typeof drawer.querySelectorAll !== 'function') return;
  const nodes = drawer.querySelectorAll(
    '.user_stats_button, #personas_backup, #personas_restore, :scope > .flex-container:first-child > .flex-container:first-child',
  );
  for (const node of nodes) {
    if (!node?.style) continue;
    if (suppress) {
      if (node.dataset && !Object.prototype.hasOwnProperty.call(node.dataset, 'ytpsOrigDisplay')) {
        node.dataset.ytpsOrigDisplay = node.style.getPropertyValue?.('display') || node.style.display || '';
      }
      if (typeof node.style.setProperty === 'function') {
        node.style.setProperty('display', 'none', 'important');
      } else {
        node.style.display = 'none';
      }
    } else if (node.dataset && Object.prototype.hasOwnProperty.call(node.dataset, 'ytpsOrigDisplay')) {
      const orig = node.dataset.ytpsOrigDisplay || '';
      if (typeof node.style.removeProperty === 'function') {
        node.style.removeProperty('display');
        if (orig) node.style.display = orig;
      } else {
        node.style.display = orig;
      }
      delete node.dataset.ytpsOrigDisplay;
    }
  }
}

export function setNativeTakeover(active = true) {
  const blocks = [...document.querySelectorAll('#persona-management-block')];
  if (!blocks.length) return false;
  for (const block of blocks) {
    block.classList.toggle('ytps-takeover', Boolean(active));
    block.classList.toggle('ytps-native-edit', false);
    const drawer = block.closest?.('#PersonaManagement');
    drawer?.classList?.toggle('ytps-drawer-takeover', Boolean(active));
    syncTakeoverHeaderBarSuppression(drawer, Boolean(active));
  }
  return true;
}
export function setNativeEditMode(active = true) {
  const blocks = [...document.querySelectorAll('#persona-management-block')];
  if (!blocks.length) return false;
  for (const block of blocks) {
    block.classList.toggle('ytps-takeover', false);
    block.classList.toggle('ytps-native-edit', Boolean(active));
    const drawer = block.closest?.('#PersonaManagement');
    drawer?.classList?.toggle('ytps-drawer-takeover', false);
    syncTakeoverHeaderBarSuppression(drawer, false);
  }
  return true;
}
export function focusNativePersona(id) {
  const card = findNativeCard(id);
  card?.scrollIntoView?.({ block: 'nearest' });
  card?.classList.add('ytps-native-focus');
  setTimeout(() => card?.classList.remove('ytps-native-focus'), 1200);
  return Boolean(card);
}
function renameNativeTransferLabels(active = true) {
  const specs = [
    ['#personas_backup', /备份/g, '导出', '将用户设定导出到文件中'],
    ['#personas_restore', /恢复/g, '导入', '从文件中导入用户设定'],
  ];
  for (const [selector, pattern, replacement, title] of specs) {
    const button = document.querySelector(selector);
    if (!button) continue;
    const textNode = button.querySelector('span') || Array.from(button.childNodes || []).find(node => node.nodeType === 3 && (pattern.test(node.nodeValue || '') || Object.prototype.hasOwnProperty.call(button.dataset, 'yantaiOriginalTransferText')));
    pattern.lastIndex = 0;
    if (!textNode) continue;
    if (!Object.prototype.hasOwnProperty.call(button.dataset, 'yantaiOriginalTransferText')) button.dataset.yantaiOriginalTransferText = textNode.textContent || textNode.nodeValue || '';
    if (active) {
      // installEntry also runs after DOM mutations. Assigning textContent even
      // to the same text replaces child nodes and would retrigger the observer.
      const currentText = textNode.textContent || textNode.nodeValue || '';
      const nextText = currentText.replace(pattern, replacement);
      if (nextText !== currentText) textNode.textContent = nextText;
      if (!Object.prototype.hasOwnProperty.call(button.dataset, 'yantaiOriginalTransferTitle')) button.dataset.yantaiOriginalTransferTitle = button.getAttribute('title') || '';
      if (button.getAttribute('title') !== title) button.setAttribute('title', title);
    } else {
      textNode.textContent = button.dataset.yantaiOriginalTransferText || textNode.textContent || textNode.nodeValue || '';
      if (Object.prototype.hasOwnProperty.call(button.dataset, 'yantaiOriginalTransferTitle')) {
        const originalTitle = button.dataset.yantaiOriginalTransferTitle;
        if (originalTitle) button.setAttribute('title', originalTitle); else button.removeAttribute('title');
      }
      delete button.dataset.yantaiOriginalTransferText;
      delete button.dataset.yantaiOriginalTransferTitle;
    }
  }
}

function renameNativePersonaHeader(active = true) {
  const heading = document.querySelector('#PersonaManagement h3');
  if (!heading) return;
  if (active) {
    if (!Object.prototype.hasOwnProperty.call(heading.dataset, 'yantaiOriginalPersonaHeaderDisplay')) heading.dataset.yantaiOriginalPersonaHeaderDisplay = heading.style.display || '';
    heading.style.display = 'none';
  } else if (Object.prototype.hasOwnProperty.call(heading.dataset, 'yantaiOriginalPersonaHeaderDisplay')) {
    heading.style.display = heading.dataset.yantaiOriginalPersonaHeaderDisplay || '';
    delete heading.dataset.yantaiOriginalPersonaHeaderDisplay;
  }
  const label = Array.from(heading.querySelectorAll('span')).find(item => !item.closest('a')) || heading.firstElementChild;
  const help = heading.querySelector('a');
  if (label) {
    if (!Object.prototype.hasOwnProperty.call(label.dataset, 'yantaiOriginalPersonaHeader')) label.dataset.yantaiOriginalPersonaHeader = label.textContent || '';
    label.textContent = active ? '人设管理' : (label.dataset.yantaiOriginalPersonaHeader || label.textContent || '');
  }
  if (help) {
    if (!Object.prototype.hasOwnProperty.call(help.dataset, 'yantaiOriginalPersonaHelpDisplay')) help.dataset.yantaiOriginalPersonaHelpDisplay = help.style.display || '';
    help.style.display = active ? 'none' : (help.dataset.yantaiOriginalPersonaHelpDisplay || '');
    if (!active) delete help.dataset.yantaiOriginalPersonaHelpDisplay;
  }
  if (!active && label) delete label.dataset.yantaiOriginalPersonaHeader;
}
function normalizeChatMessages(value) {
  const messages = Array.isArray(value)
    ? value
    : Array.isArray(value?.messages)
      ? value.messages
      : (typeof value === 'string' && value.trim() ? [{ mes: value, is_user: false }] : []);
  return messages.slice(-12).map(item => ({
    name: String(item?.name || item?.sender || ''),
    is_user: Boolean(item?.is_user ?? item?.isUser ?? item?.role === 'user'),
    mes: String(item?.mes ?? item?.message ?? item?.content ?? '').slice(0, 1600),
  })).filter(item => item.mes.trim());
}

function resolveActivePersonaLorebookName(context, api = null) {
  const current = readNativePersona(context, api);
  const power = powerSettings(context);
  return String(
    current?.lorebook
    || power?.persona_description_lorebook
    || power?.personaDescriptionLorebook
    || '',
  ).trim();
}

function normalizeLoadedWorldBookEntries(data) {
  const entries = data?.entries && typeof data.entries === 'object' ? Object.values(data.entries) : [];
  return entries.map(entry => ({
    key: Array.isArray(entry?.key) ? entry.key.map(String).slice(0, 24) : entry?.key,
    content: String(entry?.content ?? ''),
    comment: String(entry?.comment ?? ''),
    enabled: entry?.disable !== true,
    constant: Boolean(entry?.constant),
    position: entry?.position,
    depth: entry?.depth,
  }));
}

function matchWorldBookCanonicalName(rawName, worldApi = null) {
  const wanted = String(rawName || '').trim();
  if (!wanted) return '';
  const list = Array.isArray(worldApi?.world_names) ? worldApi.world_names : [];
  if (list.includes(rawName)) return rawName;
  if (list.includes(wanted)) return wanted;
  const trimmedHit = list.find(item => typeof item === 'string' && item.trim() === wanted);
  return trimmedHit || wanted;
}

async function loadWorldBookEntriesByName(name, context, worldApi = null) {
  const canonicalName = matchWorldBookCanonicalName(name, worldApi);
  if (!canonicalName) return { ok: false, name: '', entries: [] };
  let data = null;
  if (typeof worldApi?.loadWorldInfo === 'function') {
    try {
      data = await worldApi.loadWorldInfo(canonicalName);
    } catch (_) {
      data = null;
    }
  }
  if ((!data || typeof data !== 'object') && typeof globalThis.fetch === 'function') {
    try {
      const scriptMod = cachedScriptModule;
      const getter = context?.getRequestHeaders || scriptMod?.getRequestHeaders || globalThis.getRequestHeaders;
      const baseHeaders = typeof getter === 'function' ? (getter.call(context, { omitContentType: false }) || {}) : {};
      const headers = { 'Content-Type': 'application/json', ...baseHeaders };
      const resp = await globalThis.fetch('/api/worldinfo/get', {
        method: 'POST',
        headers,
        cache: 'no-store',
        credentials: 'same-origin',
        body: JSON.stringify({ name: canonicalName }),
      });
      if (resp?.ok) {
        const parsed = await resp.json().catch(() => null);
        if (parsed && typeof parsed === 'object') data = parsed;
      }
    } catch (_) {
      data = null;
    }
  }
  if (!data || typeof data !== 'object') return { ok: false, name: canonicalName, entries: [] };
  return { ok: true, name: canonicalName, entries: normalizeLoadedWorldBookEntries(data) };
}

function worldNamesForContext(context, worldApi = {}, api = null) {
  const names = [];
  const add = value => {
    if (Array.isArray(value)) value.forEach(add);
    else if (typeof value === 'string' && value.trim() && !names.includes(value.trim())) names.push(value.trim());
  };
  // Put the active persona's bound lorebook FIRST so large global/character
  // worldbooks can never starve it out of the prompt excerpt budget.
  add(resolveActivePersonaLorebookName(context, api));
  const character = getCurrentCharacter(context);
  const data = character?.data || character || {};
  add(data?.extensions?.world);
  const avatar = String(character?.avatar || data?.avatar || '');
  const charLore = Array.isArray(worldApi.world_info?.charLore) ? worldApi.world_info.charLore : [];
  const extra = charLore.find(item => {
    const key = String(item?.name || '');
    return key && [avatar, data?.name, character?.name].some(value => value && String(value) === key);
  });
  add(extra?.extraBooks);
  const metadata = getChatMetadata(context);
  add(metadata?.world_info ?? metadata?.worldInfo ?? metadata?.chatLorebook);
  // Global books are exposed by world-info.js, not by getContext().
  add(worldApi.selected_world_info);
  add(worldApi.world_info?.globalSelect);
  return names;
}

async function readRelatedWorldbooks(context, api = null, preloadedWorldApi = null) {
  const worldApi = preloadedWorldApi || await import('/scripts/world-info.js').catch(() => null);
  const names = worldNamesForContext(context, worldApi || {}, api);
  if (!worldApi && names.length === 0) return { selected: [], books: [], unavailable: ['world-info.js'] };
  const books = [];
  const unavailable = [];
  for (const name of names) {
    const loaded = await loadWorldBookEntriesByName(name, context, worldApi);
    if (!loaded.ok) { unavailable.push(name); continue; }
    books.push({ name: loaded.name, entries: loaded.entries });
  }
  return { selected: names, books, unavailable };
}

/**
 * Read the native production context. World info is loaded through the
 * official world-info module rather than guessed from getContext(), which
 * intentionally does not expose the live world-book cache.
 * When the active User persona binds a dedicated lorebook, always load its
 * entries into `currentPersona.lorebookData` (unless `includePersonaLorebook: false`),
 * so Milo reads User personas stored in worldbooks even when "相关世界书" is off.
 */
export async function snapshot(context = getStContext(), { includeWorld = true, includePersonaLorebook = true, api = null, worldApi: injectedWorldApi = null } = {}) {
  const character = getCurrentCharacter(context); const data = character?.data || character || {};
  const basePersona = readNativePersona(context, api);
  const personaLoreName = resolveActivePersonaLorebookName(context, api);
  const shouldLoadWorldApi = Boolean(includeWorld || (includePersonaLorebook && personaLoreName));
  const worldApi = injectedWorldApi || (shouldLoadWorldApi ? await import('/scripts/world-info.js').catch(() => null) : null);
  const worldbook = includeWorld ? await readRelatedWorldbooks(context, api, worldApi) : { selected: [], books: [], unavailable: [] };
  let currentPersona = basePersona;
  if (personaLoreName) {
    let lorebookData = null;
    if (includePersonaLorebook) {
      const existing = Array.isArray(worldbook.books)
        ? worldbook.books.find(book => String(book?.name || '').trim() === personaLoreName)
        : null;
      if (existing) {
        lorebookData = { name: existing.name, entries: existing.entries, unavailable: false };
      } else {
        const loaded = await loadWorldBookEntriesByName(personaLoreName, context, worldApi);
        lorebookData = loaded.ok
          ? { name: loaded.name, entries: loaded.entries, unavailable: false }
          : { name: personaLoreName, entries: [], unavailable: true };
      }
    }
    currentPersona = {
      ...basePersona,
      lorebook: personaLoreName,
      ...(lorebookData ? { lorebookData } : {}),
    };
  }
  return {
    character: { name: data.name || character?.name || '', description: data.description || character?.description || '', personality: data.personality || character?.personality || '', scenario: data.scenario || character?.scenario || '', first_mes: data.first_mes || character?.first_mes || '', mes_example: data.mes_example || character?.mes_example || '', creator_notes: data.creator_notes || character?.creator_notes || '', avatar: character?.avatar || '' },
    chat: normalizeChatMessages(context?.chat),
    worldbook,
    currentPersona,
  };
}

export function createAdapter({ namespace = EXTENSION_ID, version = '0.2.0', report = () => {} } = {}) {
  const context = () => getStContext(); const listeners = new Map(); const hookedButtons = new Set(); const ownedQuickEntries = new Set(); let native = null;
  const loadNativeApi = async () => { if (!native) native = await nativeApi(); return native; };
  const onNativeDomInput = event => {
    const target = event?.target;
    if (!target || typeof target.matches !== 'function') return;
    if (
      target.matches('#persona_description, #your_name, #persona_depth_value, #persona_depth_role, #persona_description_position')
      || (typeof target.closest === 'function' && target.closest('#persona-management-block') && !target.closest('.ytps-root'))
    ) {
      const activeId = String(currentNativeId(context(), native) || '').trim();
      markPersonaModifiedLocally(activeId);
    }
  };
  globalThis.document?.addEventListener?.('input', onNativeDomInput, { passive: true, capture: true });
  globalThis.document?.addEventListener?.('change', onNativeDomInput, { passive: true, capture: true });
  const on = (name, fn) => {
    const ctx = context(); const source = ctx.eventSource; const types = ctx.eventTypes || ctx.event_types || {}; const type = types[name] || name;
    if (!source?.on || typeof fn !== 'function') return;
    const key = name + ':' + fn;
    const existing = listeners.get(key);
    if (existing && existing[0] === source) return;
    if (existing) {
      const [oldSource, oldType, oldHandler] = existing;
      if (oldSource?.removeListener) oldSource.removeListener(oldType, oldHandler); else oldSource?.off?.(oldType, oldHandler);
    }
    source.on(type, fn); listeners.set(key, [source, type, fn]);
  };
  const off = (name, fn) => {
    const key = name + ':' + fn; const record = listeners.get(key); if (!record) return;
    const [source, type, handler] = record;
    if (source?.removeListener) source.removeListener(type, handler); else source?.off?.(type, handler);
    listeners.delete(key);
  };
  const dispose = () => {
    globalThis.document?.removeEventListener?.('input', onNativeDomInput, { capture: true });
    globalThis.document?.removeEventListener?.('change', onNativeDomInput, { capture: true });
    for (const [key, [source, type, fn]] of listeners) {
      if (source?.removeListener) source.removeListener(type, fn); else source?.off?.(type, fn);
      listeners.delete(key);
    }
    for (const button of hookedButtons) {
      const handler = button.__yantaiPersonaStudioOpenHandler;
      if (handler) button.removeEventListener('click', handler);
      if (Object.prototype.hasOwnProperty.call(button, '__yantaiPersonaStudioOriginalTitle')) {
        const title = button.__yantaiPersonaStudioOriginalTitle;
        if (title === null) button.removeAttribute?.('title'); else button.setAttribute?.('title', title);
      }
      delete button.__yantaiPersonaStudioOriginalTitle;
      delete button.__yantaiPersonaStudioOpenHandler;
      delete button.dataset.yantaiPersonaHooked;
    }
    hookedButtons.clear();
    for (const entry of ownedQuickEntries) entry.remove?.();
    ownedQuickEntries.clear();
    globalThis.document?.getElementById?.('yantai-persona-studio-entry')?.remove?.();
    renameNativeTransferLabels(false);
    renameNativePersonaHeader(false);
    const block = document.querySelector('#persona-management-block');
    block?.classList.remove('ytps-takeover', 'ytps-native-edit');
    document.querySelector('#PersonaManagement')?.classList?.remove('ytps-drawer-takeover');
  };
  const loadExtensionState = async (fallback = {}) => ({ ...fallback, ...getExtensionSettings(context(), namespace) });
  const saveExtensionState = async state => saveExtensionSettings(state, context(), namespace);
  const normalizeState = state => ({
    ...state,
    version: Math.max(Number(state?.version || 0), 3),
    personaMeta: state?.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {},
    personaGroups: Array.isArray(state?.personaGroups) ? state.personaGroups.filter(group => group && typeof group === 'object' && String(group.id || '').trim() && String(group.name || '').trim()).map(group => ({ id: String(group.id), name: String(group.name).trim().slice(0, 40), createdAt: Number(group.createdAt || 0) || Date.now() })) : [],
    personaTags: normalizePersonaTagCatalog(state?.personaTags),
    drafts: Array.isArray(state?.drafts) ? state.drafts : [],
    gallery: Array.isArray(state?.gallery) ? state.gallery : [],
    assistantThreads: state?.assistantThreads && typeof state.assistantThreads === 'object' ? state.assistantThreads : {},
    assistantActiveThreadKey: String(state?.assistantActiveThreadKey || ''),
    assistantTemplateId: String(state?.assistantTemplateId || 'auto').trim() || 'auto',
    assistantTemplateUpdatedAt: Number(state?.assistantTemplateUpdatedAt || 0) || 0,
    assistantUseActivePreset: Boolean(state?.assistantUseActivePreset),
    assistantUseActivePresetUpdatedAt: Number(state?.assistantUseActivePresetUpdatedAt || 0) || 0,
    assistantTemplates: Array.isArray(state?.assistantTemplates)
      ? state.assistantTemplates
          .filter(t => t && typeof t === 'object' && String(t.id || '').trim() && String(t.name || '').trim() && (String(t.skeleton || '').trim() || String(t.guide || '').trim()))
          .map(t => ({
            id: String(t.id).trim(),
            name: String(t.name).trim().slice(0, 32),
            skeleton: String(t.skeleton || '').trim().slice(0, 2600),
            guide: String(t.guide || '').trim().slice(0, 600),
            updatedAt: Number(t.updatedAt || 0) || Date.now(),
          }))
          .slice(0, 30)
      : [],
    assistantTemplatesRemoved: state?.assistantTemplatesRemoved && typeof state.assistantTemplatesRemoved === 'object' ? state.assistantTemplatesRemoved : {},
    assistantVibeChips: Array.isArray(state?.assistantVibeChips)
      ? state.assistantVibeChips
          .filter(v => v && typeof v === 'object' && String(v.id || '').trim() && String(v.label || '').trim())
          .map(v => ({
            id: String(v.id).trim(),
            label: String(v.label).trim().slice(0, 18),
            hint: String(v.hint || '').trim().slice(0, 320),
          }))
          .slice(0, 24)
      : null,
    assistantVibeChipsUpdatedAt: Number(state?.assistantVibeChipsUpdatedAt || 0) || 0,
    ui: { tab: 'current', libraryGroup: 'all', libraryTags: [], ...(state?.ui || {}) },
  });
  const nativePersonas = () => listNativePersonas(context(), native);
  const resolvePersona = ({ state, target: passedTarget } = {}) => { const ctx = context(); const nativeBindings = readPersonaBindings(ctx, namespace); const binding = resolveBinding({ ...nativeBindings, session: state?.sessionOverride ?? nativeBindings.session }, ctx); const all = listNativePersonas(ctx, native); const persona = all.find(item => String(item.id) === String(binding.personaId)) || (binding.scope === 'none' ? readNativePersona(ctx, native) : null); return { ...binding, persona, target: passedTarget || { cardKey: getCardFingerprint(ctx), chatKey: getChatId(ctx) || 'current-chat' }, all }; };
  const writeBinding = async ({ scope, mode, personaId = null }) => setNativeBinding(scope, mode === 'none' ? null : personaId, context(), await nativeApi());
  const createDraftPersona = value => ({ ...value, id: value?.id || 'draft_' + Date.now().toString(36), source: value?.source || 'yantai' });
  const installEntry = async () => {
    // The native top button is deliberately left untouched. SillyTavern's
    // drawer handler owns its async open/close animation; observing the final
    // class state avoids the old double-toggle race and keeps other drawers
    // (including the wand) independent.
    document.getElementById('yantai-persona-studio-entry')?.remove?.();
    renameNativeTransferLabels(true);
    renameNativePersonaHeader(true);
  };
  return { context, on, off, dispose, loadNativeApi, loadExtensionState, saveExtensionState, normalizeState, readExternalPersonaTags: () => readExternalPersonaTags(context(), cachedScriptModule), readExternalPersonaVersion: (personaId = '') => readExternalPersonaVersion(personaId, context(), native), readLiveNativePersonaSignature: () => readLiveNativePersonaSignature(context(), native), preloadExternalTags: async () => { await scriptApi().catch(() => null); return readExternalPersonaTags(context(), cachedScriptModule); }, chatKey: ctx => getChatId(ctx) || 'current-chat', cardKey: ctx => getStableCardKey(ctx), cardFingerprint: ctx => getCardFingerprint(ctx), targetKey: personaTargetKey, threadMatchesTarget, currentCharacter: getCurrentCharacter, chatTitle: ctx => ctx?.chatMetadata?.title || ctx?.chatName || '当前存档', contextSnapshot: async (options = {}) => snapshot(context(), { ...options, api: native || await loadNativeApi().catch(() => null) }), nativePersonas, readNativePersona: () => readNativePersona(context(), native), readNativePersonas: nativePersonas, resolvePersona, createDraftPersona, createPersona: async value => createNativePersona(value, context(), await loadNativeApi()), referencesToPersona: () => [], clearPersonaReferences: async () => {}, writeBinding, applyPersona: async persona => selectNativePersona(persona?.nativeId || persona?.id, context(), await loadNativeApi()), setDefault: async id => setNativeDefaultPersona(id, context(), await loadNativeApi()), updatePersona: async (id, patch) => updateNativePersona(id, patch, context(), await loadNativeApi()), choosePersonaLorebook: async id => choosePersonaLorebook(id, context(), await loadNativeApi()), openPersonaLorebook: async bookName => openPersonaLorebook(bookName), deletePersona: async (id, options = {}) => deleteNativePersona(id, context(), await loadNativeApi(), options), deletePersonasBatch: async (ids = [], options = {}) => deleteNativePersonasBatch(ids, { ...options, context: context(), api: await loadNativeApi() }), purgeOrphanPersonas: async (ids = null, options = {}) => purgeOrphanNativePersonas(ids, { ...options, context: context(), api: await loadNativeApi() }), reconcileMissingAvatarPersonas: async () => reconcileMissingAvatarPersonas({ context: context(), api: await loadNativeApi() }), fetchExistingAvatarFiles: async (options = {}) => fetchExistingAvatarFiles({ ...options, context: context() }), flushNativeSettingsSave: async () => flushNativeSettingsSave(context()), duplicatePersona: async id => duplicateNativePersona(id, context(), await loadNativeApi()), focusNativePersona, findNativePersonaPanel, isElementVisible, openNativePersonaPanel, isNativePersonaPanelOpen, setNativeTakeover, setNativeEditMode, setNativePresentation: active => { renameNativeTransferLabels(active); renameNativePersonaHeader(active); }, installEntry, listNativePersonas, isPlaceholderPersonaName, isPlaceholderPersonaBody, isPlaceholderPersonaRecord, markPersonaDeletedLocally, isPersonaDeletedLocally, markAvatarFileAdded, markAvatarFileRemoved, markPersonaModifiedLocally, isPersonaModifiedLocally, hasRecentLocalPersonaMutation, syncActivePersonaRuntimeFields: (explicitId = '') => syncActivePersonaRuntimeFields(context(), native, explicitId), syncActivePersonaUserName: async (explicitName = '') => syncActivePersonaUserName(context(), native, explicitName), mergeNativePersonasFromPayload: (raw, options = {}) => mergeNativePersonasFromPayload(raw, { ...options, context: context(), api: native }), syncNativePersonasFromServer: async (options = {}) => syncNativePersonasFromServer({ ...options, context: context(), api: await loadNativeApi() }), readPersonaBindings: () => readPersonaBindings(context(), namespace), selectNativePersona: async id => selectNativePersona(id, context(), await loadNativeApi()), syncPersonaToChat: async options => syncCurrentPersonaToChat(context(), await loadNativeApi(), options), setNativeBinding: async (scope, id) => setNativeBinding(scope, id, context(), await loadNativeApi()), withPreservedOpeningSwipe: fn => withPreservedOpeningSwipe(fn, context()), uploadNativeAvatar, uploadGalleryAsset: async (file, options = {}) => uploadGalleryAsset(file, { ...options, context: context() }), deleteGalleryAsset: async url => deleteGalleryAsset(url, { context: context() }), removeLegacyGalleryAvatar: async file => removeLegacyGalleryAvatar(file, { context: context() }), report, version };
}
export { nativeApi, normalizeBinding, normalizeChatMessages, worldNamesForContext };
