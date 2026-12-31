/*
 * 砚台 · 人设馆 0.2
 * A native SillyTavern persona workspace. Native personas, descriptions and
 * locks are read from ST; this extension adds an organiser, gallery and AI
 * helper around the existing panel.
 */
import { PERSONA_VERSION, createVersionManager } from './versions.js?v=1.2.31';
import { openVersionDialog } from './version-ui.js?v=1.2.12';
import { createAdapter, getExtensionSettings, normalizePersonaTagCatalog, normalizePersonaTagList, normalizeTagColor } from './adapter.js?v=1.2.30';
import { createStorage } from './storage.js?v=1.2.12';
import * as uiModule from './ui.js?v=1.2.31';
import { createAiHelper, normalizeCustomTemplates, normalizeVibeChips } from './ai.js?v=1.2.30';
import { createSyncClient } from './sync-client.js?v=1.2.12';

(async () => {
  'use strict';

  const VERSION = PERSONA_VERSION;
  const NS = 'yantai-persona-studio';
  const root = globalThis;
  // 移动端浏览器 / WebView 破除 style.css 强缓存，确保每次升级样式立即可见
  try {
    const cssLinks = root.document?.querySelectorAll?.('link[rel="stylesheet"][href*="yantai-persona-studio/style.css"]');
    if (cssLinks?.length) {
      for (const link of cssLinks) {
        const href = String(link.getAttribute('href') || '');
        if (!href.includes(`v=${VERSION}`)) {
          const base = href.split('?')[0];
          link.setAttribute('href', `${base}?v=${encodeURIComponent(VERSION)}`);
        }
      }
    }
  } catch { /* ignore */ }
  const CONTROL_REGISTRY_KEY = Symbol.for('yantai.control.registry.v1');
  const RUNTIME_KEY = '__yantaiPersonaStudioRuntime';
  const previousRuntime = root[RUNTIME_KEY];
  if (previousRuntime?.dispose) {
    try { await previousRuntime.dispose(); } catch (error) { console.warn('[砚台·人设馆] previous runtime cleanup failed', error); }
  }
  const report = (message, type = 'info') => {
    const toast = root.toastr;
    if (toast?.[type]) toast[type](message, '砚台 · 人设馆');
    else (type === 'error' ? console.error : console.log)('[砚台·人设馆]', message);
  };

  function element(tag, className = '', text = '') {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }
  function button(text, className, click, title) {
    const el = element('button', className, text); el.type = 'button';
    if (title) { el.title = title; el.setAttribute('aria-label', title); }
    if (click) el.addEventListener('click', click);
    return el;
  }
  function dialog(title) {
    const modal = document.createElement('dialog'); modal.className = 'ytps-version-dialog';
    const head = element('header', 'ytps-version-head');
    const heading = element('h2', '', title); const close = button('×', 'ytps-version-close', () => modal.close(), '关闭');
    head.append(heading, close);
    const body = element('div', 'ytps-version-body'); const notice = element('p', 'ytps-version-notice');
    modal.append(head, body, notice); document.body.append(modal);
    modal.addEventListener('close', () => modal.remove(), { once: true });
    modal.addEventListener('click', event => { if (event.target === modal) modal.close(); });
    try { modal.showModal(); } catch (_) { modal.setAttribute('open', ''); }
    return { modal, body, notice };
  }

  let adapter;
  let storage;
  let ui;
  let ai;
  let app;
  let state;
  let initialized = false;
  let observer = null;
  let panelObserver = null;
  let avatarListObserver = null;
  let avatarListTimer = null;
  let panelObserverTargets = new WeakSet();
  let observerTimer = null;
  let bootTimers = [];
  let externalWatchTimers = [];
  let externalMutationTimer = null;
  let externalEventCleanup = null;
  let lastKnownPersonaSignature = '';
  let stateHydratedPromise = null;
  let disposed = false;
  let editMode = false;
  let lastNativeOpen = null;
  let syncTimer = null;
  let snapshotSaveTimer = null;
  let controlModule = null;
  let versionManager = null;
  let gallerySync = null;
  let gallerySyncDirty = true;
  let syncClient = null;
  let syncRevision = null;
  let syncStatus = 'checking';
  // The server plugin is the strongest sync provider.  When it is not
  // installed, SillyTavern still persists this extension's namespace through
  // extensionSettings + saveSettingsDebounced, so ordinary installs can sync
  // without copying a second plugin.  This fallback has no server CAS.
  let syncMode = 'checking';
  let syncRemoteState = null;
  let pendingSyncNotice = false;
  let pendingGalleryNotice = false;
  // The selected assistant thread is a browser-local navigation choice. It
  // must never be persisted in shared settings, otherwise opening the plugin
  // on another device can switch that device into the wrong page. Keep the
  // choice in localStorage so a reload on the same device does not hide a
  // freshly-created thread.
  const LOCAL_THREAD_STORAGE_BASE = `${NS}.assistant-thread.v1`;
  // Milo is a user-owned notebook rather than a property of the currently
  // open role card. Legacy card/chat threads are merged into this portable
  // base thread during load, while an explicit "新开一段" session keeps its
  // own local navigation key.
  const GLOBAL_ASSISTANT_THREAD_KEY = 'milo-global';
  function threadStorage() { try { return root.sessionStorage || root.localStorage; } catch (_) { return null; } }
  function storageScope() {
    let context = null;
    try { context = root.SillyTavern?.getContext?.() || null; } catch (_) { /* use the origin fallback */ }
    const user = context?.user?.profile || context?.user || context?.currentUser || {};
    const identity = user?.handle || user?.username || user?.id || context?.userId || root.location?.origin || 'local';
    return encodeURIComponent(String(identity)).replace(/%/g, '_').slice(0, 120) || 'local';
  }
  function scopedStorageKey(base) { return `${base}.${storageScope()}`; }
  function readLocalAssistantThreadKey() {
    try { return String(threadStorage()?.getItem(scopedStorageKey(LOCAL_THREAD_STORAGE_BASE)) || ''); } catch (_) { return ''; }
  }
  function writeLocalAssistantThreadKey(value) {
    try { if (value) threadStorage()?.setItem(scopedStorageKey(LOCAL_THREAD_STORAGE_BASE), String(value)); else threadStorage()?.removeItem(scopedStorageKey(LOCAL_THREAD_STORAGE_BASE)); } catch (_) { /* private mode or quota */ }
  }
  let localAssistantThreadKey = readLocalAssistantThreadKey();
  let assistantGenerationToken = 0;
  let assistantAbortController = null;
  let refreshSequence = 0;
  let resumeListenersCleanup = null;
  let lastResumeSyncAt = 0;
  let resumeSyncInFlight = null;
  let healingPersonasPromise = null;
  const checkedPlaceholderAt = new Map();

  function controlRegistry() {
    const existing = root[CONTROL_REGISTRY_KEY];
    if (existing && existing.version === 1 && existing.modules instanceof Map) return existing;
    const registry = existing && typeof existing === 'object' ? existing : {};
    registry.version = 1;
    registry.modules = registry.modules instanceof Map ? registry.modules : new Map();
    root[CONTROL_REGISTRY_KEY] = registry;
    return registry;
  }

  function registerControlModule() {
    const registry = controlRegistry();
    controlModule = {
      id: NS,
      label: '人设库与人设助手',
      version: VERSION,
      schemaVersion: 3,
      namespace: NS,
      inspect() {
        const ctx = adapter?.context?.() || {};
        const gallery = Array.isArray(state?.gallery) ? state.gallery : [];
        const previewCount = gallery.filter(item => String(item?.url || '').trim()).length;
        const missingPreview = Math.max(0, gallery.length - previewCount);
        const threads = state?.assistantThreads && typeof state.assistantThreads === 'object' ? state.assistantThreads : {};
        return {
          installed: true,
          enabled: state?.enabled !== false,
          health: missingPreview || ['unavailable', 'error', 'conflict', 'needs-migration'].includes(syncStatus) ? 'degraded' : 'ok',
          sources: [
            { kind: 'persona-sync-server', namespace: NS, scope: 'server', portable: 'yes', readable: syncMode === 'server', writable: syncMode === 'server' && syncStatus === 'ready' },
            { kind: 'host-settings-sync', namespace: NS, scope: 'host', portable: 'yes', readable: true, writable: syncMode === 'host' },
            { kind: 'indexeddb', namespace: 'yantai-persona-studio/assets', scope: 'device', portable: 'no', readable: true, writable: true, count: gallery.length, missingCount: missingPreview },
          ],
          checks: [
            { id: 'gallery-preview', label: '图库预览', status: missingPreview ? 'degraded' : 'ok', detail: missingPreview ? `${missingPreview} 项只有元数据，当前设备没有可用预览` : `本设备可预览 ${previewCount} 项` },
            { id: 'assistant-history', label: 'Milo 记录', status: 'ok', detail: `${Object.keys(threads).length} 个对话线程保存在人设馆设置中` },
            { id: 'sync', label: '数据同步', status: syncStatus === 'ready' || syncStatus === 'host-ready' ? 'ok' : 'degraded', detail: syncMode === 'server' && syncStatus === 'ready' ? `安全同步服务端版本 ${syncRevision || '0'}` : syncMode === 'host' ? '通过酒馆扩展设置同步（保护有限，无需额外插件）' : syncStatus === 'needs-migration' ? '等待明确迁移旧版记录' : syncStatus === 'conflict' ? '存在待处理冲突，已停止覆盖' : '同步服务未连接' },
            { id: 'context', label: '当前酒馆上下文', status: ctx ? 'ok' : 'unknown', detail: root.location?.origin || '当前来源未知' },
          ],
        };
      },
      open(options = {}) { return open(options); },
      openNative() { return openNative(); },
      async setEnabled(value) {
        state.enabled = Boolean(value);
        writeLocalSettings({ enabled: state.enabled });
        if (!state.enabled && snapshotSaveTimer) {
          clearTimeout(snapshotSaveTimer);
          snapshotSaveTimer = null;
        }
        try { await adapter?.saveExtensionState?.({ enabled: state.enabled }); } catch (_) { /* local setting remains authoritative */ }
        if (!state.enabled) {
          lastNativeOpen = null;
          editMode = false;
          app?.close();
          adapter?.setNativeTakeover?.(false);
          adapter?.setNativeEditMode?.(false);
          adapter?.setNativePresentation?.(false);
        } else {
          await refresh();
          adapter?.setNativePresentation?.(true);
          await adapter?.installEntry?.();
          // The native drawer may already be open when the user re-enables
          // the module. Force a fresh state check so takeover resumes without
          // requiring a close/reopen click.
          lastNativeOpen = null;
          await syncNativeDrawer();
        }
        updateSettingsUi();
        root.dispatchEvent?.(new CustomEvent('yantai:control:updated'));
        return state.enabled;
      },
      async migrateToSafeSync() { const result = await migrateToSafeSync(); updateSettingsUi(); return result; },
    };
    registry.modules.set(NS, controlModule);
    root.dispatchEvent?.(new CustomEvent('yantai:control:updated'));
  }

  function unregisterControlModule() {
    const registry = root[CONTROL_REGISTRY_KEY];
    if (registry?.modules instanceof Map && registry.modules.get(NS) === controlModule) registry.modules.delete(NS);
    root.dispatchEvent?.(new CustomEvent('yantai:control:updated'));
    controlModule = null;
  }

  const localSettingBase = 'yantai-persona-studio.local-settings.v1';
  function localSettingKey() { return scopedStorageKey(localSettingBase); }
  function readLocalSettings() {
    try {
      const scoped = JSON.parse(globalThis.localStorage?.getItem(localSettingKey()) || 'null');
      const base = JSON.parse(globalThis.localStorage?.getItem(localSettingBase) || 'null');
      return {
        ...(base && typeof base === 'object' ? base : {}),
        ...(scoped && typeof scoped === 'object' ? scoped : {}),
      };
    } catch (_) { return {}; }
  }
  function writeLocalSettings(patch = {}) {
    try {
      const current = readLocalSettings();
      const next = JSON.stringify({ ...current, ...patch });
      globalThis.localStorage?.setItem(localSettingKey(), next);
      globalThis.localStorage?.setItem(localSettingBase, next);
    } catch (_) { /* private mode or quota */ }
  }
  function pendingStateKey() { return scopedStorageKey('yantai-persona-studio.pending-sync.v1'); }
  function queuePendingState(value) {
    try { globalThis.localStorage?.setItem(pendingStateKey(), JSON.stringify(value)); } catch (_) { /* keep the in-memory copy */ }
  }
  function readPendingState() {
    try {
      const value = JSON.parse(globalThis.localStorage?.getItem(pendingStateKey()) || 'null');
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch (_) { return null; }
  }
  function clearPendingState() {
    try { globalThis.localStorage?.removeItem(pendingStateKey()); } catch (_) {}
    pendingSyncNotice = false;
  }

  function stopObserver() {
    observer?.disconnect?.();
    observer = null;
    panelObserver?.disconnect?.();
    panelObserver = null;
    avatarListObserver?.disconnect?.();
    avatarListObserver = null;
    if (avatarListTimer) clearTimeout(avatarListTimer);
    avatarListTimer = null;
    panelObserverTargets = new WeakSet();
    if (observerTimer) clearTimeout(observerTimer);
    observerTimer = null;
    for (const timer of bootTimers) clearTimeout(timer);
    bootTimers = [];
    for (const timer of externalWatchTimers) clearTimeout(timer);
    externalWatchTimers = [];
    if (externalMutationTimer) clearTimeout(externalMutationTimer);
    externalMutationTimer = null;
    externalEventCleanup?.();
    externalEventCleanup = null;
    if (globalThis.document?.body?.dataset) delete globalThis.document.body.dataset.yantaiPersonaObserver;
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    try { assistantAbortController?.abort(); } catch (_) {}
    assistantAbortController = null;
    stopObserver();
    resumeListenersCleanup?.();
    resumeListenersCleanup = null;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = null;
    if (snapshotSaveTimer) clearTimeout(snapshotSaveTimer);
    snapshotSaveTimer = null;
    versionManager?.dispose?.();
    versionManager = null;
    adapter?.dispose?.();
    app?.dispose?.();
    document.getElementById('ytps-settings')?.remove?.();
    unregisterControlModule();
    initialized = false;
    if (root[RUNTIME_KEY]?.dispose === dispose) delete root[RUNTIME_KEY];
  }

  root[RUNTIME_KEY] = { dispose };

  function loadModules() {
    adapter = createAdapter({ namespace: NS, version: VERSION, report });
    // Kick off the native personas.js module import in the background without
    // blocking UI mount on cold TauriTavern startups; refresh once it resolves.
    void adapter.loadNativeApi().then(mod => {
      if (mod && app && !disposed) void refresh();
    }).catch(() => {});
    storage = createStorage({ namespace: NS, report });
    ui = uiModule;
    ai = createAiHelper({ namespace: NS, version: VERSION, adapter, report });
    const getDynamicHeaders = opts => {
      const ctx = adapter?.context?.();
      const getter = ctx?.getRequestHeaders || globalThis.getRequestHeaders;
      return typeof getter === 'function' ? getter.call(ctx, opts) : {};
    };
    syncClient = createSyncClient({ getRequestHeaders: getDynamicHeaders, clientVersion: VERSION });
  }

  function buildStarterGalleryItems() {
    const defs = [
      { id: 'starter_avatar_01', file: 'starter-01-gufeng.jpg', name: '莲池青衫（古风示例）' },
      { id: 'starter_avatar_02', file: 'starter-02-modern-f.jpg', name: '奶霜卷发（现代女示例）' },
      { id: 'starter_avatar_03', file: 'starter-03-silver-m.jpg', name: '银发少年（现代男示例）' },
      { id: 'starter_avatar_04', file: 'starter-04-street-m.jpg', name: '海畔红挑（潮酷男示例）' },
    ];
    return defs.map((def, idx) => {
      let url = `./scripts/extensions/third-party/yantai-persona-studio/assets/starter-avatars/${def.file}`;
      try {
        url = new URL(`./assets/starter-avatars/${def.file}`, import.meta.url).pathname;
      } catch (_) { /* fallback to relative path */ }
      const stamp = 1000 + (defs.length - idx);
      return {
        id: def.id,
        kind: 'avatar',
        name: def.name,
        mime: 'image/jpeg',
        size: 0,
        hash: def.id,
        createdAt: stamp,
        updatedAt: stamp,
        remoteUrl: url,
        url,
        previewUrl: url,
        source: 'starter',
        isStarter: true,
      };
    });
  }

  function defaultState() {
    // Persona folders belong to the extension organiser rather than the
    // native persona store.  A missing groupId deliberately means “未分类”,
    // so older settings remain compatible without a migration pass.
    return { version: 3, enabled: true, personaMeta: {}, personaGroups: [], personaTags: [], gallery: [], galleryRemoved: {}, starterGallerySeeded: false, assistantThreads: {}, assistantGlobalClearedAt: 0, assistantActiveThreadKey: '', assistantTemplateId: 'auto', assistantTemplateUpdatedAt: 0, assistantUseActivePreset: false, assistantUseActivePresetUpdatedAt: 0, assistantTemplates: [], assistantTemplatesRemoved: {}, assistantVibeChips: null, assistantVibeChipsUpdatedAt: 0, ui: { tab: 'current', gallerySheet: 'avatars', selectedAssetId: '', editingPersonaId: '', libraryGroup: 'all', libraryTags: [] } };
  }

  function sharedState(source = state) {
    const value = source && typeof source === 'object' ? source : {};
    const { ui: _ui, assistantActiveThreadKey: _active, sessionOverride: _session, enabled: _enabled, turnRepairs: _turnRepairs, ...shared } = value;
    if (shared.gallerySync && typeof shared.gallerySync === 'object') {
      const gallerySync = { ...shared.gallerySync };
      if (Array.isArray(gallerySync.assets)) {
        gallerySync.assets = gallerySync.assets.map(item => {
          const copy = { ...item };
          for (const key of ['data', 'blob', 'base64', 'url', 'remoteUrl', 'previewUrl', 'thumbnailUrl']) {
            if (/^(?:data:|blob:)/i.test(String(copy[key] || ''))) delete copy[key];
          }
          return copy;
        }).filter(item => {
          const image = /^image\//i.test(String(item?.mime || ''));
          return Boolean(item?.id) && (!image || String(item.remoteUrl || item.url || '').trim());
        });
      }
      shared.gallerySync = gallerySync;
    }
    if (Array.isArray(shared.gallery)) {
      const fields = ['id', 'kind', 'name', 'mime', 'size', 'hash', 'createdAt', 'updatedAt', 'remoteUrl', 'previewUrl', 'thumbnailUrl', 'remoteResetAt', 'source', 'avatarId', 'isStarter'];
      shared.gallery = shared.gallery.map(item => {
        const copy = {};
        for (const field of fields) if (item?.[field] !== undefined) copy[field] = item[field];
        for (const field of ['url', 'remoteUrl', 'previewUrl', 'thumbnailUrl']) {
          if (/^(?:data:|blob:)/i.test(String(copy[field] || ''))) delete copy[field];
        }
        return copy;
      }).filter(item => {
        const image = /^image\//i.test(String(item?.mime || ''));
        return item.id && (!image || String(item.remoteUrl || item.url || '').trim());
      });
    }
    return { ...shared, version: Math.max(Number(shared.version || 0), 3) };
  }
  function isPlaceholderName(name) {
    if (typeof adapter?.isPlaceholderPersonaName === 'function') {
      return adapter.isPlaceholderPersonaName(name);
    }
    const clean = String(name ?? '').trim();
    return !clean || clean === '[Unnamed Persona]';
  }
  function isPlaceholderBody(record = {}) {
    if (!record || typeof record !== 'object') return true;
    if (typeof adapter?.isPlaceholderPersonaBody === 'function') {
      return adapter.isPlaceholderPersonaBody(record);
    }
    return !(
      String(record.description || '').trim()
      || String(record.title || record.note || '').trim()
      || String(record.lorebook || '').trim()
    );
  }
  function isPlaceholderSnapshot(record = {}) {
    if (!record || typeof record !== 'object') return true;
    if (typeof adapter?.isPlaceholderPersonaRecord === 'function') {
      return adapter.isPlaceholderPersonaRecord(record.name, record);
    }
    return isPlaceholderName(record.name) && isPlaceholderBody(record);
  }
  function normalizePersonaSnapshot(persona = {}, updatedAt = Date.now(), fallbackName = '') {
    if (!persona || typeof persona !== 'object' || isPlaceholderSnapshot(persona)) return null;
    const resolvedName = !isPlaceholderName(persona.name)
      ? String(persona.name || '').trim()
      : (!isPlaceholderName(fallbackName) ? String(fallbackName || '').trim() : '');
    if (!resolvedName) return null;
    return {
      name: resolvedName,
      description: String(persona.description || ''),
      title: String(persona.title || persona.note || ''),
      lorebook: String(persona.lorebook || ''),
      ...(persona.position !== undefined ? { position: Number(persona.position) } : {}),
      ...(persona.depth !== undefined ? { depth: Number(persona.depth) } : {}),
      ...(persona.role !== undefined ? { role: Number(persona.role) } : {}),
      updatedAt: Number(updatedAt || Date.now()) || Date.now(),
    };
  }
  function snapshotContentMatches(a = {}, b = {}) {
    if (!a || !b) return false;
    return String(a.name || '').trim() === String(b.name || '').trim()
      && String(a.description || '') === String(b.description || '')
      && String(a.title || '') === String(b.title || '')
      && String(a.lorebook || '') === String(b.lorebook || '');
  }
  function hasSharedData(value = state, { includeSnapshots = false } = {}) {
    const shared = sharedState(value);
    const hasMeta = Object.values(shared.personaMeta || {}).some(meta =>
      Boolean(meta?.groupId || (Array.isArray(meta?.tags) && meta.tags.length > 0) || (includeSnapshots && meta?.snapshot && !meta?.deletedAt)),
    );
    return hasMeta
      || Array.isArray(shared.personaGroups) && shared.personaGroups.length > 0
      || Array.isArray(shared.personaTags) && shared.personaTags.length > 0
      || Array.isArray(shared.gallery) && shared.gallery.some(item => !item?.isStarter)
      || Object.values(shared.assistantThreads || {}).some(thread => Array.isArray(thread?.turns) && thread.turns.length > 0)
      || Array.isArray(shared.drafts) && shared.drafts.length > 0
      || Boolean(shared.gallerySync);
  }
  function mergeSharedState(remote = {}, local = {}) {
    const result = { ...local, ...remote };
    result.starterGallerySeeded = Boolean(local.starterGallerySeeded || remote.starterGallerySeeded);
    const assistantGlobalClearedAt = Math.max(Number(remote.assistantGlobalClearedAt || 0), Number(local.assistantGlobalClearedAt || 0));
    const survivesAssistantClear = turn => assistantGlobalClearedAt <= 0 || Number(turn?.at || 0) > assistantGlobalClearedAt;
    result.assistantGlobalClearedAt = assistantGlobalClearedAt;
    const mergedPersonaMeta = {};
    const metaKeys = new Set([
      ...Object.keys(local.personaMeta && typeof local.personaMeta === 'object' ? local.personaMeta : {}),
      ...Object.keys(remote.personaMeta && typeof remote.personaMeta === 'object' ? remote.personaMeta : {}),
    ]);
    for (const id of metaKeys) {
      const localEntry = local.personaMeta?.[id];
      const remoteEntry = remote.personaMeta?.[id];
      const lObj = localEntry && typeof localEntry === 'object' ? localEntry : {};
      const rObj = remoteEntry && typeof remoteEntry === 'object' ? remoteEntry : {};
      const entry = { ...lObj, ...rObj };
      const deletedAt = Math.max(Number(lObj.deletedAt || 0), Number(rObj.deletedAt || 0));
      const lSnap = !isPlaceholderSnapshot(lObj.snapshot) ? lObj.snapshot : null;
      const rSnap = !isPlaceholderSnapshot(rObj.snapshot) ? rObj.snapshot : null;
      let chosenSnap = null;
      if (lSnap && rSnap) {
        chosenSnap = Number(rSnap.updatedAt || 0) >= Number(lSnap.updatedAt || 0) ? rSnap : lSnap;
      } else {
        chosenSnap = rSnap || lSnap || null;
      }
      if (deletedAt > 0 && (!chosenSnap || deletedAt >= Number(chosenSnap.updatedAt || 0))) {
        delete entry.snapshot;
        delete entry.groupId;
        delete entry.tags;
        delete entry.tagsUpdatedAt;
        entry.deletedAt = deletedAt;
      } else {
        delete entry.deletedAt;
        if (chosenSnap) entry.snapshot = chosenSnap;
        else delete entry.snapshot;
        const hasLTags = Object.prototype.hasOwnProperty.call(lObj, 'tags') && Array.isArray(lObj.tags);
        const hasRTags = Object.prototype.hasOwnProperty.call(rObj, 'tags') && Array.isArray(rObj.tags);
        if (hasLTags && hasRTags) {
          const rAt = Number(rObj.tagsUpdatedAt || 0);
          const lAt = Number(lObj.tagsUpdatedAt || 0);
          entry.tags = normalizePersonaTagList(rAt >= lAt ? rObj.tags : lObj.tags);
          entry.tagsUpdatedAt = Math.max(rAt, lAt);
        } else if (hasRTags) {
          entry.tags = normalizePersonaTagList(rObj.tags);
          if (rObj.tagsUpdatedAt) entry.tagsUpdatedAt = Number(rObj.tagsUpdatedAt);
        } else if (hasLTags) {
          entry.tags = normalizePersonaTagList(lObj.tags);
          if (lObj.tagsUpdatedAt) entry.tagsUpdatedAt = Number(lObj.tagsUpdatedAt);
        }
      }
      if (Object.keys(entry).length) mergedPersonaMeta[id] = entry;
    }
    result.personaMeta = mergedPersonaMeta;
    const groups = new Map();
    for (const group of [...(local.personaGroups || []), ...(remote.personaGroups || [])]) {
      if (!group?.id) continue;
      const previous = groups.get(String(group.id));
      if (!previous || Number(group.createdAt || 0) >= Number(previous.createdAt || 0)) groups.set(String(group.id), group);
    }
    result.personaGroups = [...groups.values()];
    result.personaTags = normalizePersonaTagCatalog([...(local.personaTags || []), ...(remote.personaTags || [])]);
    result.gallery = storage?.mergeGallery ? storage.mergeGallery(remote.gallery || [], local.gallery || []) : [...(remote.gallery || []), ...(local.gallery || [])];
    const remoteManifest = remote.gallerySync && typeof remote.gallerySync === 'object' ? remote.gallerySync : null;
    const localManifest = local.gallerySync && typeof local.gallerySync === 'object' ? local.gallerySync : null;
    result.galleryRemoved = {};
    for (const source of [local.galleryRemoved, remote.galleryRemoved, localManifest?.removed, remoteManifest?.removed]) {
      for (const [id, at] of Object.entries(source || {})) {
        result.galleryRemoved[id] = Math.max(Number(result.galleryRemoved[id] || 0), Number(at || 0));
      }
    }
    // A host-settings save merges the candidate with the older namespace.
    // Apply tombstones during that merge so a deleted image cannot be
    // immediately reintroduced into the current view. A later re-import with
    // a newer timestamp is still allowed to revive the deterministic asset.
    const isGalleryRemoved = item => Number(result.galleryRemoved[String(item?.id || '')] || 0) >= Number(item?.updatedAt || 0);
    result.gallery = result.gallery.filter(item => !isGalleryRemoved(item));
    const threads = {};
    const preferTurn = (existing, candidate) => {
      if (!existing) return candidate;
      if (!candidate) return existing;
      const eRep = Number(existing?.repairedAt || 0);
      const cRep = Number(candidate?.repairedAt || 0);
      if (cRep !== eRep) return cRep > eRep ? candidate : existing;
      const eBroken = String(existing?.assistant || '').trim().startsWith('{') && (!Array.isArray(existing?.proposals) || !existing.proposals.length);
      const cBroken = String(candidate?.assistant || '').trim().startsWith('{') && (!Array.isArray(candidate?.proposals) || !candidate.proposals.length);
      if (eBroken !== cBroken) return eBroken ? candidate : existing;
      return existing;
    };
    const assistantTurnKey = turn => String(turn?.turnId || `${turn?.at || 0}|${turn?.user || ''}|${turn?.assistant || turn?.memory || ''}`);
    const threadKeys = new Set([...Object.keys(remote.assistantThreads || {}), ...Object.keys(local.assistantThreads || {})]);
    for (const key of threadKeys) {
      const remoteThread = remote.assistantThreads?.[key];
      const localThread = local.assistantThreads?.[key];
      const turnsRemoved = {};
      for (const src of [localThread?.turnsRemoved, remoteThread?.turnsRemoved]) {
        if (!src || typeof src !== 'object') continue;
        for (const [tid, at] of Object.entries(src)) {
          const ts = Number(at || 0);
          if (tid && ts > 0) turnsRemoved[tid] = Math.max(Number(turnsRemoved[tid] || 0), ts);
        }
      }
      const removedEntries = Object.entries(turnsRemoved);
      const mergedTurnsRemoved = removedEntries.length > 120
        ? Object.fromEntries(removedEntries.sort((a, b) => b[1] - a[1]).slice(0, 120))
        : turnsRemoved;
      const incomingTurns = [
        ...(Array.isArray(remoteThread?.turns) ? remoteThread.turns : []),
        ...(Array.isArray(localThread?.turns) ? localThread.turns : []),
      ].filter(turn => {
        if (!survivesAssistantClear(turn)) return false;
        const id = assistantTurnKey(turn);
        const removedAt = Number(mergedTurnsRemoved[id] || 0);
        if (removedAt > 0 && removedAt >= Number(turn?.at || 0)) return false;
        return true;
      });
      const byId = new Map();
      for (const turn of incomingTurns) {
        const id = assistantTurnKey(turn);
        byId.set(id, preferTurn(byId.get(id), turn));
      }
      const base = { ...(localThread || {}), ...(remoteThread || {}) };
      const nextThread = {
        ...base,
        target: remoteThread?.target || localThread?.target,
        turns: [...byId.values()].sort((a, b) => Number(a?.at || 0) - Number(b?.at || 0)),
        updatedAt: Math.max(Number(localThread?.updatedAt || 0), Number(remoteThread?.updatedAt || 0)),
      };
      if (Object.keys(mergedTurnsRemoved).length) nextThread.turnsRemoved = mergedTurnsRemoved;
      else delete nextThread.turnsRemoved;
      threads[key] = nextThread;
    }
    result.assistantThreads = threads;
    const tplRemoved = { ...(local.assistantTemplatesRemoved || {}), ...(remote.assistantTemplatesRemoved || {}) };
    for (const src of [local.assistantTemplatesRemoved, remote.assistantTemplatesRemoved]) {
      for (const [tid, at] of Object.entries(src || {})) tplRemoved[tid] = Math.max(Number(tplRemoved[tid] || 0), Number(at || 0));
    }
    const mergedTpls = new Map();
    for (const tpl of [...normalizeCustomTemplates(local.assistantTemplates), ...normalizeCustomTemplates(remote.assistantTemplates)]) {
      const prev = mergedTpls.get(tpl.id);
      if (!prev || Number(tpl.updatedAt || 0) >= Number(prev.updatedAt || 0)) mergedTpls.set(tpl.id, tpl);
    }
    result.assistantTemplates = [...mergedTpls.values()].filter(tpl => Number(tplRemoved[tpl.id] || 0) < Number(tpl.updatedAt || 0)).slice(0, 30);
    result.assistantTemplatesRemoved = tplRemoved;
    const remoteTplAt = Number(remote.assistantTemplateUpdatedAt || 0);
    const localTplAt = Number(local.assistantTemplateUpdatedAt || 0);
    if (remoteTplAt > 0 || localTplAt > 0) {
      const pickRemote = remoteTplAt >= localTplAt;
      result.assistantTemplateId = pickRemote
        ? (String(remote.assistantTemplateId || local.assistantTemplateId || 'auto').trim() || 'auto')
        : (String(local.assistantTemplateId || remote.assistantTemplateId || 'auto').trim() || 'auto');
      result.assistantTemplateUpdatedAt = Math.max(remoteTplAt, localTplAt);
    } else {
      result.assistantTemplateId = String(remote.assistantTemplateId || local.assistantTemplateId || 'auto').trim() || 'auto';
    }
    const remotePresetAt = Number(remote.assistantUseActivePresetUpdatedAt || 0);
    const localPresetAt = Number(local.assistantUseActivePresetUpdatedAt || 0);
    if (remotePresetAt > 0 || localPresetAt > 0) {
      result.assistantUseActivePreset = remotePresetAt >= localPresetAt
        ? Boolean(remote.assistantUseActivePreset)
        : Boolean(local.assistantUseActivePreset);
      result.assistantUseActivePresetUpdatedAt = Math.max(remotePresetAt, localPresetAt);
    } else {
      result.assistantUseActivePreset = Boolean(remote.assistantUseActivePreset ?? local.assistantUseActivePreset ?? false);
    }
    const localVibeAt = Number(local.assistantVibeChipsUpdatedAt || 0);
    const remoteVibeAt = Number(remote.assistantVibeChipsUpdatedAt || 0);
    if (localVibeAt > 0 || remoteVibeAt > 0) {
      const pickRemoteVibe = remoteVibeAt >= localVibeAt;
      result.assistantVibeChips = pickRemoteVibe
        ? (Array.isArray(remote.assistantVibeChips) ? normalizeVibeChips(remote.assistantVibeChips) : null)
        : (Array.isArray(local.assistantVibeChips) ? normalizeVibeChips(local.assistantVibeChips) : null);
      result.assistantVibeChipsUpdatedAt = Math.max(localVibeAt, remoteVibeAt);
    } else if (Array.isArray(remote.assistantVibeChips)) {
      result.assistantVibeChips = normalizeVibeChips(remote.assistantVibeChips);
    } else if (Array.isArray(local.assistantVibeChips)) {
      result.assistantVibeChips = normalizeVibeChips(local.assistantVibeChips);
    }
    const drafts = new Map();
    for (const draft of [...(remote.drafts || []), ...(local.drafts || [])]) if (draft?.id && !drafts.has(String(draft.id))) drafts.set(String(draft.id), draft);
    result.drafts = [...drafts.values()].slice(0, 20);
    if (remoteManifest || localManifest) {
      const assets = new Map();
      for (const item of [...(localManifest?.assets || []), ...(remoteManifest?.assets || [])]) {
        if (!item?.id) continue;
        const previous = assets.get(String(item.id));
        if (!previous || Number(item.updatedAt || 0) >= Number(previous.updatedAt || 0)) assets.set(String(item.id), item);
      }
      const removed = { ...result.galleryRemoved };
      for (const source of [localManifest?.removed, remoteManifest?.removed]) {
        for (const [id, at] of Object.entries(source || {})) removed[id] = Math.max(Number(removed[id] || 0), Number(at || 0));
      }
      result.gallerySync = {
        ...(localManifest || {}), ...(remoteManifest || {}),
        version: Math.max(Number(localManifest?.version || 0), Number(remoteManifest?.version || 0), 2),
        assets: [...assets.values()].filter(item => Number(removed[String(item?.id || '')] || 0) < Number(item?.updatedAt || 0)), removed,
      };
    } else result.gallerySync = null;
    return result;
  }
  function mergeGalleryManifest(manifest) {
    const assets = Array.isArray(manifest?.assets) ? manifest.assets.map(item => ({
      ...item,
      remoteUrl: /^(?:blob|data):/i.test(String(item?.remoteUrl || item?.url || '').trim()) ? '' : String(item?.remoteUrl || item?.url || '').trim(),
      url: String(item?.url || item?.remoteUrl || '').trim(),
      previewUrl: String(item?.previewUrl || item?.thumbnailUrl || '').trim(),
      blob: undefined,
    })).filter(item => item.id) : [];
    if (assets.length) state.gallery = storage.mergeGallery(state.gallery, assets);
  }
  function seedInitialState() {
    const saved = getExtensionSettings(adapter?.context?.(), NS);
    state = adapter.normalizeState({ ...defaultState(), ...saved });
    const pending = readPendingState();
    if (pending) {
      state = adapter.normalizeState({ ...defaultState(), ...state, ...mergeSharedState(pending, sharedState(state)) });
      pendingSyncNotice = true;
    }
    if (Array.isArray(state.aiTurns) && state.aiTurns.length && !Object.keys(state.assistantThreads || {}).length) {
      const target = activeTarget();
      const key = assistantThreadKey(target);
      state.assistantThreads[key] = { id: key, target: { cardKey: target.cardKey || 'no-card', legacyCardKey: target.legacyCardKey || target.cardFingerprint || '', chatId: target.chatId || 'no-chat' }, createdAt: Date.now(), updatedAt: Date.now(), turns: state.aiTurns.slice() };
      delete state.aiTurns;
    }
    mergeAssistantThreadsToGlobal();
    const localSettings = readLocalSettings();
    if (typeof localSettings.enabled === 'boolean') state.enabled = localSettings.enabled;
    state.galleryRemoved = state.galleryRemoved && typeof state.galleryRemoved === 'object' ? state.galleryRemoved : {};
    gallerySync = state.gallerySync || saved?.gallerySync || null;
    mergeGalleryManifest(gallerySync);
    applyTurnRepairs(state, saved?.turnRepairs);
    return state;
  }
  async function loadState() {
    const currentLiveUi = () => (state?.ui && typeof state.ui === 'object' ? { ...state.ui } : null);
    const currentLiveEnabled = () => {
      const local = readLocalSettings();
      if (typeof local.enabled === 'boolean') return local.enabled;
      return typeof state?.enabled === 'boolean' ? state.enabled : true;
    };
    const saved = await adapter.loadExtensionState(defaultState());
    const liveUiBeforeMerge = currentLiveUi();
    state = adapter.normalizeState({
      ...defaultState(),
      ...saved,
      ...(liveUiBeforeMerge ? { ui: liveUiBeforeMerge } : {}),
      enabled: currentLiveEnabled(),
    });
    const pending = readPendingState();
    if (pending) {
      state = adapter.normalizeState({
        ...defaultState(),
        ...state,
        ...mergeSharedState(pending, sharedState(state)),
        ...(currentLiveUi() ? { ui: currentLiveUi() } : {}),
        enabled: currentLiveEnabled(),
      });
      // Keep the recoverable local copy and surface its presence in the
      // extension settings. Startup toasts make a historical interrupted save
      // look like a fresh failure on every device and every reload.
      pendingSyncNotice = true;
    }
    // Older builds exposed a single aiTurns array. Move it into the exact
    // current target thread once so the strict UI filter does not discard
    // recoverable history or show it under another card/chat.
    if (Array.isArray(state.aiTurns) && state.aiTurns.length && !Object.keys(state.assistantThreads || {}).length) {
      const target = activeTarget();
      const key = assistantThreadKey(target);
      state.assistantThreads[key] = { id: key, target: { cardKey: target.cardKey || 'no-card', legacyCardKey: target.legacyCardKey || target.cardFingerprint || '', chatId: target.chatId || 'no-chat' }, createdAt: Date.now(), updatedAt: Date.now(), turns: state.aiTurns.slice() };
      delete state.aiTurns;
    }
    mergeAssistantThreadsToGlobal();
    state.enabled = currentLiveEnabled();
    syncMode = 'checking';
    syncStatus = 'unavailable';
    syncRevision = null;
    syncRemoteState = null;
    let shouldFlushPending = false;
    if (syncClient) {
      try {
        const remote = await syncClient.getState();
        syncMode = 'server';
        syncRevision = remote.revision || '0';
        syncRemoteState = remote.state || {};
        if (syncRevision !== '0' || hasSharedData(syncRemoteState, { includeSnapshots: true })) {
          // Auto-merge any queued local edits with the latest server document
          // via timestamp/tombstone-aware mergeSharedState() instead of halting
          // in a manual conflict state.
          const mergedDoc = pending
            ? mergeSharedState(sharedState(state), syncRemoteState)
            : mergeSharedState(syncRemoteState, sharedState(state));
          state = adapter.normalizeState({
            ...defaultState(),
            ...state,
            ...mergedDoc,
            ...(currentLiveUi() ? { ui: currentLiveUi() } : {}),
            enabled: currentLiveEnabled(),
          });
          syncStatus = 'ready';
          if (pending) {
            pendingSyncNotice = false;
            shouldFlushPending = true;
          }
        } else if (hasSharedData(state)) {
          await makeTavernSnapshot().catch(() => {});
          syncStatus = 'ready';
          pendingSyncNotice = false;
          shouldFlushPending = true;
        } else {
          syncStatus = 'ready';
          if (pending) clearPendingState();
        }
      } catch (error) {
        if (error?.code === 'SYNC_UNAVAILABLE') {
          // A normal install does not contain a Node server plugin. Fall back
          // to the extension's own namespace in SillyTavern settings so the
          // GitHub extension remains one-click installable.
          syncMode = 'host';
          syncRevision = 'host';
          syncRemoteState = sharedState(saved);
          syncStatus = 'host-ready';
          if (pending) { pendingSyncNotice = false; shouldFlushPending = true; }
        } else {
          syncMode = 'host';
          syncRevision = 'host';
          syncRemoteState = sharedState(saved);
          syncStatus = 'host-ready';
          if (pending) { pendingSyncNotice = false; shouldFlushPending = true; }
          // The server plugin is optional. A malformed or unavailable probe
          // should not look like a user-facing failure when the host-settings
          // provider is working; real write failures are reported separately.
          try { console.debug('[砚台·人设馆] optional safe-sync probe failed; using Tavern settings sync.', error); } catch (_) { /* ignore diagnostics */ }
        }
      }
    } else {
      syncMode = 'host';
      syncRevision = 'host';
      syncRemoteState = sharedState(saved);
      syncStatus = 'host-ready';
      if (pending) { pendingSyncNotice = false; shouldFlushPending = true; }
    }
    state.galleryRemoved = state.galleryRemoved && typeof state.galleryRemoved === 'object' ? state.galleryRemoved : {};
    gallerySync = state.gallerySync || saved?.gallerySync || null;
    gallerySyncDirty = !gallerySync;
    if (gallerySync) await storage.importSync(gallerySync).catch(() => {});
    // Hosted manifests contain the cross-device URL even when this browser
    // has no IndexedDB Blob. Merge them before hydration so a stale local
    // blob URL cannot hide the server-backed preview.
    mergeGalleryManifest(gallerySync);
    // Blob URLs are session-scoped. Rehydrate gallery entries from IndexedDB
    // after remote merge so imported images remain visible in both server and
    // host-settings sync modes.
    const persisted = await storage.listAssets().catch(() => []);
    state.gallery = storage.mergeGallery(state.gallery, persisted.map(item => ({ ...item, blob: undefined })));
    state.gallery = state.gallery.filter(item => Number(state.galleryRemoved[item.id] || 0) <= Number(item.updatedAt || 0));
    state.gallery = await storage.hydrateGallery(state.gallery);
    // A previous release could sync a gallery row before its bytes reached
    // the shared image store. Keep that row out of the visible gallery on a
    // device that has neither a local Blob nor a server URL; a blank card
    // must not look like a successful cross-device sync.
    state.gallery = state.gallery.filter(item => {
      const image = /^image\//i.test(String(item?.mime || ''));
      return !image || Boolean(String(item?.url || item?.remoteUrl || item?.previewUrl || '').trim());
    });
    let seededStarterGallery = false;
    if (!state.starterGallerySeeded) {
      const hasExisting = state.gallery.length > 0 || Object.keys(state.galleryRemoved || {}).length > 0;
      state.starterGallerySeeded = true;
      if (!hasExisting) {
        const starters = buildStarterGalleryItems().filter(
          item => Number(state.galleryRemoved[item.id] || 0) < Number(item.updatedAt || 0),
        );
        if (starters.length) {
          state.gallery = storage.mergeGallery(state.gallery, starters);
        }
        seededStarterGallery = true;
      }
    }
    // Existing installs may contain local-only images from the old sync path
    // data-URL sync. Mark them for one-time server migration after the app is
    // ready; the local Blob remains usable even if upload is unavailable.
    if (gallerySync?.provider !== 'tavern-user-images' || state.gallery.some(item => /^image\//i.test(String(item?.mime || '')) && !item.remoteUrl)) gallerySyncDirty = true;
    mergeAssistantThreadsToGlobal();
    const repairedTurns = applyTurnRepairs(state, saved?.turnRepairs);
    if (repairedTurns && pending) {
      queuePendingState(sharedState(state));
    }
    let bootRemovedGhosts = false;
    if (state.enabled !== false) {
      const reconciledOnBoot = await adapter?.reconcileMissingAvatarPersonas?.();
      if (reconciledOnBoot?.removedPlaceholders?.length) {
        state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
        const stamp = Date.now();
        for (const ghostId of reconciledOnBoot.removedPlaceholders) {
          state.personaMeta[String(ghostId)] = { deletedAt: stamp };
        }
        bootRemovedGhosts = true;
      }
      await healPlaceholderPersonas({ force: true });
      await adapter?.syncActivePersonaUserName?.();
    }
    const seededSnapshots = state.enabled !== false
      ? capturePersonaSnapshots(adapter.readNativePersonas?.() || [], { initialSeed: true })
      : false;
    stateHydratedPromise = null;
    if ((seededSnapshots || seededStarterGallery || bootRemovedGhosts || repairedTurns || shouldFlushPending) && (syncStatus === 'ready' || syncStatus === 'host-ready')) {
      void save({ syncGallery: shouldFlushPending });
    }
    return state;
  }
  function applyTurnRepairs(targetState, repairs) {
    if (!targetState || !Array.isArray(repairs) || !repairs.length) return false;
    const threads = targetState.assistantThreads;
    if (!threads || typeof threads !== 'object') return false;
    let changed = false;
    for (const thread of Object.values(threads)) {
      if (!Array.isArray(thread?.turns)) continue;
      thread.turns = thread.turns.map(turn => {
        const userText = String(turn?.user || '');
        const asstText = String(turn?.assistant || '').trim();
        for (const rule of repairs) {
          const needles = Array.isArray(rule?.matchUserIncludes) ? rule.matchUserIncludes : [];
          if (!needles.length || !needles.every(word => userText.includes(String(word)))) continue;
          if (rule.onlyBroken !== false && !asstText.startsWith('{') && Array.isArray(turn?.proposals) && turn.proposals.length > 0) continue;
          changed = true;
          return {
            ...turn,
            assistant: String(rule.assistant || ''),
            memory: String(rule.memory || rule.assistant || ''),
            proposals: Array.isArray(rule.proposals) ? rule.proposals : [],
            mode: String(rule.mode || 'revision'),
            repairedAt: Date.now(),
          };
        }
        return turn;
      });
    }
    return changed;
  }
  function activeTarget() {
    const ctx = adapter.context();
    return { chatId: adapter.chatKey(ctx), cardKey: adapter.cardKey(ctx), legacyCardKey: adapter.cardFingerprint(ctx), character: adapter.currentCharacter(ctx), chatTitle: adapter.chatTitle(ctx) };
  }
  function globalAssistantTarget() { return { scope: 'global', cardKey: '*', legacyCardKey: '*', chatId: '*' }; }
  function assistantTurnId(turn) {
    return String(turn?.turnId || `${turn?.at || 0}|${turn?.user || ''}|${turn?.assistant || turn?.memory || ''}`);
  }
  function mergeAssistantThreadsToGlobal() {
    state.assistantThreads = state.assistantThreads && typeof state.assistantThreads === 'object' ? state.assistantThreads : {};
    const existing = state.assistantThreads[GLOBAL_ASSISTANT_THREAD_KEY];
    const global = existing && typeof existing === 'object' ? { ...existing } : { id: GLOBAL_ASSISTANT_THREAD_KEY, ...globalAssistantTarget(), createdAt: Date.now(), updatedAt: Date.now(), turns: [] };
    const turnsRemoved = {};
    const collectRemoved = src => {
      if (!src || typeof src !== 'object') return;
      for (const [tid, at] of Object.entries(src)) {
        const ts = Number(at || 0);
        if (tid && ts > 0) turnsRemoved[tid] = Math.max(Number(turnsRemoved[tid] || 0), ts);
      }
    };
    collectRemoved(global.turnsRemoved);
    for (const [key, thread] of Object.entries(state.assistantThreads)) {
      if (key === GLOBAL_ASSISTANT_THREAD_KEY || key.startsWith(`${GLOBAL_ASSISTANT_THREAD_KEY}|new_`)) continue;
      collectRemoved(thread?.turnsRemoved);
    }
    const byId = new Map();
    const clearAt = Number(state.assistantGlobalClearedAt || 0);
    const survivesClear = turn => {
      if (clearAt > 0 && Number(turn?.at || 0) <= clearAt) return false;
      const id = assistantTurnId(turn);
      const removedAt = Number(turnsRemoved[id] || 0);
      if (removedAt > 0 && removedAt >= Number(turn?.at || 0)) return false;
      return true;
    };
    for (const turn of (Array.isArray(global.turns) ? global.turns : []).filter(survivesClear)) {
      const id = assistantTurnId(turn);
      if (!byId.has(id)) byId.set(id, turn);
    }
    // A clear is a portable tombstone. Without it, old card-scoped archives
    // would be reintroduced the next time the two devices merge settings.
    if (!clearAt) {
      for (const [key, thread] of Object.entries(state.assistantThreads)) {
        if (key === GLOBAL_ASSISTANT_THREAD_KEY || key.startsWith(`${GLOBAL_ASSISTANT_THREAD_KEY}|new_`)) continue;
        for (const turn of (Array.isArray(thread?.turns) ? thread.turns : []).filter(survivesClear)) {
          const id = assistantTurnId(turn);
          if (!byId.has(id)) byId.set(id, turn);
        }
      }
    }
    global.id = GLOBAL_ASSISTANT_THREAD_KEY;
    global.target = globalAssistantTarget();
    global.turns = [...byId.values()].sort((a, b) => Number(a?.at || 0) - Number(b?.at || 0));
    if (Object.keys(turnsRemoved).length) global.turnsRemoved = turnsRemoved;
    else delete global.turnsRemoved;
    global.createdAt = Math.min(Number(global.createdAt || Date.now()), ...global.turns.map(turn => Number(turn?.at || Date.now())));
    global.updatedAt = Math.max(Number(global.updatedAt || 0), ...global.turns.map(turn => Number(turn?.at || 0)), clearAt);
    state.assistantThreads[GLOBAL_ASSISTANT_THREAD_KEY] = global;
    return global;
  }
  function assistantThreadKey(target = activeTarget()) {
    return GLOBAL_ASSISTANT_THREAD_KEY;
  }
  function targetKey(target = activeTarget()) {
    return adapter?.targetKey
      ? adapter.targetKey({ cardKey: target.cardKey || 'no-card', chatId: target.chatId || 'no-chat' })
      : [target.cardKey || 'no-card', target.chatId || 'no-chat'].map(value => String(value).replace(/[|\s]+/g, '_')).join('|');
  }
  function provisionalAssistantTarget(target = {}) {
    const character = target?.character;
    const data = character?.data || character || {};
    const hasCharacter = Boolean(character && (character.avatar || character.id || data.name));
    const card = String(target?.cardKey || '').trim();
    const chat = String(target?.chatId || '').trim();
    return !hasCharacter || !card || card === 'no-card' || card === 'card_811c9c5' || !chat || chat === 'no-chat' || chat === 'current-chat';
  }
  function responseDestination(target, thread) {
    const liveThread = (thread?.id && state.assistantThreads?.[thread.id]) || thread;
    const current = activeTarget();
    if (targetKey(current) === targetKey(target)) return { target, thread: liveThread };
    // A card/chat can be provisionally empty while SillyTavern finishes
    // loading it. If that is the only change during the request, move the
    // response into the now-stable thread so the UI does not hide it behind
    // the temporary no-card/no-chat key. A real switch between two loaded
    // cards remains isolated and keeps the response on its original thread.
    if (provisionalAssistantTarget(target) && !provisionalAssistantTarget(current)) {
      return { target: current, thread: activeAssistantThread(current) };
    }
    const fromCards = [target.cardKey, target.legacyCardKey, target.cardFingerprint].map(value => String(value || '').trim()).filter(Boolean);
    const toCards = [current.cardKey, current.legacyCardKey, current.cardFingerprint].map(value => String(value || '').trim()).filter(Boolean);
    if (fromCards.some(card => toCards.includes(card)) && String(target.chatId || '') === String(current.chatId || '')) {
      return { target: current, thread: activeAssistantThread(current) };
    }
    return { target, thread: liveThread };
  }
  function makeTurnId() {
    try { if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID(); } catch (_) { /* use the fallback below */ }
    return `turn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
  function findCompatibleThread(target, key) {
    state.assistantThreads = state.assistantThreads && typeof state.assistantThreads === 'object' ? state.assistantThreads : {};
    const exact = state.assistantThreads[key];
    if (exact && Array.isArray(exact.turns)) return exact;
    const wanted = adapter?.targetKey ? adapter.targetKey(target) : targetKey(target);
    const legacyWanted = adapter?.targetKey ? adapter.targetKey({ cardKey: target.legacyCardKey || target.cardKey, chatId: target.chatId }) : wanted;
    const candidates = Object.entries(state.assistantThreads).filter(([candidateKey, item]) => {
      if (!item || !Array.isArray(item.turns)) return false;
      if (adapter?.threadMatchesTarget?.(item, target)) return true;
      // Legacy v1.0.1 keys were identity|card|chat|session. Their target
      // metadata was absent, so match only the final portable segments.
      const parts = String(candidateKey).split('|');
      if (parts.length < 3) return false;
      return parts.slice(-3, -1).join('|') === wanted
        || parts.slice(-3, -1).join('|') === legacyWanted
        || parts.slice(-2).join('|') === wanted;
    }).sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0));
    const source = candidates[0]?.[1];
    if (!source) return null;
    const migrated = { ...source, id: key, target: { cardKey: target.cardKey || 'no-card', legacyCardKey: target.legacyCardKey || target.cardFingerprint || '', chatId: target.chatId || 'no-chat' }, turns: Array.isArray(source.turns) ? source.turns.slice() : [] };
    state.assistantThreads[key] = migrated;
    return migrated;
  }
  function ensureAssistantThread(key = assistantThreadKey(), target = activeTarget()) {
    state.assistantThreads = state.assistantThreads && typeof state.assistantThreads === 'object' ? state.assistantThreads : {};
    const current = findCompatibleThread(target, key);
    if (current) {
      // Keep both representations while a card is loading. Tavern can first
      // expose a content fingerprint and then switch to the avatar file id.
      current.target = String(key) === GLOBAL_ASSISTANT_THREAD_KEY || String(key).startsWith(`${GLOBAL_ASSISTANT_THREAD_KEY}|new_`)
        ? globalAssistantTarget()
        : { ...(current.target && typeof current.target === 'object' ? current.target : {}), cardKey: target.cardKey || 'no-card', legacyCardKey: target.legacyCardKey || target.cardFingerprint || current.target?.legacyCardKey || '', chatId: target.chatId || 'no-chat' };
      current.id = key;
      return current;
    }
    const thread = { id: key, target: String(key) === GLOBAL_ASSISTANT_THREAD_KEY || String(key).startsWith(`${GLOBAL_ASSISTANT_THREAD_KEY}|new_`) ? globalAssistantTarget() : { cardKey: target.cardKey || 'no-card', legacyCardKey: target.legacyCardKey || target.cardFingerprint || '', chatId: target.chatId || 'no-chat' }, createdAt: Date.now(), updatedAt: Date.now(), turns: [] };
    state.assistantThreads[key] = thread;
    return thread;
  }
  function activeAssistantThread(target = activeTarget()) {
    const baseKey = assistantThreadKey(target);
    const activeKey = String(localAssistantThreadKey || '');
    // A manually opened session is local to this browser. Never trust the
    // shared assistantActiveThreadKey from settings as a page selector.
    const key = activeKey.startsWith(baseKey + '|new_') ? activeKey : baseKey;
    localAssistantThreadKey = key;
    writeLocalAssistantThreadKey(localAssistantThreadKey);
    return ensureAssistantThread(key, target);
  }
  function generationIsCurrent(target, token, thread) {
    if (token !== assistantGenerationToken) return false;
    // SillyTavern can emit CHARACTER_CHANGED/CHAT_CHANGED while a request is
    // still in flight (for example while a character chat finishes loading),
    // and resume syncs (focus/pointerdown/visibilitychange) can replace thread
    // objects in state.assistantThreads with fresh shallow clones via
    // mergeSharedState(). Match by thread id so background syncs never
    // invalidate an in-flight generation; a deliberate “new thread” or
    // “clear” action increments assistantGenerationToken and cancels it.
    if (!thread?.id) return false;
    const current = state.assistantThreads?.[thread.id];
    return Boolean(current && String(current.id || thread.id) === String(thread.id));
  }
  function buildAssistantTurnRecord(user, result, meta = {}) {
    if (!String(user || '').trim() || !result || result.error) return null;
    const answer = String(result.reply || result.summary || result.draft?.summary || '').trim();
    const candidates = Array.isArray(result.candidates) ? result.candidates : (Array.isArray(result.draft?.candidates) ? result.draft.candidates : []);
    const proposalData = candidates.map((item, index) => {
      const title = String(item?.title || `方向 ${index + 1}`).trim();
      const persona = String(item?.persona || '').trim();
      const name = String(item?.name || ai?.inferCandidateName?.({ title, persona }, index) || '').trim();
      const concept = String(item?.concept || '').trim();
      const fit = String(item?.fit || '').trim();
      const tradeoffs = String(item?.tradeoffs || '').trim();
      const hooks = Array.isArray(item?.interactionHooks) ? item.interactionHooks.filter(Boolean).map(value => String(value).trim()).join('\n') : '';
      return { name, title, concept, fit, tradeoffs, persona, interactionHooks: hooks ? hooks.split('\n').filter(Boolean) : [] };
    }).filter(item => item.title || item.persona || item.concept);
    const memory = [answer, ...proposalData.map(item => [item.title, item.concept].filter(Boolean).join('：')).filter(Boolean)].filter(Boolean).join('\n');
    if (!answer.trim() && !proposalData.length) return null;
    const refineSourceId = String(meta?.refineSourceId || '').trim();
    return {
      turnId: makeTurnId(),
      user: String(user).slice(0, 6000),
      assistant: answer,
      memory,
      proposals: proposalData,
      mode: String(result.mode || 'propose'),
      ...(refineSourceId ? { refineSourceId } : {}),
      at: Date.now(),
    };
  }
  function appendAssistantTurn(thread, user, result, meta = {}) {
    if (!thread) return;
    const record = buildAssistantTurnRecord(user, result, meta);
    if (!record) return;
    thread.turns = [...(Array.isArray(thread.turns) ? thread.turns : []), record];
    thread.updatedAt = record.at;
  }
  function replaceAssistantTurn(thread, targetIndex, user, result, meta = {}) {
    if (!thread) return false;
    const turns = Array.isArray(thread.turns) ? thread.turns : [];
    const record = buildAssistantTurnRecord(user, result, meta);
    if (!record) return false;
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= turns.length) {
      thread.turns = [...turns, record];
      thread.updatedAt = record.at;
      return true;
    }
    const oldTurn = turns[targetIndex];
    const oldId = assistantTurnId(oldTurn);
    const removedAt = Math.max(Date.now(), Number(oldTurn?.at || 0) + 1);
    thread.turnsRemoved = { ...(thread.turnsRemoved && typeof thread.turnsRemoved === 'object' ? thread.turnsRemoved : {}), [oldId]: removedAt };
    const nextTurns = [...turns];
    nextTurns[targetIndex] = record;
    thread.turns = nextTurns;
    thread.updatedAt = Math.max(removedAt, record.at);
    if (thread.id !== GLOBAL_ASSISTANT_THREAD_KEY && state.assistantThreads?.[GLOBAL_ASSISTANT_THREAD_KEY]) {
      const gThread = state.assistantThreads[GLOBAL_ASSISTANT_THREAD_KEY];
      if (Array.isArray(gThread.turns) && gThread.turns.some(item => assistantTurnId(item) === oldId)) {
        gThread.turns = gThread.turns.filter(item => assistantTurnId(item) !== oldId);
        gThread.turnsRemoved = { ...(gThread.turnsRemoved && typeof gThread.turnsRemoved === 'object' ? gThread.turnsRemoved : {}), [oldId]: removedAt };
        gThread.updatedAt = removedAt;
      }
    }
    return true;
  }
  function assistantContext(input = {}, snapshot = {}) {
    const includeCard = input.includeCard !== false;
    const includeWorld = input.includeWorld === true;
    const includeChat = input.includeChat === true;
    const refineCurrentPersona = input.refineCurrentPersona === true;
    return {
      ...snapshot,
      includeCard,
      includeWorld,
      includeChat,
      refineCurrentPersona,
      character: includeCard ? snapshot.character : '',
      currentPersona: (includeCard || refineCurrentPersona || includeWorld) ? snapshot.currentPersona : '',
      worldbook: includeWorld ? snapshot.worldbook : '',
      chat: includeChat ? snapshot.chat : '',
    };
  }
  function nativeGallery() {
    const ctx = adapter.context();
    const chars = Array.isArray(ctx.characters) ? ctx.characters : [];
    return chars.map((character, index) => {
      const data = character?.data || character || {};
      const avatar = character?.avatar || data?.avatar || '';
      if (!avatar && !data?.name) return null;
      let url = '';
      if (avatar && /^(?:https?:|data:|blob:)/i.test(String(avatar))) url = String(avatar);
      else if (avatar) url = '/characters/' + encodeURIComponent(avatar);
      // Keep the thumbnail endpoint only as a fallback for unusual character
      // providers that do not expose a stable original file path.
      if (!url && avatar) {
        try { url = typeof ctx.getThumbnailUrl === 'function' ? ctx.getThumbnailUrl('avatar', avatar) : ''; } catch (_) { /* fallback below */ }
      }
      if (!url && avatar) url = '/thumbnail?type=avatar&file=' + encodeURIComponent(avatar);
      return { id: 'native-card-' + (avatar || index), avatarId: avatar, name: data.name || character?.name || '角色卡', kind: 'card', url, source: 'native', characterIndex: index };
    }).filter(Boolean);
  }
  function resolved() { return adapter.resolvePersona({ state, target: activeTarget() }); }
  function personaNeedsHeal(persona) {
    const id = String(persona?.id || '').trim();
    if (!id) return false;
    if (isPlaceholderSnapshot(persona) || isPlaceholderName(persona?.name)) return true;
    // Do not revert an intentionally empty description created by a recent local
    // edit or an active external version switch (e.g. one-click-snapshot).
    if (adapter?.isPersonaModifiedLocally?.(id) || adapter?.readExternalPersonaVersion?.(id)) return false;
    const snap = state?.personaMeta?.[id]?.snapshot;
    if (snap && !isPlaceholderBody(snap) && isPlaceholderBody(persona)) return true;
    return false;
  }
  function capturePersonaSnapshots(personas = adapter?.readNativePersonas?.() || [], { initialSeed = false } = {}) {
    if (!state || typeof state !== 'object') return false;
    state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
    let changed = false;
    for (const persona of personas) {
      const id = String(persona?.id || '').trim();
      if (!id || isPlaceholderSnapshot(persona)) continue;
      const currentMeta = state.personaMeta[id] && typeof state.personaMeta[id] === 'object' ? state.personaMeta[id] : {};
      if (Number(currentMeta.deletedAt || 0) > 0 && (initialSeed || adapter?.isPersonaDeletedLocally?.(id) || persona?.avatarMissing)) continue;
      const existingSnap = !isPlaceholderSnapshot(currentMeta.snapshot) ? currentMeta.snapshot : null;
      const candidate = {
        ...persona,
        name: !isPlaceholderName(persona.name) ? persona.name : (existingSnap?.name || ''),
        description: !isPlaceholderBody(persona) ? persona.description : (existingSnap?.description ?? persona.description ?? ''),
      };
      if (existingSnap && snapshotContentMatches(existingSnap, candidate)) continue;
      const stamp = existingSnap || !initialSeed ? Date.now() : 1;
      const nextSnap = normalizePersonaSnapshot(candidate, stamp, existingSnap?.name);
      if (!nextSnap) continue;
      const { deletedAt: _deletedAt, ...restMeta } = currentMeta;
      state.personaMeta[id] = { ...restMeta, snapshot: nextSnap };
      changed = true;
    }
    return changed;
  }
  async function healPlaceholderPersonas({ force = false } = {}) {
    if (healingPersonasPromise) return healingPersonasPromise;
    healingPersonasPromise = (async () => {
      try {
        const personas = adapter?.readNativePersonas?.() || [];
        const placeholders = personas.filter(p => p?.id && personaNeedsHeal(p));
        if (!placeholders.length) return false;
        const now = Date.now();
        const needsServerProbe = placeholders.some(p => {
          const id = String(p.id || '').trim();
          const snap = state?.personaMeta?.[id]?.snapshot;
          const hasLocalSnap = Boolean(snap && !isPlaceholderName(snap.name) && (!isPlaceholderBody(p) || !isPlaceholderBody(snap)));
          const recentlyChecked = now - Number(checkedPlaceholderAt.get(id) || 0) < 10000;
          return !hasLocalSnap && (force || !recentlyChecked);
        });
        if (needsServerProbe) {
          for (const p of placeholders) checkedPlaceholderAt.set(String(p.id || '').trim(), now);
          if (syncClient && syncMode === 'server') {
            try {
              const remote = await syncClient.getState();
              if (remote?.state && typeof remote.state === 'object') {
                syncRevision = remote.revision || syncRevision;
                syncRemoteState = remote.state;
                state = adapter.normalizeState({
                  ...defaultState(),
                  ...state,
                  ...mergeSharedState(syncRemoteState, sharedState(state)),
                });
              }
            } catch (_) { /* continue with local and host settings */ }
          }
          const serverSync = await adapter?.syncNativePersonasFromServer?.({ preferServer: true, deletedIds: knownDeletedPersonaIds() });
          if (serverSync?.raw) {
            const ext = serverSync.raw?.extension_settings?.[NS] || serverSync.raw?.extensionSettings?.[NS];
            if (ext?.personaMeta && typeof ext.personaMeta === 'object') {
              state = adapter.normalizeState({
                ...defaultState(),
                ...state,
                ...mergeSharedState({ personaMeta: ext.personaMeta }, sharedState(state)),
              });
            }
          }
        }
        let healedCount = 0;
        const currentPersonas = adapter?.readNativePersonas?.() || [];
        for (const persona of currentPersonas) {
          const id = String(persona?.id || '').trim();
          if (!id || !personaNeedsHeal(persona)) continue;
          const meta = state?.personaMeta?.[id];
          if (!meta || Number(meta.deletedAt || 0) > Number(meta?.snapshot?.updatedAt || 0)) continue;
          const snap = meta.snapshot;
          if (!snap || isPlaceholderSnapshot(snap)) continue;
          const healedName = !isPlaceholderName(persona.name)
            ? String(persona.name).trim()
            : (!isPlaceholderName(snap.name) ? String(snap.name).trim() : '');
          if (!healedName) continue;
          const healedDesc = String(persona.description || '').trim()
            ? String(persona.description)
            : String(snap.description ?? '');
          const healedTitle = String(persona.title || '').trim() || String(snap.title ?? '');
          const healedLorebook = String(persona.lorebook || '').trim() || String(snap.lorebook ?? '');
          const ok = await adapter?.updatePersona?.(id, {
            name: healedName,
            description: healedDesc,
            title: healedTitle,
            lorebook: healedLorebook,
            ...(snap.position !== undefined ? { position: snap.position } : {}),
            ...(snap.depth !== undefined ? { depth: snap.depth } : {}),
            ...(snap.role !== undefined ? { role: snap.role } : {}),
          });
          if (ok) healedCount += 1;
        }
        return healedCount > 0;
      } catch (_) {
        return false;
      } finally {
        healingPersonasPromise = null;
      }
    })();
    return healingPersonasPromise;
  }
  function knownDeletedPersonaIds() {
    const ids = [];
    for (const [id, meta] of Object.entries(state?.personaMeta || {})) {
      if (meta && Number(meta.deletedAt || 0) > Number(meta?.snapshot?.updatedAt || 0)) ids.push(id);
    }
    return ids;
  }
  function scheduleSnapshotSave(delayMs = 2200) {
    if (disposed || state?.enabled === false) return;
    if (snapshotSaveTimer) clearTimeout(snapshotSaveTimer);
    snapshotSaveTimer = setTimeout(() => {
      snapshotSaveTimer = null;
      if (disposed || state?.enabled === false) return;
      if (syncStatus === 'ready' || syncStatus === 'host-ready') {
        void save({ syncGallery: false });
      }
    }, delayMs);
  }
  async function syncNativePersonasOnResume({ force = false, preferServer = true } = {}) {
    if (disposed || !adapter || state?.enabled === false || editMode) return false;
    const now = Date.now();
    if (!force && now - lastResumeSyncAt < 4000) return false;
    lastResumeSyncAt = now;
    if (resumeSyncInFlight) return resumeSyncInFlight;
    resumeSyncInFlight = (async () => {
      try {
        let remoteStateChanged = false;
        if (syncClient && syncMode === 'server') {
          const remote = await syncClient.getState().catch(() => null);
          if (remote && remote.revision && remote.revision !== syncRevision) {
            const pendingLocal = readPendingState();
            const mergedDoc = pendingLocal
              ? mergeSharedState(sharedState(state), remote.state || {})
              : mergeSharedState(remote.state || {}, sharedState(state));
            const persistedAssets = await storage?.listAssets?.().catch(() => []) || [];
            state = adapter.normalizeState({
              ...defaultState(),
              ...state,
              ...mergedDoc,
              enabled: state.enabled,
              ui: state.ui,
              assistantActiveThreadKey: state.assistantActiveThreadKey,
            });
            gallerySync = state.gallerySync || gallerySync;
            if (gallerySync) await storage?.importSync?.(gallerySync).catch(() => {});
            mergeGalleryManifest(gallerySync);
            state.gallery = storage.mergeGallery(state.gallery || [], persistedAssets.map(item => ({ ...item, blob: undefined })));
            state.gallery = await storage.hydrateGallery(state.gallery);
            mergeAssistantThreadsToGlobal();
            syncRevision = remote.revision;
            syncRemoteState = remote.state || {};
            syncStatus = 'ready';
            remoteStateChanged = true;
            if (pendingLocal) void save({ syncGallery: false });
          }
        }
        const activeEl = globalThis.document?.activeElement;
        const typingInEditor = Boolean(
          activeEl?.matches?.('input, textarea, select, [contenteditable="true"]')
          && (activeEl.matches('#persona_description, #your_name') || activeEl.closest?.('#persona-management-block')),
        );
        const effectivePreferServer = Boolean(
          preferServer
          && !typingInEditor
          && !adapter.hasRecentLocalPersonaMutation?.(),
        );
        const synced = await adapter.syncNativePersonasFromServer?.({
          preferServer: effectivePreferServer,
          deletedIds: knownDeletedPersonaIds(),
        });
        if (synced?.raw) {
          const ext = synced.raw?.extension_settings?.[NS] || synced.raw?.extensionSettings?.[NS];
          if (ext?.personaMeta && typeof ext.personaMeta === 'object') {
            state = adapter.normalizeState({
              ...defaultState(),
              ...state,
              ...mergeSharedState({ personaMeta: ext.personaMeta }, sharedState(state)),
            });
          }
        }
        const prevMissingCount = (app?.state?.personas || []).filter(p => p?.avatarMissing).length;
        const reconciled = await adapter.reconcileMissingAvatarPersonas?.();
        let removedGhostCount = 0;
        if (reconciled?.removedPlaceholders?.length) {
          state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
          const stamp = Date.now();
          for (const ghostId of reconciled.removedPlaceholders) {
            state.personaMeta[String(ghostId)] = { deletedAt: stamp };
            removedGhostCount += 1;
          }
        }
        const nextMissingCount = Array.isArray(reconciled?.orphanIds) ? reconciled.orphanIds.length : prevMissingCount;
        const healed = await healPlaceholderPersonas({ force });
        const nameSynced = await adapter.syncActivePersonaUserName?.();
        const snapshotChanged = capturePersonaSnapshots(adapter.readNativePersonas?.() || []);
        if (snapshotChanged || removedGhostCount > 0) {
          scheduleSnapshotSave();
        }
        if (synced?.changed || healed || nameSynced || remoteStateChanged || removedGhostCount > 0 || prevMissingCount !== nextMissingCount) {
          await refresh();
          return true;
        }
        return false;
      } catch (_) {
        return false;
      } finally {
        resumeSyncInFlight = null;
      }
    })();
    return resumeSyncInFlight;
  }
  async function refresh(retryCount = 0) {
    if (!app || disposed || state?.enabled === false) return;
    const sequence = ++refreshSequence;
    const target = activeTarget();
    const targetIdentity = targetKey(target);
    const baseKey = assistantThreadKey(target);
    if (!String(localAssistantThreadKey || '').startsWith(baseKey + '|new_')) { localAssistantThreadKey = baseKey; writeLocalAssistantThreadKey(localAssistantThreadKey); }
    // Hydrate/migrate only the thread belonging to this exact target. This
    // lets existing v1.0.1 history appear without ever selecting a different
    // card/chat's newest thread.
    ensureAssistantThread(localAssistantThreadKey, target);
    // Keep the in-memory field aligned for the view layer, while
    // sharedState() strips it before any server write. It is a local
    // navigation pointer, never portable data.
    state.assistantActiveThreadKey = localAssistantThreadKey;
    let personas = adapter.readNativePersonas();
    if (personas.some(persona => persona?.id && personaNeedsHeal(persona))) {
      const healed = await healPlaceholderPersonas();
      if (healed) personas = adapter.readNativePersonas();
    }
    await adapter?.syncActivePersonaUserName?.();
    if (capturePersonaSnapshots(personas)) {
      scheduleSnapshotSave();
    }
    const contextSnapshot = await adapter.contextSnapshot({ includeWorld: false, includePersonaLorebook: false });
    if (sequence !== refreshSequence || !app || disposed || state?.enabled === false) return;
    if (targetKey(activeTarget()) !== targetIdentity && retryCount < 2) {
      return refresh(retryCount + 1);
    }
    const finalTarget = activeTarget();
    personas = adapter.readNativePersonas();
    const currentResolved = resolved();
    const nativeNow = adapter.readNativePersona();
    const externalTags = adapter.readExternalPersonaTags?.() || { byPersonaId: {}, catalog: [] };
    const activeDisplayId = String(currentResolved?.persona?.id || nativeNow?.id || '').trim();
    const externalVersion = activeDisplayId ? (adapter.readExternalPersonaVersion?.(activeDisplayId) || null) : null;
    lastKnownPersonaSignature = String(adapter.readLiveNativePersonaSignature?.() || '');
    app.update({ state, target: finalTarget, assistantActiveThreadKey: localAssistantThreadKey, current: currentResolved, bindings: adapter.readPersonaBindings(), native: nativeNow, personas, externalTags, externalVersion, nativeGallery: nativeGallery(), contextSnapshot });
  }
  async function reconcileExternalPersonaMutation({ forceUiRender = false } = {}) {
    if (!app || disposed || state?.enabled === false) return false;
    const nextSig = String(adapter?.readLiveNativePersonaSignature?.() || '');
    if (nextSig && nextSig !== lastKnownPersonaSignature) {
      const nativeNow = adapter?.readNativePersona?.();
      const activeId = String(nativeNow?.id || '').trim();
      if (activeId) {
        // Protect the externally switched persona version (e.g. one-click-snapshot)
        // from being overwritten by a stale /api/settings/get read before
        // SillyTavern's debounced settings save completes, and clear cached editor drafts.
        adapter?.markPersonaModifiedLocally?.(activeId);
        app?.clearEditorDraftForPersona?.(activeId);
      }
      await refresh();
      return true;
    }
    if (forceUiRender) {
      app.render?.();
    }
    return false;
  }
  function scheduleExternalPersonaReconcile({ forceUiRender = false, followUpDelays = [160, 480] } = {}) {
    if (disposed || state?.enabled === false) return;
    if (externalMutationTimer) clearTimeout(externalMutationTimer);
    externalMutationTimer = setTimeout(() => {
      externalMutationTimer = null;
      void reconcileExternalPersonaMutation({ forceUiRender });
    }, 45);
    for (const delay of followUpDelays) {
      const t = setTimeout(() => {
        externalWatchTimers = externalWatchTimers.filter(item => item !== t);
        if (!disposed && state?.enabled !== false) {
          void reconcileExternalPersonaMutation({ forceUiRender: false });
        }
      }, delay);
      externalWatchTimers.push(t);
    }
  }
  async function persistHostSharedState(candidate, { preservePending = false } = {}) {
    const context = adapter?.context?.();
    if (!context || typeof context !== 'object') throw new Error('酒馆上下文不可用，无法保存人设馆设置。');
    const settings = context.extensionSettings && typeof context.extensionSettings === 'object'
      ? context.extensionSettings
      : (context.extensionSettings = {});
    let currentNamespace = settings[NS] && typeof settings[NS] === 'object' ? settings[NS] : {};
    // Another browser may have changed the namespace since this page loaded.
    // Read the current settings document for merging, then still write via
    // SillyTavern's own debounced saver so unrelated settings are not replaced
    // by a raw full-file request.
    try {
      const getter = context.getRequestHeaders || globalThis.getRequestHeaders;
      const headers = typeof getter === 'function' ? (getter.call(context, { omitContentType: false }) || {}) : {};
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      let timer = null;
      const timeoutGuard = new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { controller?.abort(); } catch (_) {}
          reject(new Error('SETTINGS_FETCH_TIMEOUT'));
        }, 4500);
      });
      try {
        const fetchPromise = Promise.resolve().then(() => fetch('/api/settings/get', {
          method: 'POST',
          headers,
          cache: 'no-store',
          credentials: 'same-origin',
          ...(controller ? { signal: controller.signal } : {}),
        })).then(async response => (response?.ok ? response.json() : null));
        fetchPromise.catch(() => {});
        const payload = await Promise.race([fetchPromise, timeoutGuard]);
        if (payload) {
          const raw = typeof payload?.settings === 'string' ? JSON.parse(payload.settings) : payload?.settings;
          adapter?.mergeNativePersonasFromPayload?.(raw, { context, preferServer: false, deletedIds: knownDeletedPersonaIds() });
          const extensions = raw?.extension_settings || raw?.extensionSettings;
          if (extensions?.[NS] && typeof extensions[NS] === 'object') {
            currentNamespace = extensions[NS];
            settings[NS] = { ...currentNamespace };
          }
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (_) { /* older Tavern builds or slow Tauri IPC bridges may fail or time out */ }
    const current = adapter.normalizeState({ ...defaultState(), ...currentNamespace });
    // Merge against the latest namespace visible to this page, preserving
    // unrelated extension settings. The candidate is the local winner for
    // fields changed on this device; assistant turns and gallery records are
    // unioned by mergeSharedState(). This is a compatibility provider without
    // the server plugin's compare-and-swap guarantee.
    // Keep the compatibility payload shared-only. Do not let normalizeState's
    // defaults (enabled/ui/current thread) overwrite browser-local choices in
    // the host namespace.
    const merged = mergeSharedState(candidate, sharedState(current));
    settings[NS] = { ...currentNamespace, ...merged, enabled: state.enabled !== false };
    const saver = context.saveSettingsDebounced;
    if (typeof saver !== 'function') throw new Error('当前酒馆没有可用的设置保存入口。');
    await Promise.resolve(saver.call(context));
    state = adapter.normalizeState({
      ...defaultState(), ...state, ...merged,
      enabled: state.enabled,
      ui: state.ui,
      assistantActiveThreadKey: state.assistantActiveThreadKey,
    });
    // Host compatibility saves carry shared gallery metadata only, so they
    // intentionally omit this browser session's Blob URLs. Rehydrate the
    // local IndexedDB bytes before the next render or upload/delete appears
    // to make every thumbnail disappear until the user refreshes the page.
    const persistedAssets = await storage.listAssets().catch(() => []);
    state.gallery = storage.mergeGallery(state.gallery || [], persistedAssets.map(item => ({ ...item, blob: undefined })));
    state.gallery = await storage.hydrateGallery(state.gallery);
    syncRemoteState = sharedState(merged);
    syncRevision = 'host';
    syncMode = 'host';
    syncStatus = 'host-ready';
    if (preservePending) {
      queuePendingState(candidate);
      pendingSyncNotice = true;
    } else {
      clearPendingState();
    }
    return true;
  }
  async function persistSharedState(candidate = sharedState(state), { preservePending = false } = {}) {
    if (syncMode === 'host' || !syncClient) {
      try {
        return await persistHostSharedState(candidate, { preservePending });
      } catch (error) {
        queuePendingState(candidate);
        syncStatus = 'error';
        report(`酒馆设置兼容同步失败：${error?.message || error}。本次修改已保留在本机。`, 'warning');
        return false;
      }
    }
    let workingCandidate = candidate;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        if (!syncRevision || syncStatus !== 'ready') {
          const latest = await syncClient.getState();
          syncRevision = latest.revision || '0';
          syncRemoteState = latest.state || {};
          if (syncRevision !== '0' || hasSharedData(syncRemoteState, { includeSnapshots: true })) {
            workingCandidate = mergeSharedState(workingCandidate, syncRemoteState);
          }
        }
        const result = await syncClient.putState(workingCandidate, { baseRevision: syncRevision });
        syncRevision = result.revision;
        syncStatus = 'ready';
        syncRemoteState = workingCandidate;
        if (workingCandidate !== candidate) {
          const persistedAssets = await storage.listAssets().catch(() => []);
          state = adapter.normalizeState({
            ...defaultState(), ...state, ...workingCandidate,
            enabled: state.enabled,
            ui: state.ui,
            assistantActiveThreadKey: state.assistantActiveThreadKey,
          });
          gallerySync = state.gallerySync || gallerySync;
          if (gallerySync) await storage.importSync(gallerySync).catch(() => {});
          mergeGalleryManifest(gallerySync);
          state.gallery = storage.mergeGallery(state.gallery || [], persistedAssets.map(item => ({ ...item, blob: undefined })));
          state.gallery = await storage.hydrateGallery(state.gallery);
          mergeAssistantThreadsToGlobal();
        }
        if (preservePending) {
          queuePendingState(workingCandidate);
          pendingSyncNotice = true;
        } else {
          clearPendingState();
        }
        updateSettingsUi();
        return true;
      } catch (error) {
        if (error?.code === 'REVISION_MISMATCH' && attempt < 2) {
          // Another device updated the server document since this tab loaded.
          // Silently rebase onto the latest revision and retry without nagging.
          const latest = error?.current?.state
            ? error.current
            : await syncClient.getState().catch(() => null);
          if (latest && latest.revision) {
            syncRevision = latest.revision;
            syncRemoteState = latest.state || {};
            workingCandidate = mergeSharedState(workingCandidate, syncRemoteState);
            continue;
          }
        }
        if (error?.code === 'SYNC_UNAVAILABLE') {
          syncMode = 'host';
          syncRevision = 'host';
          try {
            return await persistHostSharedState(workingCandidate, { preservePending });
          } catch (_) { /* fall through to local pending queue */ }
        }
        queuePendingState(workingCandidate);
        if (error?.code === 'REVISION_MISMATCH') {
          syncStatus = 'ready';
          syncRevision = null;
        } else {
          syncStatus = error?.code === 'SYNC_UNAVAILABLE' ? 'unavailable' : 'error';
          report(`安全同步暂未连通：${error?.message || error}。修改已暂存本机，恢复连接后将自动合并。`, 'warning');
        }
        updateSettingsUi();
        return false;
      }
    }
    return false;
  }

  async function makeTavernSnapshot() {
    const context = adapter.context();
    const getter = context?.getRequestHeaders || globalThis.getRequestHeaders;
    const headers = typeof getter === 'function' ? (getter.call(context, { omitContentType: false }) || {}) : {};
    const response = await fetch('/api/settings/make-snapshot', { method: 'POST', headers, cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) throw new Error(`酒馆设置快照失败（HTTP ${response.status}）`);
  }

  async function migrateToSafeSync() {
    if (syncMode === 'host') {
      // The compatibility provider used to persist metadata first. If a
      // phone had just added images, that published a blank record on the PC
      // before the server upload had a chance to run. Reuse the normal save
      // pipeline so bytes are uploaded and the manifest is built first.
      const persisted = await saveImpl({ syncGallery: true });
      updateSettingsUi();
      return persisted;
    }
    if (!syncClient) throw new Error('当前没有加载安全同步客户端。');
    const remote = await syncClient.getState();
    if (remote.revision !== '0' || hasSharedData(remote.state)) {
      syncRevision = remote.revision;
      syncRemoteState = remote.state;
      // This button is the explicit conflict decision. Keep the local queued
      // candidate's metadata as the winner while still unioning groups,
      // gallery records, turns and drafts with the remote document.
      state = adapter.normalizeState({ ...defaultState(), ...state, ...mergeSharedState(sharedState(state), remote.state) });
      syncStatus = 'ready';
      const persisted = await saveImpl({ syncGallery: true });
      if (persisted) report('已确认合并本机副本与远端记录，合并结果已写入安全同步。', 'info');
      updateSettingsUi();
      return persisted;
    }
    await makeTavernSnapshot();
    // Set the CAS base before entering the common save path. This lets a
    // first migration publish local gallery bytes before committing the
    // compact manifest, while still writing against the revision just read.
    syncRevision = remote.revision;
    syncRemoteState = remote.state;
    syncStatus = 'ready';
    const persisted = await saveImpl({ syncGallery: true });
    if (persisted) report('已完成安全同步迁移；旧版酒馆设置仍保留为备份。', 'info');
    updateSettingsUi();
    return persisted;
  }

  async function saveImpl({ syncGallery = true, queuedShared = null } = {}) {
    if (snapshotSaveTimer) {
      clearTimeout(snapshotSaveTimer);
      snapshotSaveTimer = null;
    }
    if (stateHydratedPromise) {
      await stateHydratedPromise.catch(() => {});
    }
    // Gallery bytes still go through SillyTavern's image API. The gallery
    // manifest and all other extension data go to the independent CAS store
    // when available, or the extension namespace through Tavern's own saver
    // in compatibility mode.
    // Assistant responses only need the lightweight shared-state write. A
    // first save on a device with legacy gallery entries can otherwise wait
    // for every image upload before the reply reaches the mobile UI.
    if (syncGallery && (gallerySyncDirty || !gallerySync) && (syncStatus === 'ready' || syncStatus === 'host-ready')) {
      // Publish image bytes through SillyTavern's shared user image store
      // before writing settings. Settings then carry only metadata and a URL;
      // IndexedDB remains the local/offline cache.
      const hosted = await storage.publishAssets(state.gallery, async (blob, item) => adapter.uploadGalleryAsset?.(blob, { assetId: item.id }));
      if (hosted.changed.length) {
        state.gallery = storage.mergeGallery(state.gallery, hosted.changed);
        // Releases before the API fix put gallery images in User Avatars.
        // Remove only our deterministic ytps-* files after a successful move;
        // native persona files are left untouched. The adapter deliberately
        // does not save the global settings file during this cleanup.
        for (const item of hosted.changed) {
          if (item?.legacyRemoteUrl) await Promise.resolve(adapter.removeLegacyGalleryAvatar?.(item.legacyRemoteUrl)).catch(() => {});
        }
        gallerySyncDirty = true;
      }
      // Keep an incomplete upload in the settings status instead of opening
      // another toast on every refresh. The local Blob stays available for a
      // later explicit retry.
      // Keep the settings payload a compact manifest. Legacy data URLs are
      // still accepted/imported, but new files use the server-backed path.
      // Keep the 500 MiB fallback for older Tavern builds where the image API
      // is unavailable; hosted images still contribute only their manifest.
      // The dedicated state document is intentionally small. Image bytes stay
      // in SillyTavern's user image store or this browser's IndexedDB; only a
      // hosted manifest is allowed into the CAS document.
      const nextGallerySync = await storage.exportSync({ removed: state.galleryRemoved, includeData: false, maxBytes: 3 * 1024 * 1024 }).catch(() => null);
      if (nextGallerySync) {
        const latestGallerySync = syncRemoteState?.gallerySync || gallerySync;
        if (latestGallerySync) {
          // Prefer the hosted manifest. An image without a usable server URL
          // is intentionally left out: publishing its metadata would create
          // an empty card on another device and falsely mark the upload done.
          const resetIds = new Set((state.gallery || [])
            .filter(item => /^image\//i.test(String(item?.mime || ''))
              && !String(item?.remoteUrl || '').trim()
              && Number(item?.remoteResetAt || 0) > 0)
            .map(item => String(item.id)));
          const assets = new Map((latestGallerySync.assets || [])
            .filter(item => !resetIds.has(String(item?.id || '')))
            .filter(item => !/^image\//i.test(String(item?.mime || '')) || String(item?.remoteUrl || item?.url || '').trim())
            .map(item => [item.id, item]));
          for (const item of nextGallerySync.assets) {
            const previous = assets.get(item.id);
            if (!previous || Number(item.updatedAt || 0) >= Number(previous.updatedAt || 0)) assets.set(item.id, item);
          }
          const removed = { ...(latestGallerySync.removed || {}), ...(nextGallerySync.removed || {}) };
          nextGallerySync.assets = [...assets.values()].filter(item => Number(removed[item.id] || 0) <= Number(item.updatedAt || 0));
          nextGallerySync.removed = removed;
        }
        gallerySync = { ...nextGallerySync, version: 2, provider: 'tavern-user-images' };
        // A failed upload leaves only a local IndexedDB Blob. Do not mark the
        // migration complete while an image is still waiting; the next save
        // must retry it instead of publishing a metadata-only record that
        // renders as an empty card on another device.
        const persistedAssets = await storage.listAssets().catch(() => []);
        const localBlobIds = new Set(persistedAssets
          .filter(item => item?.blob && typeof item.blob.arrayBuffer === 'function')
          .map(item => String(item.id)));
        const pendingLocalImage = state.gallery.some(item => /^image\//i.test(String(item?.mime || ''))
          && !String(item?.remoteUrl || '').trim()
          && localBlobIds.has(String(item.id)));
        gallerySyncDirty = Boolean(hosted.failed.length || pendingLocalImage);
        pendingGalleryNotice = gallerySyncDirty;
        updateSettingsUi();
      }
    }
    state.gallerySync = gallerySync;
    const preservePending = Boolean(syncGallery && gallerySyncDirty);
    const persisted = await persistSharedState(queuedShared || sharedState(state), { preservePending });
    await refresh();
    return Boolean(persisted && !preservePending);
  }
  let saveChain = Promise.resolve();
  function save(options = {}) {
    // Assistant saves can wait behind a previous host refresh. Capture the
    // shared snapshot at enqueue time so that refresh cannot replace the new
    // turn with the older settings document before persistHostSharedState runs.
    const queuedShared = options.syncGallery === false ? sharedState(state) : null;
    const queuedOptions = queuedShared ? { ...options, queuedShared } : options;
    const run = saveChain.then(() => saveImpl(queuedOptions), () => saveImpl(queuedOptions));
    saveChain = run.catch(() => {});
    return run;
  }

  function showVersionManager() {
    versionManager ||= createVersionManager({
      settings: () => state,
      save,
      flush: save,
      context: () => adapter.context(),
      apiRoot: new URL('../../../../', import.meta.url),
      moduleURL: import.meta.url,
      currentVersion: VERSION,
      beforeChange: async () => {
        // Version switching changes the code currently driving the takeover.
        // Return the native drawer to a stable state before mutating the install.
        editMode = false;
        lastNativeOpen = null;
        app?.close();
        adapter?.setNativeTakeover?.(false);
        adapter?.setNativeEditMode?.(false);
        adapter?.setNativePresentation?.(false);
      },
    });
    openVersionDialog({ manager: versionManager, element, button, dialog, currentVersion: VERSION,
      notify: message => report(message), refresh: async () => { await save(); location.reload(); } });
  }

  function updateSettingsUi() {
    const enabled = state?.enabled !== false;
    const check = document.querySelector('#ytps-settings input[data-setting="enabled"]');
    if (check) check.checked = enabled;
    const openButton = document.querySelector('#ytps-settings [data-action="open-persona"]');
    if (openButton) openButton.disabled = !enabled;
    const status = document.querySelector('#ytps-settings [data-role="status"]');
    if (status) {
      const syncLabel = syncStatus === 'ready' ? '多端自动合并同步已启用' : syncStatus === 'host-ready' ? '酒馆设置同步已启用' : syncStatus === 'checking' ? '正在检查同步服务' : syncStatus === 'error' ? '同步暂存本机（待重连）' : '同步服务未连接';
      const notices = [pendingGalleryNotice ? '有未上传图库图片' : ''].filter(Boolean);
      status.textContent = `${enabled ? '已启用' : '已关闭'} · V${VERSION} · ${syncLabel}${notices.length ? ` · ${notices.join('、')}` : ''}`;
    }
    const migrate = document.querySelector('#ytps-settings [data-action="migrate-sync"]');
    if (migrate) migrate.hidden = syncMode !== 'server' || !['ready', 'error', 'conflict', 'needs-migration'].includes(syncStatus);
    if (migrate) migrate.textContent = '手动同步远端数据';
  }

  function installSettingsEntry() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host || document.getElementById('ytps-settings')) return;
    const panel = element('div'); panel.id = 'ytps-settings';
    const drawer = element('div', 'inline-drawer');
    const header = element('div', 'inline-drawer-toggle inline-drawer-header');
    const icon = element('div', 'inline-drawer-icon fa-solid fa-circle-chevron-down down'); icon.setAttribute('aria-hidden', 'true');
    header.tabIndex = 0; header.setAttribute('role', 'button'); header.setAttribute('aria-expanded', 'false'); header.setAttribute('aria-controls', 'ytps-settings-content');
    header.append(element('b', '', '砚台 · 人设馆'), icon);
    header.addEventListener('click', () => header.setAttribute('aria-expanded', String(icon.classList.contains('down'))));
    header.addEventListener('keydown', event => { if (['Enter', ' '].includes(event.key)) { event.preventDefault(); event.stopPropagation(); header.click(); } });
    const content = element('div', 'inline-drawer-content'); content.id = 'ytps-settings-content';
    const status = element('small', 'ytps-install-status', ''); status.dataset.role = 'status';
    content.append(status, element('p', 'ytps-settings-help', '分组、图库清单和小助手记录会随同一个酒馆实例的设置同步；页面选项只保留在当前设备。酒馆原生人设和绑定仍由酒馆设置管理。安装可选的同步服务端插件后可获得版本校验和冲突保护。'));
    const label = element('label', 'checkbox_label'); const check = element('input'); check.type = 'checkbox'; check.dataset.setting = 'enabled';
    check.addEventListener('change', () => { void controlModule?.setEnabled(check.checked).then(updateSettingsUi).catch(error => report(error.message, 'error')); });
    label.append(check, element('span', '', '启用人设馆接管')); content.append(label);
    const actions = element('div', 'ytps-settings-actions');
    actions.append(button('打开人设馆', 'menu_button', () => open({ tab: 'current' }), '打开砚台人设馆'));
    actions.lastElementChild.dataset.action = 'open-persona';
    const migrate = button('备份并迁移旧记录', 'menu_button', () => { void Promise.resolve(controlModule?.migrateToSafeSync?.()).catch(error => report(error.message || String(error), 'error')); });
    migrate.dataset.action = 'migrate-sync';
    actions.append(migrate);
    actions.append(button('版本与更新', 'menu_button ytps-version-open', showVersionManager));
    content.append(actions);
    drawer.append(header, content); panel.append(drawer); host.append(panel); updateSettingsUi();
  }

  async function open({ ensureNative = true, tab = 'current' } = {}) {
    if (!initialized) await initialize();
    if (state.enabled === false) {
      report('人设馆已关闭。可在「扩展设置 → 砚台 · 人设馆」中重新启用。', 'info');
      return false;
    }
    // Opening the native smiley lands on the current view; explicit quick
    // entries may request the gallery or another workspace tab.
    const allowedTabs = new Set(['current', 'library', 'editor', 'create', 'gallery', 'assistant']);
    state.ui.tab = allowedTabs.has(tab) ? tab : 'current';
    app?.setLocalUi?.({ tab: state.ui.tab });
    app?.update?.({ state });
    const nativePanel = ensureNative
      ? await adapter.openNativePersonaPanel()
      : (adapter.findNativePersonaPanel?.() || document.querySelector('#persona-management-block'));
    if (!nativePanel) {
      report('没有找到酒馆原生人设面板，请先打开“人设管理”后再试。', 'warning');
      return;
    }
    if (!app?.open()) {
      report('原生人设面板尚未完成加载，请稍后再试。', 'warning');
      return;
    }
    editMode = false;
    adapter.setNativeTakeover(true);
    await refresh();
  }

  async function openNative() {
    if (!initialized) await initialize();
    lastNativeOpen = false;
    editMode = true;
    app?.close();
    adapter?.setNativeTakeover?.(false);
    adapter?.setNativeEditMode?.(true);
    const nativePanel = await adapter.openNativePersonaPanel();
    lastNativeOpen = Boolean(adapter?.isNativePersonaPanelOpen?.());
    app?.close();
    adapter?.setNativeTakeover?.(false);
    adapter?.setNativeEditMode?.(true);
    return Boolean(nativePanel);
  }

  async function syncNativeDrawer() {
    if (state.enabled === false) {
      app?.close();
      adapter?.setNativeTakeover?.(false);
      adapter?.setNativeEditMode?.(false);
      adapter?.setNativePresentation?.(false);
      return;
    }
    const isOpen = Boolean(adapter?.isNativePersonaPanelOpen?.());
    const openedNow = isOpen && lastNativeOpen !== true;
    const closedNow = !isOpen && lastNativeOpen === true;
    lastNativeOpen = isOpen;
    if (closedNow && editMode) {
      editMode = false;
    }
    if (editMode) {
      app?.close();
      adapter?.setNativeTakeover?.(false);
      adapter?.setNativeEditMode?.(true);
      return;
    }
    const panel = adapter?.findNativePersonaPanel?.() || document.querySelector('#persona-management-block');
    if (!panel) return;
    if (openedNow) {
      state.ui = { ...(state.ui || {}), tab: 'current' };
      app?.setLocalUi?.({ tab: 'current' });
    }
    const mountedNow = !app?.root?.isConnected || app.host !== panel || !app.visible;
    if (mountedNow) {
      app?.open?.();
    }
    adapter?.setNativeTakeover?.(true);
    if (openedNow) {
      void syncNativePersonasOnResume({ force: true, preferServer: true });
    }
    if (openedNow || mountedNow) {
      await refresh();
    }
  }

  async function initialize() {
    if (initialized) return;
    initialized = true;
    loadModules();
    if (disposed) return;
    seedInitialState();
    registerControlModule();
    app = ui.createApp({ version: VERSION, adapter, storage, actions: {}, report, getState: () => ({ state, target: activeTarget(), current: resolved() }) });
    const actions = {
      open,
      close: () => { editMode = false; app?.close(); adapter.setNativeTakeover(false); adapter.setNativeEditMode(false); },
      refresh,
      async onExternalToolTriggered() {
        scheduleExternalPersonaReconcile({ forceUiRender: true, followUpDelays: [180, 500] });
        // If the external tool opened a native dialog/popup (such as one-click-snapshot's
        // VERSION SWITCHER), attach a one-shot close watcher so confirming the switch
        // immediately refreshes Persona Studio even when SillyTavern emits no PERSONA_CHANGED.
        const watchOpenDialogs = () => {
          if (disposed || typeof document === 'undefined') return;
          const dialogs = document.querySelectorAll?.('dialog.popup[open], dialog.ocs-dialog') || [];
          for (const dlg of dialogs) {
            if (dlg.dataset?.ytpsExtCloseWatched === '1') continue;
            if (dlg.dataset) dlg.dataset.ytpsExtCloseWatched = '1';
            dlg.addEventListener?.('close', () => {
              scheduleExternalPersonaReconcile({ forceUiRender: true, followUpDelays: [140, 450, 900] });
            }, { once: true });
          }
        };
        watchOpenDialogs();
        const probeTimer = setTimeout(() => {
          externalWatchTimers = externalWatchTimers.filter(item => item !== probeTimer);
          watchOpenDialogs();
        }, 120);
        externalWatchTimers.push(probeTimer);
      },
      async setTab(tab) { state.ui = { ...(state.ui || {}), tab }; app?.setLocalUi?.({ tab }); },
      async setEditingPersona(id, tab = 'editor') {
        const nextTab = String(tab || 'editor');
        state.ui = { ...(state.ui || {}), tab: nextTab, editingPersonaId: String(id || '') };
        app?.setLocalUi?.({ tab: nextTab, editingPersonaId: String(id || '') });
      },
      async startNewPersona() {
        state.ui = { ...(state.ui || {}), tab: 'create', editingPersonaId: '' };
        app?.setLocalUi?.({ tab: 'create', editingPersonaId: '' });
      },
      async setGallerySheet(sheet) { const value = sheet === 'cards' ? 'cards' : 'avatars'; state.ui = { ...(state.ui || {}), gallerySheet: value }; app?.setLocalUi?.({ gallerySheet: value }); },
      async selectGalleryAsset(id) { const value = String(id || ''); state.ui = { ...(state.ui || {}), selectedAssetId: value }; app?.setLocalUi?.({ selectedAssetId: value }); },
      async setLibraryGroup(groupId) {
        const wanted = String(groupId || 'all');
        const known = wanted === 'all' || wanted === '__uncategorized__' || state.personaGroups.some(group => String(group?.id || '') === wanted);
        state.ui.libraryGroup = known ? wanted : 'all';
        app?.setLocalUi?.({ libraryGroup: state.ui.libraryGroup });
      },
      async setLibraryTags(tags) {
        const next = normalizePersonaTagList(tags);
        state.ui = { ...(state.ui || {}), libraryTags: next };
        app?.setLocalUi?.({ libraryTags: next });
      },
      async setPersonaTagsForPersona(personaId, tags, colorOverrides = {}) {
        const id = String(personaId || '').trim();
        if (!id) return false;
        const normalized = normalizePersonaTagList(tags);
        state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
        const current = state.personaMeta[id] && typeof state.personaMeta[id] === 'object' ? state.personaMeta[id] : {};
        state.personaMeta[id] = { ...current, tags: normalized, tagsUpdatedAt: Date.now() };
        const now = Date.now();
        const catalogUpdates = normalized.map(name => {
          const override = colorOverrides?.[name.toLocaleLowerCase()] || colorOverrides?.[name];
          const existing = (state.personaTags || []).find(item => String(item?.name || '').toLocaleLowerCase() === name.toLocaleLowerCase());
          return {
            name,
            color: normalizeTagColor(override || existing?.color, name),
            updatedAt: override ? now : Number(existing?.updatedAt || now),
          };
        });
        state.personaTags = normalizePersonaTagCatalog([...(state.personaTags || []), ...catalogUpdates]);
        await save({ syncGallery: false });
        return true;
      },
      async createPersonaGroup(name) {
        const label = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
        if (!label) return null;
        state.personaGroups = Array.isArray(state.personaGroups) ? state.personaGroups : [];
        const reserved = new Set(['全部', '全部分组', '未分类', '无分组', '默认']);
        if (reserved.has(label.toLocaleLowerCase()) || state.personaGroups.some(group => String(group?.name || '').trim().toLocaleLowerCase() === label.toLocaleLowerCase())) {
          throw new Error('已经有同名的人设文件夹。');
        }
        const id = `group_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        const group = { id, name: label, createdAt: Date.now() };
        state.personaGroups = [...state.personaGroups, group];
        state.ui.libraryGroup = id;
        await save();
        return group;
      },
      async renamePersonaGroup(groupId, name) {
        const id = String(groupId || '');
        if (!id || id === 'all' || id === '__uncategorized__') throw new Error('这个分组不能重命名。');
        state.personaGroups = Array.isArray(state.personaGroups) ? state.personaGroups : [];
        const current = state.personaGroups.find(group => String(group?.id || '') === id);
        if (!current) throw new Error('找不到这个分组。');
        const label = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
        if (!label) throw new Error('分组名称不能为空。');
        const reserved = new Set(['全部', '全部分组', '未分类', '无分组', '默认']);
        const lower = label.toLocaleLowerCase();
        if (reserved.has(lower)) throw new Error('这个名称是系统保留名称，请换一个。');
        if (state.personaGroups.some(group => String(group?.id || '') !== id && String(group?.name || '').trim().toLocaleLowerCase() === lower)) {
          throw new Error('已经有同名的人设分组。');
        }
        current.name = label;
        await save();
        return current;
      },
      async deletePersonaGroup(groupId) {
        const id = String(groupId || '');
        if (!id || id === 'all' || id === '__uncategorized__') throw new Error('这个分组不能删除。');
        state.personaGroups = Array.isArray(state.personaGroups) ? state.personaGroups : [];
        if (!state.personaGroups.some(group => String(group?.id || '') === id)) throw new Error('找不到这个分组。');
        state.personaGroups = state.personaGroups.filter(group => String(group?.id || '') !== id);
        const nextMeta = {};
        for (const [personaId, meta] of Object.entries(state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {})) {
          if (!meta || typeof meta !== 'object' || String(meta.groupId || '') !== id) { nextMeta[personaId] = meta; continue; }
          const { groupId: _groupId, ...rest } = meta;
          if (Object.keys(rest).length) nextMeta[personaId] = rest;
        }
        state.personaMeta = nextMeta;
        if (String(state.ui?.libraryGroup || '') === id) state.ui.libraryGroup = '__uncategorized__';
        await save();
        return true;
      },
      async setPersonaGroupForPersona(personaId, groupId) {
        const id = String(personaId || '');
        if (!id) return false;
        const wanted = String(groupId || '__uncategorized__');
        if (wanted !== '__uncategorized__' && !state.personaGroups.some(group => String(group?.id || '') === wanted)) return false;
        state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
        const current = state.personaMeta[id] && typeof state.personaMeta[id] === 'object' ? state.personaMeta[id] : {};
        if (wanted === '__uncategorized__') {
          const { groupId: _groupId, ...rest } = current;
          if (Object.keys(rest).length) state.personaMeta[id] = rest;
          else delete state.personaMeta[id];
        } else {
          state.personaMeta[id] = { ...current, groupId: wanted };
        }
        await save();
        return true;
      },
      async setPersonaGroupBatch(personaIds = [], groupId = '__uncategorized__') {
        const ids = [...new Set((Array.isArray(personaIds) ? personaIds : []).map(v => String(v || '').trim()).filter(Boolean))];
        if (!ids.length) return { ok: false, count: 0 };
        const wanted = String(groupId || '__uncategorized__');
        if (wanted !== '__uncategorized__' && !state.personaGroups.some(group => String(group?.id || '') === wanted)) {
          return { ok: false, count: 0 };
        }
        state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
        for (const id of ids) {
          const current = state.personaMeta[id] && typeof state.personaMeta[id] === 'object' ? state.personaMeta[id] : {};
          if (wanted === '__uncategorized__') {
            const { groupId: _groupId, ...rest } = current;
            if (Object.keys(rest).length) state.personaMeta[id] = rest;
            else delete state.personaMeta[id];
          } else {
            state.personaMeta[id] = { ...current, groupId: wanted };
          }
        }
        await save();
        return { ok: true, count: ids.length };
      },
      async setDefault(id) { await adapter.setDefault(id || null); await refresh(); },
      async updatePersona(id, patch) {
        const prevSnap = state?.personaMeta?.[id]?.snapshot;
        const effectivePatch = { ...patch };
        const hasTagsPatch = Object.prototype.hasOwnProperty.call(effectivePatch, 'tags');
        const tagsPatch = hasTagsPatch ? normalizePersonaTagList(effectivePatch.tags) : null;
        const tagColorsPatch = effectivePatch.tagColors && typeof effectivePatch.tagColors === 'object' ? effectivePatch.tagColors : {};
        delete effectivePatch.tags;
        delete effectivePatch.tagColors;
        if (isPlaceholderName(effectivePatch.name) && !isPlaceholderName(prevSnap?.name)) {
          effectivePatch.name = String(prevSnap.name).trim();
        }
        const ok = await adapter.updatePersona?.(id, effectivePatch);
        if (ok) {
          const updated = (adapter.readNativePersonas?.() || []).find(item => String(item?.id || '') === String(id || ''));
          const snap = normalizePersonaSnapshot(updated || { id, ...effectivePatch }, Date.now(), prevSnap?.name);
          if (snap || hasTagsPatch) {
            state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
            const prev = state.personaMeta[id] && typeof state.personaMeta[id] === 'object' ? state.personaMeta[id] : {};
            const { deletedAt: _deletedAt, ...rest } = prev;
            const now = Date.now();
            const nextMeta = { ...rest, ...(snap ? { snapshot: snap } : {}) };
            if (hasTagsPatch) {
              nextMeta.tags = tagsPatch;
              nextMeta.tagsUpdatedAt = now;
              const catalogUpdates = tagsPatch.map(name => {
                const override = tagColorsPatch?.[name.toLocaleLowerCase()] || tagColorsPatch?.[name];
                const existing = (state.personaTags || []).find(item => String(item?.name || '').toLocaleLowerCase() === name.toLocaleLowerCase());
                return {
                  name,
                  color: normalizeTagColor(override || existing?.color, name),
                  updatedAt: override ? now : Number(existing?.updatedAt || now),
                };
              });
              state.personaTags = normalizePersonaTagCatalog([...(state.personaTags || []), ...catalogUpdates]);
            }
            state.personaMeta[id] = nextMeta;
            await save({ syncGallery: false });
          } else {
            await refresh();
          }
        }
        return ok;
      },
      async createPersona(input) {
        const hasTagsInput = Array.isArray(input?.tags) && input.tags.length > 0;
        const tagsInput = hasTagsInput ? normalizePersonaTagList(input.tags) : [];
        const tagColorsInput = input?.tagColors && typeof input.tagColors === 'object' ? input.tagColors : {};
        const created = await adapter.createPersona?.(input);
        state.ui = { ...(state.ui || {}), tab: 'create', editingPersonaId: '' };
        if (created?.id) {
          const snap = normalizePersonaSnapshot({ ...input, name: created.name || input?.name }, Date.now());
          if (snap || hasTagsInput) {
            state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
            const prev = state.personaMeta[created.id] && typeof state.personaMeta[created.id] === 'object' ? state.personaMeta[created.id] : {};
            const { deletedAt: _deletedAt, ...rest } = prev;
            const now = Date.now();
            const nextMeta = { ...rest, ...(snap ? { snapshot: snap } : {}) };
            if (hasTagsInput) {
              nextMeta.tags = tagsInput;
              nextMeta.tagsUpdatedAt = now;
              const catalogUpdates = tagsInput.map(name => {
                const override = tagColorsInput?.[name.toLocaleLowerCase()] || tagColorsInput?.[name];
                const existing = (state.personaTags || []).find(item => String(item?.name || '').toLocaleLowerCase() === name.toLocaleLowerCase());
                return {
                  name,
                  color: normalizeTagColor(override || existing?.color, name),
                  updatedAt: override ? now : Number(existing?.updatedAt || now),
                };
              });
              state.personaTags = normalizePersonaTagCatalog([...(state.personaTags || []), ...catalogUpdates]);
            }
            state.personaMeta[created.id] = nextMeta;
          }
        }
        await save({ syncGallery: false });
        return created;
      },
      async choosePersonaLorebook(id) { return adapter.choosePersonaLorebook?.(id) || { cancelled: true }; },
      async openPersonaLorebook(bookName) {
        const cleanBook = String(bookName || '').trim();
        if (!cleanBook) {
          report('这份人设尚未绑定世界书，请先在编辑页选择绑定。', 'info');
          return { ok: false, reason: 'empty' };
        }
        const res = await adapter.openPersonaLorebook?.(cleanBook);
        if (!res?.ok) {
          report(`未能打开人设世界书「${cleanBook}」，请确认该世界书仍存在于世界书列表中。`, 'warning');
          return res || { ok: false };
        }
        return res;
      },
      async duplicatePersona(id) { const ok = await adapter.duplicatePersona?.(id); if (ok) await refresh(); return ok; },
      async setBinding(scope, mode, personaId = null) {
        const run = async () => {
          // The compact UI deliberately presents one binding choice. Clear the
          // other native locks first so selecting a second row never appears to
          // get stuck behind the previous chat/card/default lock.
          if (mode === 'none') {
            for (const other of ['chat', 'card', 'global']) await adapter.setNativeBinding(other, null);
            state.sessionOverride = null;
          } else {
            for (const other of ['chat', 'card', 'global']) if (other !== scope) await adapter.setNativeBinding(other, null);
            state.sessionOverride = null;
          }
          if (mode !== 'none') await adapter.setNativeBinding(scope, personaId);
          await save();
        };
        if (typeof adapter.withPreservedOpeningSwipe === 'function') {
          await adapter.withPreservedOpeningSwipe(run);
        } else {
          await run();
        }
      },
      async usePersona(id) {
        const ok = await adapter.selectNativePersona(id);
        if (!ok) throw new Error('酒馆没有接受这次人设切换，请刷新人设面板后重试。');
        await refresh();
      },
      async syncPersonaToChat() {
        const current = resolved();
        const targetPersona = current?.persona || null;
        const res = await adapter.syncPersonaToChat?.({
          personaId: targetPersona?.id || '',
          personaName: targetPersona?.name || '',
        });
        if (!res || res.cancelled) return res;
        if (!res.ok) {
          if (res.message) report(res.message, 'info');
          return res;
        }
        if (res.message) {
          report(res.message, 'success');
        }
        await refresh();
        return res;
      },
      async copyPersona(id) {
        const newId = await adapter.duplicatePersona(id);
        await new Promise(resolve => setTimeout(resolve, 300));
        await refresh();
        return newId;
      },
      async createVariantPersona(sourceId) {
        const cleanSrc = String(sourceId || '').trim();
        if (!cleanSrc) return '';
        const newId = await adapter.duplicatePersona(cleanSrc);
        if (typeof newId === 'string' && newId) {
          state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
          const srcMeta = state.personaMeta[cleanSrc] && typeof state.personaMeta[cleanSrc] === 'object'
            ? state.personaMeta[cleanSrc]
            : null;
          if (srcMeta) {
            const inherited = {};
            if (srcMeta.groupId) inherited.groupId = srcMeta.groupId;
            if (Array.isArray(srcMeta.tags) && srcMeta.tags.length) inherited.tags = [...srcMeta.tags];
            if (Object.keys(inherited).length) {
              state.personaMeta[newId] = { ...(state.personaMeta[newId] || {}), ...inherited };
              await save();
            }
          }
          await new Promise(resolve => setTimeout(resolve, 260));
          await refresh();
          if (app) {
            app.state.activeTab = 'editor';
            app.state.creatingPersona = false;
            app.state.editingPersonaId = newId;
            app.state.editorDraft = null;
            app.setLocalUi?.({ tab: 'editor', editingPersonaId: newId });
            app.render?.();
          }
          return newId;
        }
        await new Promise(resolve => setTimeout(resolve, 260));
        await refresh();
        return '';
      },
      async setVariantCover(personaId, memberIds = []) {
        const targetId = String(personaId || '').trim();
        if (!targetId) return false;
        state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
        const groupIds = new Set(
          (Array.isArray(memberIds) ? memberIds : []).map(v => String(v || '').trim()).filter(Boolean),
        );
        groupIds.add(targetId);
        for (const id of groupIds) {
          const cur = state.personaMeta[id] && typeof state.personaMeta[id] === 'object' ? state.personaMeta[id] : {};
          if (id === targetId) {
            state.personaMeta[id] = { ...cur, variantCover: true };
          } else if (cur.variantCover) {
            const { variantCover: _vc, ...rest } = cur;
            if (Object.keys(rest).length) state.personaMeta[id] = rest;
            else delete state.personaMeta[id];
          }
        }
        await save();
        await refresh();
        return true;
      },
      async deletePersona(id) {
        // Native adapter delegates to SillyTavern's confirmation dialog and
        // deletion path, or cleans orphan records directly when the avatar file is gone.
        const ok = await adapter.deletePersona(id);
        if (ok === 'cancelled') return false;
        if (!ok) throw new Error('酒馆没有完成删除，请保留当前人设并刷新后重试。');
        const deletedKey = String(id || '').trim();
        if (deletedKey) {
          adapter?.markPersonaDeletedLocally?.(deletedKey);
          adapter?.markAvatarFileRemoved?.(deletedKey);
          state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
          state.personaMeta[deletedKey] = { deletedAt: Date.now() };
          if (app?.state?.editingPersonaId === deletedKey) {
            app.setLocalUi?.({ editingPersonaId: '', editorDraft: null });
          }
        }
        await new Promise(resolve => setTimeout(resolve, 180));
        await refresh();
        await save({ syncGallery: false });
        return true;
      },
      async deletePersonasBatch(ids = []) {
        const res = await adapter.deletePersonasBatch?.(ids);
        if (!res || res.cancelled) return { ok: false, cancelled: true, count: 0, failedCount: 0, removed: [] };
        const removed = Array.isArray(res.removed) ? res.removed : [];
        const failed = Array.isArray(res.failed) ? res.failed : [];
        if (removed.length) {
          state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
          const stamp = Date.now();
          for (const key of removed) {
            adapter?.markPersonaDeletedLocally?.(key);
            adapter?.markAvatarFileRemoved?.(key);
            state.personaMeta[String(key)] = { deletedAt: stamp };
          }
          if (app?.state?.editingPersonaId && removed.includes(String(app.state.editingPersonaId))) {
            app.setLocalUi?.({ editingPersonaId: '', editorDraft: null });
          }
          await new Promise(resolve => setTimeout(resolve, 160));
          await refresh();
          await save({ syncGallery: false });
        }
        return {
          ok: removed.length > 0 || failed.length === 0,
          cancelled: false,
          count: removed.length,
          failedCount: failed.length,
          removed,
        };
      },
      async purgeOrphanPersonas() {
        const res = await adapter.purgeOrphanPersonas?.();
        if (!res || res.cancelled) return { ok: false, cancelled: true, count: 0 };
        const removed = Array.isArray(res.removed) ? res.removed : [];
        if (removed.length) {
          state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
          const stamp = Date.now();
          for (const key of removed) {
            adapter?.markPersonaDeletedLocally?.(key);
            adapter?.markAvatarFileRemoved?.(key);
            state.personaMeta[String(key)] = { deletedAt: stamp };
          }
          if (app?.state?.editingPersonaId && removed.includes(String(app.state.editingPersonaId))) {
            app.setLocalUi?.({ editingPersonaId: '', editorDraft: null });
          }
          await refresh();
          await save({ syncGallery: false });
        }
        return { ok: true, cancelled: false, count: removed.length };
      },
      async focusPersona(id) { await adapter.focusNativePersona(id); await refresh(); },
      async openNativeCreate() {
        const panel = await adapter.openNativePersonaPanel?.();
        const button = panel?.querySelector?.('#create_dummy_persona') || document.querySelector('#create_dummy_persona');
        if (button) {
          editMode = true;
          app?.close();
          adapter.setNativeTakeover(false);
          adapter.setNativeEditMode(true);
          button.click();
          report('已打开酒馆的“创建空白用户设定”，保存后会作为一份全新人设出现。', 'info');
          return true;
        }
        report('当前酒馆没有找到原生“创建空白用户设定”按钮，请先展开原生人设面板。', 'warning');
        return false;
      },
      async openNativeEdit(id) { editMode = true; adapter.setNativeEditMode(true); app?.close(); await adapter.selectNativePersona(id); await adapter.focusNativePersona(id); report('已切换到酒馆原生编辑区；编辑完成后关闭并重新打开人设按钮即可回到砚台工作区。', 'info'); },
      async addGalleryAssets(files, kind = null) { const added = await storage.importFiles(files, { kind }); state.galleryRemoved = state.galleryRemoved && typeof state.galleryRemoved === 'object' ? state.galleryRemoved : {}; for (const item of added) delete state.galleryRemoved[item.id]; state.gallery = storage.mergeGallery(state.gallery, added); gallerySyncDirty = true; await save(); return added; },
      async removeGalleryAsset(id) { const removedItem = state.gallery.find(item => String(item?.id || '') === String(id)); if (!removedItem?.isStarter) { await Promise.resolve(adapter.deleteGalleryAsset?.(removedItem?.remoteUrl)).catch(() => {}); } state.gallery = state.gallery.filter(item => item.id !== id); state.galleryRemoved = state.galleryRemoved && typeof state.galleryRemoved === 'object' ? state.galleryRemoved : {}; state.galleryRemoved[String(id)] = Date.now(); storage.releasePreview?.(id); await storage.remove(id); gallerySyncDirty = true; await save(); },
      async renameGalleryAsset(id, nextName = '') {
        const cleanName = String(nextName || '').trim().slice(0, 80);
        if (!cleanName) throw new Error('图片名称不能为空。');
        const target = state.gallery.find(item => String(item?.id || '') === String(id));
        if (!target) throw new Error('找不到要改名的图库素材。');
        const now = Date.now();
        target.name = cleanName;
        target.updatedAt = now;
        const stored = await storage.getAsset(id).catch(() => null);
        if (stored && stored.id) {
          await storage.putAsset({ ...stored, name: cleanName, updatedAt: now }).catch(() => {});
        }
        gallerySyncDirty = true;
        await save();
        await refresh();
        return { ok: true, id: target.id, name: cleanName };
      },
      async uploadGalleryAvatar(id, targetPersonaId = '') {
        const asset = await storage.getAsset(id).catch(() => null);
        let blob = null;
        // iOS Safari may keep an evicted/unreadable IndexedDB Blob handle whose
        // arrayBuffer() throws or yields 0 bytes. Probe & materialize it into
        // fresh RAM bytes immediately; if broken, fall through to server URL recovery.
        if (asset?.blob && typeof asset.blob.arrayBuffer === 'function') {
          try {
            const buf = await asset.blob.arrayBuffer();
            if (buf && buf.byteLength > 0) {
              blob = new Blob([buf], { type: asset.blob.type || asset.mime || '' });
            }
          } catch (_) {
            blob = null;
          }
        }
        // The IndexedDB Blob is device-local.  A gallery manifest can still
        // point at the shared SillyTavern image endpoint after another device
        // imported the image, so recover the original bytes before opening the
        // native crop dialog instead of asking the user to import it again.
        if (!blob) {
          const item = state.gallery.find(entry => String(entry?.id || '') === String(id));
          const sources = [asset?.remoteUrl, item?.remoteUrl, asset?.url, item?.url]
            .map(value => String(value || '').trim())
            .filter(Boolean);
          for (const source of sources) {
            // A blob URL belongs to the browser session that created it and
            // cannot be resolved on another device. Data URLs remain valid as
            // a compatibility fallback for older, local-only manifests.
            if (/^blob:/i.test(source) || typeof fetch !== 'function') continue;
            const url = /^user\/images\//i.test(source) ? '/' + source : source;
            try {
              const response = await fetch(url, { cache: 'no-cache' });
              if (!response.ok) continue;
              const recovered = await response.blob();
              if (recovered && typeof recovered.arrayBuffer === 'function') {
                const buf = await recovered.arrayBuffer();
                if (buf && buf.byteLength > 0) {
                  blob = new Blob([buf], { type: recovered.type || item?.mime || '' });
                  break;
                }
              }
            } catch (_) { /* try the next manifest URL */ }
          }
        }
        if (!blob || typeof blob.arrayBuffer !== 'function') throw new Error('找不到这张图片的可用原图，请重新导入。');
        // Applying an avatar is only valid from an existing editor target.
        // Never fall back to the active persona: an empty target must fail
        // safely instead of entering the native create-persona flow.
        const overwriteName = String(targetPersonaId || state?.ui?.editingPersonaId || '');
        if (!overwriteName) throw new Error('请先从已有的人设编辑页进入图库，再应用头像；图片已保留在图库中。');
        const personas = adapter.readNativePersonas?.() || [];
        if (personas.length && !personas.some(persona => String(persona?.id || '') === overwriteName)) throw new Error('找不到要应用头像的人设，请重新打开编辑页后再试。');
        // Gallery application always overwrites an existing persona avatar.
        // It must never fall through to the native “create persona” branch.
        const result = await adapter.uploadNativeAvatar(blob, { resizePrompt: true, overwriteName, createPersona: false });
        if (!result?.cancelled) {
          state.ui = { ...(state.ui || {}), tab: 'editor', selectedAssetId: '', editingPersonaId: overwriteName };
          app?.setLocalUi?.({ tab: 'editor', selectedAssetId: '', editingPersonaId: overwriteName });
          await refresh();
        }
        return result;
      },
      async createDraft(input = {}) {
        try { assistantAbortController?.abort(); } catch (_) {}
        const controller = new AbortController();
        assistantAbortController = controller;
        const target = activeTarget();
        const token = ++assistantGenerationToken;
        const snapshot = await adapter.contextSnapshot({ includeWorld: input?.includeWorld === true });
        const source = assistantContext(input, snapshot);
        const thread = activeAssistantThread(target);
        const aiInput = {
          ...input,
          useActivePreset: Boolean(input?.useActivePreset ?? state?.assistantUseActivePreset),
          templateId: String(input?.templateId || state?.assistantTemplateId || 'auto').trim() || 'auto',
          customTemplates: normalizeCustomTemplates(state?.assistantTemplates),
          vibeCatalog: normalizeVibeChips(state?.assistantVibeChips),
          vibeTags: Array.isArray(input?.vibeTags) ? input.vibeTags : [],
        };
        const result = await ai.generateDirections({ input: aiInput, target, state, context: source, history: thread.turns, thread, mode: 'propose', onStream: input?.onStream, signal: controller.signal });
        if (assistantAbortController === controller) assistantAbortController = null;
        const destination = responseDestination(target, thread);
        if (!generationIsCurrent(destination.target, token, destination.thread)) return { ...result, __yantaiStale: true };
        const refineSourceId = input?.refineCurrentPersona === true
          ? String(snapshot?.currentPersona?.id || resolved()?.persona?.id || '').trim()
          : '';
        appendAssistantTurn(destination.thread, input?.request || '', result, { refineSourceId });
        if (result?.draft) state.drafts = [{ ...result.draft, targetKey: targetKey(destination.target), target: { cardKey: destination.target.cardKey || 'no-card', legacyCardKey: destination.target.legacyCardKey || '', chatId: destination.target.chatId || 'no-chat' } }, ...state.drafts].slice(0, 20);
        await save({ syncGallery: false });
        return result;
      },
      async assistantChat(input = {}) {
        try { assistantAbortController?.abort(); } catch (_) {}
        const controller = new AbortController();
        assistantAbortController = controller;
        const target = activeTarget();
        const token = ++assistantGenerationToken;
        const snapshot = await adapter.contextSnapshot({ includeWorld: input?.includeWorld === true });
        const source = assistantContext(input, snapshot);
        const thread = activeAssistantThread(target);
        const fn = ai.continueChat || ai.chat || ai.generateChat;
        if (typeof fn !== 'function') throw new Error('当前版本尚未加载小助手对话接口，请刷新酒馆后重试。');
        const requestedMode = input?.mode || 'auto';
        const aiInput = {
          ...input,
          useActivePreset: Boolean(input?.useActivePreset ?? state?.assistantUseActivePreset),
          templateId: String(input?.templateId || state?.assistantTemplateId || 'auto').trim() || 'auto',
          customTemplates: normalizeCustomTemplates(state?.assistantTemplates),
          vibeCatalog: normalizeVibeChips(state?.assistantVibeChips),
          vibeTags: Array.isArray(input?.vibeTags) ? input.vibeTags : [],
        };
        const result = await fn({ input: aiInput, target, state, context: source, history: thread.turns, thread, mode: requestedMode, onStream: input?.onStream, signal: controller.signal });
        if (assistantAbortController === controller) assistantAbortController = null;
        const destination = responseDestination(target, thread);
        if (!generationIsCurrent(destination.target, token, destination.thread)) return { ...result, __yantaiStale: true };
        const refineSourceId = input?.refineCurrentPersona === true
          ? String(snapshot?.currentPersona?.id || resolved()?.persona?.id || '').trim()
          : '';
        appendAssistantTurn(destination.thread, input?.request || '', result, { refineSourceId });
        if (result?.draft) state.drafts = [{ ...result.draft, targetKey: targetKey(destination.target), target: { cardKey: destination.target.cardKey || 'no-card', legacyCardKey: destination.target.legacyCardKey || '', chatId: destination.target.chatId || 'no-chat' } }, ...state.drafts].slice(0, 20);
        await save({ syncGallery: false });
        return result;
      },
      async regenerateAssistantTurn(input = {}) {
        try { assistantAbortController?.abort(); } catch (_) {}
        const controller = new AbortController();
        assistantAbortController = controller;
        const target = activeTarget();
        const token = ++assistantGenerationToken;
        const thread = activeAssistantThread(target);
        const turns = Array.isArray(thread.turns) ? thread.turns : [];
        const wantedKey = String(input?.turnKey || '').trim();
        let idx = -1;
        if (wantedKey) {
          idx = turns.findIndex(turn => assistantTurnId(turn) === wantedKey || String(turn?.turnId || '') === wantedKey || String(turn?.at || '') === wantedKey);
        }
        if (idx < 0 && Number.isInteger(input?.turnIndex) && input.turnIndex >= 0 && input.turnIndex < turns.length) {
          idx = input.turnIndex;
        }
        if (idx < 0) throw new Error('找不到要重新生成的这一轮对话。');
        const targetTurn = turns[idx];
        const promptText = String(targetTurn?.user || '').trim();
        if (!promptText) throw new Error('这一轮没有对应的提问内容，无法重新生成。');

        const isLatest = idx === turns.length - 1;
        const priorHistory = turns.slice(0, idx);
        const snapshot = await adapter.contextSnapshot({ includeWorld: input?.includeWorld === true });
        const source = assistantContext(input, snapshot);
        const requestedMode = idx === 0 ? 'propose' : (targetTurn.mode === 'chat' || targetTurn.mode === 'explain' ? targetTurn.mode : 'auto');
        const aiInput = {
          ...input,
          request: promptText,
          useActivePreset: Boolean(input?.useActivePreset ?? state?.assistantUseActivePreset),
          templateId: String(input?.templateId || state?.assistantTemplateId || 'auto').trim() || 'auto',
          customTemplates: normalizeCustomTemplates(state?.assistantTemplates),
          vibeCatalog: normalizeVibeChips(state?.assistantVibeChips),
          vibeTags: Array.isArray(input?.vibeTags) ? input.vibeTags : [],
        };
        const result = idx === 0
          ? await ai.generateDirections({ input: aiInput, target, state, context: source, history: priorHistory, thread, mode: 'propose', onStream: input?.onStream, signal: controller.signal })
          : await (ai.continueChat || ai.chat || ai.generateChat)({ input: aiInput, target, state, context: source, history: priorHistory, thread, mode: requestedMode, onStream: input?.onStream, signal: controller.signal });
        if (assistantAbortController === controller) assistantAbortController = null;
        const destination = responseDestination(target, thread);
        if (!generationIsCurrent(destination.target, token, destination.thread)) return { ...result, __yantaiStale: true };
        const refineSourceId = input?.refineCurrentPersona === true
          ? String(snapshot?.currentPersona?.id || resolved()?.persona?.id || '').trim()
          : String(targetTurn?.refineSourceId || '').trim();
        if (isLatest) {
          replaceAssistantTurn(destination.thread, idx, promptText, result, { refineSourceId });
        } else {
          appendAssistantTurn(destination.thread, promptText, result, { refineSourceId });
        }
        if (result?.draft) state.drafts = [{ ...result.draft, targetKey: targetKey(destination.target), target: { cardKey: destination.target.cardKey || 'no-card', legacyCardKey: destination.target.legacyCardKey || '', chatId: destination.target.chatId || 'no-chat' } }, ...state.drafts].slice(0, 20);
        await save({ syncGallery: false });
        return { ...result, replacedInPlace: isLatest, thread: destination.thread };
      },
      async setAssistantUseActivePreset(enabled = false) {
        state.assistantUseActivePreset = Boolean(enabled);
        state.assistantUseActivePresetUpdatedAt = Date.now();
        await save({ syncGallery: false });
        return state.assistantUseActivePreset;
      },
      async rescueStreamedTurn({ request = '', reply = '', candidates = [], mode = 'propose', refineCurrentPersona = false, replaceTurnIndex = -1, replaceTurnKey = '' } = {}) {
        const cleanReq = String(request || '').trim();
        const cleanReply = String(reply || '').trim();
        const cleanCandidates = Array.isArray(candidates) ? candidates.filter(c => c && (c.persona || c.title || c.concept)) : [];
        if (!cleanReq || (!cleanReply && !cleanCandidates.length)) return { ok: false };
        const target = activeTarget();
        const thread = activeAssistantThread(target);
        const refineSourceId = refineCurrentPersona === true ? String(resolved()?.persona?.id || '').trim() : '';
        const turns = Array.isArray(thread.turns) ? thread.turns : [];
        let targetIdx = -1;
        if (replaceTurnKey) {
          targetIdx = turns.findIndex(t => assistantTurnId(t) === replaceTurnKey || String(t?.turnId || '') === replaceTurnKey || String(t?.at || '') === replaceTurnKey);
        }
        if (targetIdx < 0 && Number.isInteger(replaceTurnIndex) && replaceTurnIndex >= 0 && replaceTurnIndex < turns.length) {
          targetIdx = replaceTurnIndex;
        }
        if (targetIdx >= 0 && targetIdx === turns.length - 1) {
          replaceAssistantTurn(thread, targetIdx, cleanReq, { mode, reply: cleanReply, candidates: cleanCandidates }, { refineSourceId });
        } else {
          appendAssistantTurn(thread, cleanReq, { mode, reply: cleanReply, candidates: cleanCandidates }, { refineSourceId });
        }
        await save({ syncGallery: false });
        return { ok: true, candidates: cleanCandidates, thread };
      },
      async setAssistantTemplate(templateId = 'auto') {
        const cleanId = String(templateId || 'auto').trim() || 'auto';
        state.assistantTemplateId = cleanId;
        state.assistantTemplateUpdatedAt = Date.now();
        await save({ syncGallery: false });
        return cleanId;
      },
      async saveAssistantTemplate(draft = {}) {
        const name = String(draft?.name || '').trim().slice(0, 32);
        const skeleton = String(draft?.skeleton || '').trim().slice(0, 2600);
        const guide = String(draft?.guide || '').trim().slice(0, 600);
        if (!name) throw new Error('请先给自定义模板起一个名字。');
        if (!skeleton && !guide) throw new Error('请至少填写模板骨架或风格偏好说明。');
        const existing = normalizeCustomTemplates(state?.assistantTemplates);
        const id = String(draft?.id || '').trim() || `tpl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const entry = { id, name, skeleton, guide, updatedAt: Date.now() };
        const idx = existing.findIndex(item => item.id === id);
        if (idx >= 0) existing[idx] = entry;
        else existing.push(entry);
        state.assistantTemplates = existing.slice(0, 30);
        if (state.assistantTemplatesRemoved && typeof state.assistantTemplatesRemoved === 'object') {
          delete state.assistantTemplatesRemoved[id];
        }
        state.assistantTemplateId = id;
        state.assistantTemplateUpdatedAt = Date.now();
        await save({ syncGallery: false });
        return entry;
      },
      async deleteAssistantTemplate(templateId = '') {
        const cleanId = String(templateId || '').trim();
        if (!cleanId) return false;
        const existing = normalizeCustomTemplates(state?.assistantTemplates);
        state.assistantTemplates = existing.filter(item => item.id !== cleanId);
        state.assistantTemplatesRemoved = {
          ...(state.assistantTemplatesRemoved && typeof state.assistantTemplatesRemoved === 'object' ? state.assistantTemplatesRemoved : {}),
          [cleanId]: Date.now(),
        };
        if (state.assistantTemplateId === cleanId) {
          state.assistantTemplateId = 'auto';
          state.assistantTemplateUpdatedAt = Date.now();
        }
        await save({ syncGallery: false });
        return true;
      },
      async saveAssistantVibeChips(chips = null) {
        state.assistantVibeChips = Array.isArray(chips) ? normalizeVibeChips(chips) : null;
        state.assistantVibeChipsUpdatedAt = Date.now();
        await save({ syncGallery: false });
        return normalizeVibeChips(state.assistantVibeChips);
      },
      async cancelAssistantGeneration() {
        assistantGenerationToken += 1;
        try { assistantAbortController?.abort(); } catch (_) {}
        assistantAbortController = null;
      },
      async clearAssistantThread() {
        assistantGenerationToken += 1;
        try { assistantAbortController?.abort(); } catch (_) {}
        assistantAbortController = null;
        const thread = activeAssistantThread(activeTarget());
        thread.turns = [];
        delete thread.turnsRemoved;
        thread.updatedAt = Date.now();
        if (thread.id !== GLOBAL_ASSISTANT_THREAD_KEY && state.assistantThreads?.[GLOBAL_ASSISTANT_THREAD_KEY]) {
          state.assistantThreads[GLOBAL_ASSISTANT_THREAD_KEY].turns = [];
          delete state.assistantThreads[GLOBAL_ASSISTANT_THREAD_KEY].turnsRemoved;
          state.assistantThreads[GLOBAL_ASSISTANT_THREAD_KEY].updatedAt = Date.now();
        }
        localAssistantThreadKey = '';
        writeLocalAssistantThreadKey('');
        state.assistantGlobalClearedAt = Date.now();
        await save({ syncGallery: false });
        return activeAssistantThread(activeTarget());
      },
      async deleteAssistantTurn({ turnIndex = -1, turnKey = '' } = {}) {
        const thread = activeAssistantThread(activeTarget());
        const turns = Array.isArray(thread.turns) ? thread.turns : [];
        const wantedKey = String(turnKey || '').trim();
        let idx = -1;
        if (wantedKey) {
          idx = turns.findIndex(turn => assistantTurnId(turn) === wantedKey || String(turn?.turnId || '') === wantedKey || String(turn?.at || '') === wantedKey);
        }
        if (idx < 0 && Number.isInteger(turnIndex) && turnIndex >= 0 && turnIndex < turns.length) {
          idx = turnIndex;
        }
        if (idx < 0) return { ok: false, thread, suggestions: [] };
        const removed = turns[idx];
        const removedId = assistantTurnId(removed);
        const removedAt = Math.max(Date.now(), Number(removed?.at || 0) + 1);
        thread.turnsRemoved = { ...(thread.turnsRemoved && typeof thread.turnsRemoved === 'object' ? thread.turnsRemoved : {}), [removedId]: removedAt };
        thread.turns = turns.filter((_, i) => i !== idx);
        thread.updatedAt = removedAt;
        if (thread.id !== GLOBAL_ASSISTANT_THREAD_KEY && state.assistantThreads?.[GLOBAL_ASSISTANT_THREAD_KEY]) {
          const gThread = state.assistantThreads[GLOBAL_ASSISTANT_THREAD_KEY];
          if (Array.isArray(gThread.turns) && gThread.turns.some(item => assistantTurnId(item) === removedId)) {
            gThread.turns = gThread.turns.filter(item => assistantTurnId(item) !== removedId);
            gThread.turnsRemoved = { ...(gThread.turnsRemoved && typeof gThread.turnsRemoved === 'object' ? gThread.turnsRemoved : {}), [removedId]: removedAt };
            gThread.updatedAt = removedAt;
          }
        }
        await save({ syncGallery: false });
        const updatedThread = activeAssistantThread(activeTarget());
        const remaining = Array.isArray(updatedThread?.turns) ? updatedThread.turns : [];
        const latestWithProposals = [...remaining].reverse().find(item => Array.isArray(item?.proposals) && item.proposals.length);
        return {
          ok: true,
          removedId,
          thread: updatedThread,
          suggestions: latestWithProposals ? latestWithProposals.proposals.slice(0, 2) : [],
        };
      },
      async newAssistantThread() {
        assistantGenerationToken += 1;
        try { assistantAbortController?.abort(); } catch (_) {}
        assistantAbortController = null;
        const target = activeTarget();
        const key = assistantThreadKey(target) + '|new_' + Date.now().toString(36);
        localAssistantThreadKey = key;
        writeLocalAssistantThreadKey(localAssistantThreadKey);
        state.assistantThreads = state.assistantThreads && typeof state.assistantThreads === 'object' ? state.assistantThreads : {};
        state.assistantThreads[key] = { id: key, target: globalAssistantTarget(), createdAt: Date.now(), updatedAt: Date.now(), turns: [] };
        // An empty thread is a local navigation event. It is not written as a
        // shared active selector; the first actual turn is shared normally.
        await refresh();
        return { ...state.assistantThreads[key], activeThreadKey: key };
      },
      async reviseDraft(draftId, instruction, options = {}) {
        try { assistantAbortController?.abort(); } catch (_) {}
        const controller = new AbortController();
        assistantAbortController = controller;
        const target = activeTarget();
        const draft = state.drafts.find(item => item.id === draftId && (!item.targetKey || item.targetKey === targetKey(target)));
        if (!draft) return;
        const token = ++assistantGenerationToken;
        const thread = activeAssistantThread(target);
        const snapshot = await adapter.contextSnapshot({ includeWorld: false });
        const source = assistantContext({ includeCard: true }, snapshot);
        const result = await ai.reviseDraft({ draft, instruction, target, state, context: source, history: thread.turns, thread, mode: 'revision', onStream: options?.onStream, signal: controller.signal });
        if (assistantAbortController === controller) assistantAbortController = null;
        const destination = responseDestination(target, thread);
        if (!generationIsCurrent(destination.target, token, destination.thread)) return { ...result, __yantaiStale: true };
        appendAssistantTurn(destination.thread, instruction, result);
        if (result?.draft) { state.drafts = [{ ...result.draft, targetKey: targetKey(destination.target), target: { cardKey: destination.target.cardKey || 'no-card', legacyCardKey: destination.target.legacyCardKey || '', chatId: destination.target.chatId || 'no-chat' } }, ...state.drafts.filter(item => item.id !== draftId)].slice(0, 20); await save({ syncGallery: false }); }
        return result;
      },
      async importAssistantCandidate(candidate = {}, { activate = false, bindCard = false, inheritFromId = '' } = {}) {
        const description = String(candidate?.persona || candidate?.description || candidate?.concept || '').trim();
        if (!description) throw new Error('这份候选还没有可导入的完整人设正文。');
        const inferred = ai?.inferCandidateName?.(candidate, 0) || '';
        const rawName = String(candidate?.name || inferred || candidate?.title || '新角色人设').trim().slice(0, 48);
        const rawTitle = String(candidate?.title || '').trim();
        const note = rawTitle && rawTitle !== rawName ? rawTitle : 'Milo 人设方案';
        const cleanInheritId = String(inheritFromId || '').trim();
        const created = await adapter.createPersona?.({ name: rawName, title: note, description, sourceAvatarId: cleanInheritId });
        if (!created?.id) throw new Error('酒馆没有返回新建人设编号，请刷新人设面板后重试。');
        const snap = normalizePersonaSnapshot({ name: created.name || rawName, title: note, description }, Date.now());
        if (snap) {
          state.personaMeta = state.personaMeta && typeof state.personaMeta === 'object' ? state.personaMeta : {};
          const prev = state.personaMeta[created.id] && typeof state.personaMeta[created.id] === 'object' ? state.personaMeta[created.id] : {};
          const { deletedAt: _deletedAt, ...rest } = prev;
          const inheritedMeta = {};
          if (cleanInheritId && state.personaMeta[cleanInheritId] && typeof state.personaMeta[cleanInheritId] === 'object') {
            const srcMeta = state.personaMeta[cleanInheritId];
            if (srcMeta.groupId) inheritedMeta.groupId = srcMeta.groupId;
            if (Array.isArray(srcMeta.tags) && srcMeta.tags.length) inheritedMeta.tags = [...srcMeta.tags];
          }
          state.personaMeta[created.id] = { ...inheritedMeta, ...rest, snapshot: snap };
        }
        let activated = false;
        let boundCard = false;
        if (activate || bindCard) {
          activated = Boolean(await adapter.selectNativePersona?.(created.id));
        }
        if (bindCard) {
          await actions.setBinding('card', 'bind', created.id);
          boundCard = true;
        } else {
          await save({ syncGallery: false });
        }
        return { id: created.id, name: created.name || rawName, note, activated, boundCard };
      },
      async saveCandidate(draftId, candidate) {
        const draft = state.drafts.find(item => item.id === draftId);
        if (draft) { draft.acceptedCandidateId = candidate.id; draft.status = 'accepted'; }
        return actions.importAssistantCandidate(candidate, { activate: true });
      },
      state: () => state,
    };
    app.options.actions = actions;
    updateSettingsUi();
    const personaDeleted = async payload => {
      const deletedId = typeof payload === 'string'
        ? payload
        : payload?.avatarId ?? payload?.personaId ?? payload?.id ?? '';
      if (deletedId) {
        adapter?.markPersonaDeletedLocally?.(deletedId);
        adapter?.markAvatarFileRemoved?.(deletedId);
      }
      if (state.personaMeta && typeof state.personaMeta === 'object' && deletedId) {
        state.personaMeta[String(deletedId)] = { deletedAt: Date.now() };
      }
      if (state?.enabled === false) return;
      if (deletedId) await adapter?.flushNativeSettingsSave?.();
      await refresh();
      if (deletedId) await save({ syncGallery: false });
    };
    const onNativePersonaMutated = async payload => {
      const mutatedId = typeof payload === 'string'
        ? payload.trim()
        : String(payload?.avatarId ?? payload?.personaId ?? payload?.id ?? '').trim();
      const fallbackId = mutatedId || String(adapter?.readNativePersona?.()?.id || '').trim();
      adapter?.markPersonaModifiedLocally?.(fallbackId);
      if (state?.enabled === false) return;
      await refresh();
    };
    const onHostContextChanged = async () => {
      if (state?.enabled === false) return;
      await refresh();
    };
    const onHostReady = async () => {
      if (disposed) return;
      const localSettings = readLocalSettings();
      if (typeof localSettings.enabled === 'boolean') state.enabled = localSettings.enabled;
      if (state.enabled !== false) await adapter.installEntry();
      adapter.setNativePresentation?.(state.enabled !== false);
      installSettingsEntry();
      updateSettingsUi();
      await syncNativeDrawer();
      await refresh();
    };
    const bindHostEvents = () => {
      adapter.on('CHAT_CHANGED', onHostContextChanged);
      adapter.on('CHARACTER_CHANGED', onHostContextChanged);
      adapter.on('PERSONA_CHANGED', onHostContextChanged);
      adapter.on('PERSONA_UPDATED', onNativePersonaMutated);
      adapter.on('PERSONA_CREATED', onNativePersonaMutated);
      adapter.on('PERSONA_RENAMED', onNativePersonaMutated);
      adapter.on('PERSONA_DELETED', personaDeleted);
      adapter.on('APP_INITIALIZED', onHostReady);
      adapter.on('EXTENSION_SETTINGS_LOADED', onHostReady);
      adapter.on('SETTINGS_LOADED', onHostReady);
      adapter.on('APP_READY', onHostReady);
    };
    bindHostEvents();
    if (!resumeListenersCleanup && typeof globalThis.addEventListener === 'function') {
      const onResume = () => {
        if (state?.enabled === false || editMode || globalThis.document?.visibilityState === 'hidden') return;
        void syncNativePersonasOnResume({ preferServer: true });
      };
      globalThis.addEventListener('focus', onResume, { passive: true });
      globalThis.document?.addEventListener?.('visibilitychange', onResume, { passive: true });
      resumeListenersCleanup = () => {
        globalThis.removeEventListener('focus', onResume);
        globalThis.document?.removeEventListener?.('visibilitychange', onResume);
      };
    }
    if (state.enabled !== false) await adapter.installEntry();
    adapter.setNativePresentation?.(state.enabled !== false);
    installSettingsEntry();
    // Native drawers can be mounted lazily, especially on mobile and after a
    // theme reload. Keep a tiny, scoped observer so the takeover hook is not
    // lost when SillyTavern replaces the settings subtree.
    if (document.body && !observer && typeof MutationObserver === 'function') {
      document.body.dataset.yantaiPersonaObserver = 'true';
      const scheduleSync = () => {
        if (disposed || syncTimer) return;
        syncTimer = setTimeout(async () => {
          syncTimer = null;
          if (disposed) return;
          try {
            if (state.enabled !== false) await adapter.installEntry();
            else adapter.setNativePresentation?.(false);
            installSettingsEntry();
            await syncNativeDrawer();
          } catch (error) {
            console.error('[砚台·人设馆] drawer sync failed', error);
          }
        }, 30);
      };
      const scheduleAvatarListRefresh = () => {
        if (disposed || avatarListTimer || state?.enabled === false) return;
        avatarListTimer = setTimeout(() => {
          avatarListTimer = null;
          if (!disposed && state?.enabled !== false) void refresh();
        }, 80);
      };
      const hasPersonaNode = node => {
        if (!node || node.nodeType !== 1) return false;
        const element = /** @type {Element} */ (node);
        return Boolean(
          element.matches?.('#PersonaManagement, #persona-management-button, #persona-management-block, #user_avatar_block, #extensionsMenu, #extensions_settings, #extensions_settings2')
          || element.querySelector?.('#PersonaManagement, #persona-management-button, #persona-management-block, #user_avatar_block, #extensionsMenu, #extensions_settings, #extensions_settings2'),
        );
      };
      const attachPanelObserver = () => {
        const targets = [
          document.querySelector('#PersonaManagement'),
          document.querySelector('#persona-management-button'),
          document.querySelector('#persona-management-button .drawer-icon'),
        ].filter(Boolean);
        if (targets.length) {
          // The drawer open/close state lives on these small native containers.
          // Watching them directly avoids observing class/style churn across the
          // entire chat DOM (which used to run installEntry every few frames).
          panelObserver ||= new MutationObserver(() => scheduleSync());
          for (const target of targets) {
            if (panelObserverTargets.has(target)) continue;
            panelObserver.observe(target, { attributes: true, attributeFilter: ['class', 'hidden', 'style'] });
            panelObserverTargets.add(target);
          }
        }
        const avatarList = document.querySelector('#user_avatar_block');
        if (avatarList && !panelObserverTargets.has(avatarList)) {
          avatarListObserver ||= new MutationObserver(() => scheduleAvatarListRefresh());
          avatarListObserver.observe(avatarList, { childList: true });
          panelObserverTargets.add(avatarList);
        }
        const tweakerWidget = document.querySelector?.('.persona-tweaker-widget');
        if (tweakerWidget && !panelObserverTargets.has(tweakerWidget)) {
          panelObserver ||= new MutationObserver(() => scheduleExternalPersonaReconcile({ forceUiRender: true, followUpDelays: [80] }));
          panelObserver.observe(tweakerWidget, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled'] });
          panelObserverTargets.add(tweakerWidget);
        }
        const toggleButton = document.querySelector('#persona-management-button');
        if (toggleButton && !panelObserverTargets.has(toggleButton.querySelector?.('.drawer-toggle') || toggleButton)) {
          const clickTarget = toggleButton.querySelector?.('.drawer-toggle') || toggleButton;
          panelObserverTargets.add(clickTarget);
          clickTarget.addEventListener('click', () => {
            scheduleSync();
            // SillyTavern's doNavbarIconClick awaits a 200ms drawer close animation
            // before opening #PersonaManagement when switching from another drawer.
            // Schedule staggered follow-up checks across that window on mobile/TT.
            for (const delayMs of [120, 260, 450]) {
              setTimeout(scheduleSync, delayMs);
            }
          }, { passive: true });
        }
      };
      const hasExternalPersonaMutationNode = node => {
        if (!node || node.nodeType !== 1) return false;
        const element = /** @type {Element} */ (node);
        return Boolean(
          element.id === 'one_click_snapshot_persona_version_hint'
          || element.id === 'one_click_snapshot_persona_version_button'
          || element.id === 'ocs_persona_favorite'
          || element.classList?.contains?.('ocs-dialog')
          || element.classList?.contains?.('persona-tweaker-widget')
          || (element.tagName === 'DIALOG' && element.classList?.contains?.('popup'))
          || element.querySelector?.('#one_click_snapshot_persona_version_hint, #one_click_snapshot_persona_version_button, #ocs_persona_favorite, .persona-tweaker-widget'),
        );
      };
      // Keep the document observer to detect a lazy-mounted native drawer, but
      // only inspect added/removed nodes that could actually be the persona
      // panel or external persona version popups/indicators.
      observer = new MutationObserver(records => {
        attachPanelObserver();
        let needDrawerSync = false;
        let needExternalReconcile = false;
        for (const record of records) {
          for (const node of [...record.addedNodes, ...record.removedNodes]) {
            if (!needDrawerSync && hasPersonaNode(node)) needDrawerSync = true;
            if (!needExternalReconcile && hasExternalPersonaMutationNode(node)) needExternalReconcile = true;
          }
          if (needDrawerSync && needExternalReconcile) break;
        }
        if (needDrawerSync) scheduleSync();
        if (needExternalReconcile) {
          scheduleExternalPersonaReconcile({ forceUiRender: true, followUpDelays: [160, 480] });
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      attachPanelObserver();
      if (!externalEventCleanup && typeof globalThis.$ === 'function') {
        try {
          const $doc = globalThis.$(document);
          const onOcsSynced = (_evt, type) => {
            if (!type || type === 'persona') {
              scheduleExternalPersonaReconcile({ forceUiRender: false, followUpDelays: [120, 360] });
            }
          };
          $doc.on('oneClickSnapshotVersionAutoSynced.ytps', onOcsSynced);
          externalEventCleanup = () => {
            try { $doc.off('oneClickSnapshotVersionAutoSynced.ytps', onOcsSynced); } catch (_) {}
          };
        } catch (_) { /* ignore jQuery hook failures */ }
      }
    }
    // Mount and render immediately on frame 1 using synchronous host state so
    // TauriTavern users never see an unmounted or blank persona panel while
    // IndexedDB, optional server sync, or /api/settings/get are still pending.
    await syncNativeDrawer();
    await refresh();
    void adapter.preloadExternalTags?.().then(ext => {
      if (!disposed && ext && Object.keys(ext.byPersonaId || {}).length > 0) {
        void refresh();
      }
    }).catch(() => {});

    for (const delayMs of [350, 1200, 2800]) {
      const timer = setTimeout(async () => {
        if (disposed) return;
        try {
          bindHostEvents();
          installSettingsEntry();
          await syncNativeDrawer();
          if (state?.enabled !== false && (app?.state?.personas?.length || 0) === 0 && (adapter?.readNativePersonas?.()?.length || 0) > 0) {
            await refresh();
          }
        } catch (_) { /* ignore background boot check errors */ }
      }, delayMs);
      bootTimers.push(timer);
    }

    stateHydratedPromise = loadState();
    try {
      await stateHydratedPromise;
    } finally {
      stateHydratedPromise = null;
    }
    if (disposed) return;
    pendingGalleryNotice = state.gallery.some(item => /^image\//i.test(String(item?.mime || '')) && !item.remoteUrl);
    updateSettingsUi();
    await syncNativeDrawer();
    await refresh();
  }

  root.yantaiPersonaStudioOpen = open;
  root.yantaiPersonaStudioActivate = initialize;
  root.yantaiPersonaStudioUpdate = async () => { await initialize(); report('已加载 V' + VERSION); };
  root.yantaiPersonaStudioClean = async () => { await storage?.clear(); };
  try { await initialize(); } catch (error) { initialized = false; console.error('[砚台·人设馆]', error); report('加载失败：' + (error?.message || error), 'error'); }
})();
