import { ASSISTANT_VIBE_CHIPS, BUILTIN_PERSONA_TEMPLATES, extractJsonPreview, inferCandidateName, normalizeCustomTemplates, normalizeVibeChips, resolvePersonaTemplate } from './ai.js?v=1.2.16';
import { PERSONA_TAG_PALETTE, contrastTagTextColor, normalizePersonaTagList, normalizeTagColor } from './adapter.js?v=1.2.21';

const TABS = {
  current: { label: '当前', icon: 'fa-house' },
  library: { label: '人设档案', icon: 'fa-address-card' },
  create: { label: '新建', icon: 'fa-user-plus' },
  editor: { label: '编辑', icon: 'fa-pen-to-square' },
  // Keep the navigation label task-oriented. Milo's name is shown once the
  // assistant page is open, so the tab remains clear to first-time users.
  assistant: { label: '人设助手', icon: 'fa-wand-magic-sparkles' },
};
const UNCATEGORIZED_GROUP = '__uncategorized__';
const LOCAL_UI_STORAGE_KEY = 'yantai-persona-studio.ui.v1';
const DESKTOP_LAYOUT_STORAGE_KEY = 'yantai-persona-studio.desktop-layout.v1';
const DESKTOP_LAYOUT_MIN_VW = 1200;
const DESKTOP_DEFAULT_WIDTH = 430;
const DESKTOP_MIN_WIDTH = 340;
const DESKTOP_MAX_WIDTH = 680;
const DESKTOP_MIN_HEIGHT = 240;
const DESKTOP_MAX_HEIGHT = 3000;
const DESKTOP_FLOAT_MIN_TOP = 8;
const DESKTOP_EDGE_SNAP_PX = 28;
const NATIVE_PERSONA_CONTROL_IDS = new Set([
  'persona_rename_button',
  'sync_name_button',
  'persona_lore_button',
  'persona_set_image_button',
  'persona_duplicate_button',
  'persona_delete_button',
]);
function uiStorage() { try { return globalThis.sessionStorage || globalThis.localStorage; } catch (_) { return null; } }
function readLocalUi() {
  const fallback = { tab: 'current', gallerySheet: 'avatars', galleryThumbFit: 'smart', selectedAssetId: '', editingPersonaId: '', libraryGroup: 'all', libraryTags: [], libraryFoldSameName: true };
  try {
    const raw = uiStorage()?.getItem(LOCAL_UI_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    const merged = { ...fallback, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
    merged.libraryTags = normalizePersonaTagList(merged.libraryTags);
    merged.libraryFoldSameName = merged.libraryFoldSameName !== false;
    merged.galleryThumbFit = merged.galleryThumbFit === 'contain' ? 'contain' : 'smart';
    return merged;
  } catch (_) { return fallback; }
}
export function classifyGalleryThumbOrientation(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w <= 0 || h <= 0) return 'portrait';
  const ratio = w / h;
  if (ratio < 0.65) return 'tall';
  if (ratio <= 0.92) return 'portrait';
  if (ratio <= 1.15) return 'square';
  return 'landscape';
}
function writeLocalUi(value) {
  try { uiStorage()?.setItem(LOCAL_UI_STORAGE_KEY, JSON.stringify(value)); } catch (_) { /* private mode or quota */ }
}
function desktopStorage() { try { return globalThis.localStorage || globalThis.sessionStorage; } catch (_) { return null; } }
function clampDesktopNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
function normalizeDesktopLayout(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const mode = ['center', 'left', 'right', 'float'].includes(src.mode) ? src.mode : 'center';
  const pinned = mode !== 'center' && Boolean(src.pinned);
  const width = clampDesktopNum(src.width, DESKTOP_MIN_WIDTH, DESKTOP_MAX_WIDTH, DESKTOP_DEFAULT_WIDTH);
  const height = src.height !== null && src.height !== undefined && Number.isFinite(Number(src.height))
    ? clampDesktopNum(src.height, DESKTOP_MIN_HEIGHT, DESKTOP_MAX_HEIGHT, 560)
    : null;
  const left = src.left !== null && src.left !== undefined && Number.isFinite(Number(src.left))
    ? clampDesktopNum(src.left, 0, 10000, 16)
    : null;
  const top = src.top !== null && src.top !== undefined && Number.isFinite(Number(src.top))
    ? clampDesktopNum(src.top, 0, 10000, 56)
    : null;
  return { mode, pinned, width, height, left, top };
}
function readDesktopLayout() {
  try {
    const raw = desktopStorage()?.getItem(DESKTOP_LAYOUT_STORAGE_KEY);
    return normalizeDesktopLayout(raw ? JSON.parse(raw) : null);
  } catch (_) { return normalizeDesktopLayout(null); }
}
function writeDesktopLayout(value) {
  try { desktopStorage()?.setItem(DESKTOP_LAYOUT_STORAGE_KEY, JSON.stringify(normalizeDesktopLayout(value))); } catch (_) { /* ignore */ }
}
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (value, n = 180) => { const s = String(value ?? '').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
export function clusterSameNamePersonas(personas) {
  const list = Array.isArray(personas) ? personas : [];
  const buckets = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    const normName = String(p?.name || '').trim().toLocaleLowerCase();
    const key = normName ? `name:${normName}` : `empty:${String(p?.id || i)}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = [];
      buckets.set(key, bucket);
    }
    bucket.push(p);
  }
  const out = [];
  for (const bucket of buckets.values()) {
    for (const item of bucket) out.push(item);
  }
  return out;
}
export function groupSameNamePersonas(personas, personaMeta = {}) {
  const list = Array.isArray(personas) ? personas : [];
  const metaMap = personaMeta && typeof personaMeta === 'object' ? personaMeta : {};
  const buckets = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    const normName = String(p?.name || '').trim().toLocaleLowerCase();
    const key = normName ? `name:${normName}` : `empty:${String(p?.id || i)}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = [];
      buckets.set(key, bucket);
    }
    bucket.push(p);
  }
  const hasLocks = p => {
    const conns = Array.isArray(p?.connections || p?.raw?.connections) ? (p.connections || p.raw.connections) : [];
    return conns.length > 0;
  };
  const out = [];
  for (const [key, bucket] of buckets.entries()) {
    if (bucket.length <= 1) {
      const single = bucket[0];
      out.push({
        key,
        name: String(single?.name || ''),
        cover: single,
        variants: bucket,
        isFolder: false,
        hasCurrent: Boolean(single?.isCurrent),
      });
      continue;
    }
    const cover = bucket.find(p => Boolean(metaMap[String(p?.id || '')]?.variantCover))
      || bucket.find(p => Boolean(p?.isCurrent))
      || bucket.find(p => Boolean(p?.isDefault))
      || bucket.find(p => !hasLocks(p))
      || bucket[0];
    const ordered = [cover];
    for (const item of bucket) {
      if (item !== cover && item?.isCurrent) ordered.push(item);
    }
    for (const item of bucket) {
      if (item !== cover && !item?.isCurrent) ordered.push(item);
    }
    out.push({
      key,
      name: String(cover?.name || ''),
      cover,
      variants: ordered,
      isFolder: true,
      hasCurrent: ordered.some(v => Boolean(v?.isCurrent)),
    });
  }
  return out;
}
function galleryFileName(url) {
  let raw = String(url || '').trim();
  if (!raw || /^(?:data|blob):/i.test(raw)) return '';
  try {
    const parsed = new URL(raw, globalThis.location?.href || 'http://localhost/');
    const queryFile = parsed.searchParams.get('file');
    if (queryFile) return queryFile;
    raw = parsed.pathname || raw;
  } catch (_) { /* parse the path below */ }
  try { raw = decodeURIComponent(raw); } catch (_) { /* keep the original path */ }
  raw = raw.split(/[?#]/, 1)[0].replace(/\\/g, '/');
  const marker = raw.toLowerCase().lastIndexOf('/user avatars/');
  if (marker >= 0) raw = raw.slice(marker + '/user avatars/'.length);
  return raw.split('/').filter(Boolean).pop() || '';
}
function galleryFallbackUrl(url, type = 'persona') {
  if (!url || /\/thumbnail(?:\?|$)/i.test(String(url))) return '';
  if (type !== 'avatar' && !/\/User(?:%20|\s)Avatars\//i.test(String(url))) return '';
  const file = galleryFileName(url);
  if (!file) return '';
  const verMatch = String(url).match(/[?&]v=([^&#]+)/);
  const verSuffix = verMatch?.[1] ? '&v=' + encodeURIComponent(verMatch[1]) : '';
  return '/thumbnail?type=' + encodeURIComponent(type) + '&file=' + encodeURIComponent(file) + verSuffix;
}

class App {
  constructor(options = {}) {
    this.options = options;
    this.root = null;
    this.host = null;
    this.fileInput = null;
    this.visible = false;
    this.localUi = readLocalUi();
    this.desktopLayout = readDesktopLayout();
    this._desktopDrag = null;
    this._desktopResize = null;
    this._desktopCleanups = [];
    this._expandedVariantFolders = new Set();
    this._editorAutoSaveTimer = null;
    this._editorAutoSaveStatus = 'idle';
    this._editorAutoSaveInFlight = null;
    this.state = { activeTab: 'current', gallerySheet: 'avatars', galleryThumbFit: this.localUi.galleryThumbFit === 'contain' ? 'contain' : 'smart', selectedAssetId: '', renamingAssetId: '', renamingAssetDraft: '', editingPersonaId: '', libraryGroup: 'all', libraryTags: [], libraryFoldSameName: this.localUi.libraryFoldSameName !== false, personaGroups: [], personaTags: [], externalTags: { byPersonaId: {}, catalog: [] }, externalVersion: null, personaMeta: {}, personas: [], gallery: [], nativeGallery: [], drafts: [], assistantThreads: {}, assistantActiveThreadKey: '', assistantTemplateId: 'auto', assistantUseActivePreset: false, assistantTemplates: [], assistantVibeChips: null, assistantVibes: [], vibeManageOpen: false, vibeDraftLabel: '', vibeDraftHint: '', tplPanelOpen: false, tplHelpId: '', tplEditorOpen: false, tplEditorDraft: null, confirmDeleteTplId: '', current: {}, target: {}, aiBusy: false, aiStreaming: null, aiError: '', importedCandidates: {}, aiSessionFresh: false, query: '', assetQuery: '', aiPrompt: '', includeCard: true, includeWorld: false, includeChat: false, editorDraft: null, recentCreatedPersona: null };
  }
  getDesktopViewport() {
    const win = globalThis.window || globalThis;
    const vw = Number(win?.innerWidth || globalThis.document?.documentElement?.clientWidth || 0);
    const vh = Number(win?.innerHeight || globalThis.document?.documentElement?.clientHeight || 0);
    return { vw, vh, isDesktop: vw >= DESKTOP_LAYOUT_MIN_VW };
  }
  findPersonaDrawer() {
    return this.root?.closest?.('#PersonaManagement, .drawer-content') || globalThis.document?.querySelector?.('#PersonaManagement') || null;
  }
  readMinDrawerTopPx() {
    const win = globalThis.window || globalThis;
    const body = globalThis.document?.body;
    if (body && typeof win?.getComputedStyle === 'function') {
      try {
        const cs = win.getComputedStyle(body);
        const raw = String(cs.getPropertyValue('--stm-drawer-top') || cs.getPropertyValue('--topBarBlockSize') || '').trim();
        const parsed = Number.parseFloat(raw);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 240) return Math.max(8, Math.round(parsed) + 6);
      } catch (_) { /* ignore */ }
    }
    return 52;
  }
  readSideDockTopPx(side, panelWidth) {
    const { vw, isDesktop } = this.getDesktopViewport();
    const fullTop = this.readMinDrawerTopPx();
    const doc = globalThis.document;
    const win = globalThis.window || globalThis;
    if (!doc || !isDesktop) return fullTop;
    const selectors = ['.stm-topbar', '#top-settings-holder', '#top-bar'];
    let barRect = null;
    for (const sel of selectors) {
      const el = doc.querySelector?.(sel);
      if (!el || el.hidden || typeof el.getBoundingClientRect !== 'function') continue;
      if (typeof win?.getComputedStyle === 'function') {
        try {
          const cs = win.getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
        } catch (_) { /* ignore */ }
      }
      const r = el.getBoundingClientRect();
      if (r && r.width > 40 && r.height > 10 && r.height <= 140 && r.top <= 40) {
        barRect = r;
        break;
      }
    }
    if (!barRect) return 10;
    const dockLeft = side === 'left' ? 10 : Math.max(10, vw - panelWidth - 10);
    const dockRight = dockLeft + panelWidth;
    const overlapsTopBar = dockLeft < barRect.right + 6 && dockRight > barRect.left - 6;
    return overlapsTopBar ? fullTop : 10;
  }
  updateDesktopLayout(patch = {}) {
    const merged = normalizeDesktopLayout({ ...this.desktopLayout, ...patch });
    this.desktopLayout = merged;
    writeDesktopLayout(merged);
    this.applyDesktopLayout();
    this.syncDesktopBarState();
    this.syncDrawerListHeight(this.state.activeTab || 'current');
  }
  syncDesktopBarState() {
    if (!this.root) return;
    const { isDesktop } = this.getDesktopViewport();
    const layout = isDesktop ? this.desktopLayout : { mode: 'center', pinned: false };
    this.root.querySelectorAll?.('.ytps-desktop-mode-btn')?.forEach(btn => {
      const active = btn.dataset.mode === layout.mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    const pinBtn = this.root.querySelector?.('.ytps-desktop-pin-btn');
    if (pinBtn) {
      const pinned = Boolean(layout.pinned && layout.mode !== 'center');
      pinBtn.classList.toggle('is-active', pinned);
      pinBtn.setAttribute('aria-pressed', String(pinned));
      const tip = pinned
        ? '取消钉住（点击聊天区将自动收起）'
        : layout.mode === 'center'
          ? '停靠右侧并钉住常驻（点击聊天区打字不收起）'
          : '钉住常驻（点击聊天区打字时不自动收起）';
      pinBtn.title = tip;
      pinBtn.setAttribute('aria-label', tip);
    }
  }
  applyDesktopLayout() {
    const drawer = this.findPersonaDrawer();
    if (!drawer) return;
    const { vw, vh, isDesktop } = this.getDesktopViewport();
    const layout = this.desktopLayout || normalizeDesktopLayout(null);
    const icon = globalThis.document?.querySelector?.('#persona-management-button .drawer-icon');

    if (!isDesktop) {
      drawer.removeAttribute?.('data-ytps-desktop-layout');
      drawer.removeAttribute?.('data-ytps-pinned');
      drawer.removeAttribute?.('data-ytps-custom-height');
      if (drawer.dataset?.ytpsDragged === '1') {
        drawer.removeAttribute?.('data-dragged');
        delete drawer.dataset.ytpsDragged;
      }
      drawer.style?.removeProperty?.('--ytps-side-width');
      drawer.style?.removeProperty?.('--ytps-side-top');
      drawer.style?.removeProperty?.('--ytps-dock-height');
      drawer.style?.removeProperty?.('--ytps-float-left');
      drawer.style?.removeProperty?.('--ytps-float-top');
      if (drawer.dataset?.ytpsOwnedPin === '1') {
        drawer.classList?.remove?.('pinnedOpen');
        icon?.classList?.remove?.('drawerPinnedOpen');
        delete drawer.dataset.ytpsOwnedPin;
      }
      return;
    }

    const minTop = this.readMinDrawerTopPx();
    const applyCustomHeight = topAnchor => {
      if (layout.height != null) {
        const maxAllowedH = Math.max(DESKTOP_MIN_HEIGHT, Math.min(DESKTOP_MAX_HEIGHT, Math.round((vh || 960) - topAnchor - 10)));
        const height = clampDesktopNum(layout.height, DESKTOP_MIN_HEIGHT, maxAllowedH, DESKTOP_MIN_HEIGHT);
        drawer.setAttribute?.('data-ytps-custom-height', '1');
        drawer.style?.setProperty?.('--ytps-dock-height', `${height}px`);
      } else {
        drawer.removeAttribute?.('data-ytps-custom-height');
        drawer.style?.removeProperty?.('--ytps-dock-height');
      }
    };

    if (layout.mode === 'center') {
      drawer.removeAttribute?.('data-ytps-desktop-layout');
      drawer.removeAttribute?.('data-ytps-pinned');
      if (drawer.dataset?.ytpsDragged === '1') {
        drawer.removeAttribute?.('data-dragged');
        delete drawer.dataset.ytpsDragged;
      }
      drawer.style?.removeProperty?.('--ytps-side-width');
      drawer.style?.removeProperty?.('--ytps-side-top');
      drawer.style?.removeProperty?.('--ytps-float-left');
      drawer.style?.removeProperty?.('--ytps-float-top');
      applyCustomHeight(minTop);
      if (drawer.dataset?.ytpsOwnedPin === '1') {
        drawer.classList?.remove?.('pinnedOpen');
        icon?.classList?.remove?.('drawerPinnedOpen');
        delete drawer.dataset.ytpsOwnedPin;
      }
      return;
    }

    const maxAllowedW = Math.max(DESKTOP_MIN_WIDTH, Math.min(DESKTOP_MAX_WIDTH, Math.round(vw * 0.52)));
    const width = clampDesktopNum(layout.width, DESKTOP_MIN_WIDTH, maxAllowedW, DESKTOP_DEFAULT_WIDTH);
    drawer.setAttribute?.('data-ytps-desktop-layout', layout.mode);
    drawer.setAttribute?.('data-ytps-pinned', layout.pinned ? '1' : '0');
    drawer.style?.setProperty?.('--ytps-side-width', `${width}px`);

    if (layout.mode === 'float') {
      drawer.style?.removeProperty?.('--ytps-side-top');
      const maxLeft = Math.max(8, vw - width - 8);
      const clampedLeft = clampDesktopNum(layout.left ?? Math.max(12, vw - width - 12), 8, maxLeft, 12);
      const defaultFloatTop = this.readSideDockTopPx('right', width);
      const maxTop = Math.max(DESKTOP_FLOAT_MIN_TOP, vh - 180);
      const clampedTop = clampDesktopNum(layout.top ?? defaultFloatTop, DESKTOP_FLOAT_MIN_TOP, maxTop, defaultFloatTop);
      drawer.setAttribute?.('data-dragged', 'true');
      if (drawer.dataset) drawer.dataset.ytpsDragged = '1';
      drawer.style?.setProperty?.('--ytps-float-left', `${clampedLeft}px`);
      drawer.style?.setProperty?.('--ytps-float-top', `${clampedTop}px`);
      applyCustomHeight(clampedTop);
    } else {
      const sideTop = this.readSideDockTopPx(layout.mode, width);
      drawer.style?.setProperty?.('--ytps-side-top', `${sideTop}px`);
      if (drawer.dataset?.ytpsDragged === '1') {
        drawer.removeAttribute?.('data-dragged');
        delete drawer.dataset.ytpsDragged;
      }
      drawer.style?.removeProperty?.('--ytps-float-left');
      drawer.style?.removeProperty?.('--ytps-float-top');
      applyCustomHeight(sideTop);
    }

    if (layout.pinned) {
      drawer.classList?.add?.('pinnedOpen');
      icon?.classList?.add?.('drawerPinnedOpen');
      if (drawer.dataset) drawer.dataset.ytpsOwnedPin = '1';
    } else if (drawer.dataset?.ytpsOwnedPin === '1') {
      drawer.classList?.remove?.('pinnedOpen');
      icon?.classList?.remove?.('drawerPinnedOpen');
      delete drawer.dataset.ytpsOwnedPin;
    }
  }
  bindDesktopWindowEvents() {
    if (this._desktopCleanups.length > 0 || typeof document === 'undefined') return;
    const win = globalThis.window || globalThis;
    const onPointerMove = event => {
      const drawer = this.findPersonaDrawer();
      if (!drawer) return;
      if (this._desktopDrag) {
        const dx = Number(event.clientX || 0) - this._desktopDrag.startX;
        const dy = Number(event.clientY || 0) - this._desktopDrag.startY;
        if (!this._desktopDrag.moved && Math.hypot(dx, dy) < 5) return;
        if (!this._desktopDrag.moved) {
          this._desktopDrag.moved = true;
          drawer.classList?.add?.('is-ytps-dragging');
          drawer.setAttribute('data-ytps-desktop-layout', 'float');
          drawer.setAttribute('data-dragged', 'true');
          drawer.dataset.ytpsDragged = '1';
          drawer.style.setProperty('--ytps-side-width', `${this._desktopDrag.width}px`);
        }
        const { vw, vh } = this.getDesktopViewport();
        const nextLeft = clampDesktopNum(this._desktopDrag.originLeft + dx, 8, Math.max(8, vw - this._desktopDrag.width - 8), 12);
        const nextTop = clampDesktopNum(this._desktopDrag.originTop + dy, DESKTOP_FLOAT_MIN_TOP, Math.max(DESKTOP_FLOAT_MIN_TOP, vh - 160), DESKTOP_FLOAT_MIN_TOP);
        this._desktopDrag.lastLeft = nextLeft;
        this._desktopDrag.lastTop = nextTop;
        drawer.style.setProperty('--ytps-float-left', `${nextLeft}px`);
        drawer.style.setProperty('--ytps-float-top', `${nextTop}px`);
        return;
      }
      if (this._desktopResize) {
        const { vw, vh } = this.getDesktopViewport();
        if (this._desktopResize.changesWidth) {
          const dx = Number(event.clientX || 0) - this._desktopResize.startX;
          const maxAllowed = Math.max(DESKTOP_MIN_WIDTH, Math.min(DESKTOP_MAX_WIDTH, Math.round(vw * 0.56)));
          if (this._desktopResize.edge === 'right' || this._desktopResize.edge === 'bottom-right') {
            const nextW = clampDesktopNum(this._desktopResize.startWidth + dx, DESKTOP_MIN_WIDTH, maxAllowed, DESKTOP_DEFAULT_WIDTH);
            this._desktopResize.lastWidth = nextW;
            drawer.style.setProperty('--ytps-side-width', `${nextW}px`);
          } else {
            const nextW = clampDesktopNum(this._desktopResize.startWidth - dx, DESKTOP_MIN_WIDTH, maxAllowed, DESKTOP_DEFAULT_WIDTH);
            this._desktopResize.lastWidth = nextW;
            drawer.style.setProperty('--ytps-side-width', `${nextW}px`);
            if (this._desktopResize.mode === 'float') {
              const deltaW = nextW - this._desktopResize.startWidth;
              const nextLeft = clampDesktopNum(this._desktopResize.startLeft - deltaW, 8, Math.max(8, vw - nextW - 8), 12);
              this._desktopResize.lastLeft = nextLeft;
              drawer.style.setProperty('--ytps-float-left', `${nextLeft}px`);
            }
          }
        }
        if (this._desktopResize.changesHeight) {
          const dy = Number(event.clientY || 0) - this._desktopResize.startY;
          const maxAllowedH = Math.max(DESKTOP_MIN_HEIGHT, Math.min(DESKTOP_MAX_HEIGHT, Math.round((vh || 960) - this._desktopResize.startTop - 10)));
          const nextH = clampDesktopNum(this._desktopResize.startHeight + dy, DESKTOP_MIN_HEIGHT, maxAllowedH, this._desktopResize.startHeight);
          this._desktopResize.lastHeight = nextH;
          drawer.setAttribute?.('data-ytps-custom-height', '1');
          drawer.style.setProperty('--ytps-dock-height', `${nextH}px`);
        }
      }
    };
    const onPointerUp = () => {
      const drawer = this.findPersonaDrawer();
      if (this._desktopDrag) {
        const fin = this._desktopDrag;
        this._desktopDrag = null;
        drawer?.classList?.remove?.('is-ytps-dragging');
        if (fin.moved) {
          const { vw } = this.getDesktopViewport();
          if (fin.lastLeft <= DESKTOP_EDGE_SNAP_PX) {
            this.updateDesktopLayout({ mode: 'left', width: fin.width, left: null, top: null });
          } else if (vw > 0 && vw - (fin.lastLeft + fin.width) <= DESKTOP_EDGE_SNAP_PX) {
            this.updateDesktopLayout({ mode: 'right', width: fin.width, left: null, top: null });
          } else {
            this.updateDesktopLayout({ mode: 'float', width: fin.width, left: fin.lastLeft, top: fin.lastTop });
          }
        }
        return;
      }
      if (this._desktopResize) {
        const fin = this._desktopResize;
        this._desktopResize = null;
        drawer?.classList?.remove?.('is-ytps-resizing');
        const patch = {};
        if (fin.changesWidth) {
          patch.width = fin.lastWidth;
          if (fin.mode === 'float') patch.left = fin.lastLeft;
        }
        if (fin.changesHeight) {
          patch.height = fin.lastHeight;
        }
        this.updateDesktopLayout(patch);
      }
    };
    const onResize = () => { this.applyDesktopLayout(); this.syncDesktopBarState(); };
    document.addEventListener('pointermove', onPointerMove, true);
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('pointercancel', onPointerUp, true);
    win?.addEventListener?.('resize', onResize, { passive: true });
    this._desktopCleanups.push(
      () => document.removeEventListener('pointermove', onPointerMove, true),
      () => document.removeEventListener('pointerup', onPointerUp, true),
      () => document.removeEventListener('pointercancel', onPointerUp, true),
      () => win?.removeEventListener?.('resize', onResize),
    );
  }
  onPointerDown(event) {
    if (event.button !== undefined && event.button !== 0) return;
    const { isDesktop } = this.getDesktopViewport();
    if (!isDesktop) return;
    const drawer = this.findPersonaDrawer();
    if (!drawer) return;
    const resizeEl = event.target?.closest?.('.ytps-resize-handle');
    if (resizeEl) {
      const rawEdge = String(resizeEl.dataset?.edge || 'right');
      const edge = ['left', 'right', 'bottom', 'bottom-left', 'bottom-right'].includes(rawEdge) ? rawEdge : 'right';
      const changesWidth = edge === 'left' || edge === 'right' || edge === 'bottom-left' || edge === 'bottom-right';
      const changesHeight = edge === 'bottom' || edge === 'bottom-left' || edge === 'bottom-right';
      if (this.desktopLayout.mode === 'center' && changesWidth) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      const rect = typeof drawer.getBoundingClientRect === 'function'
        ? drawer.getBoundingClientRect()
        : { left: 12, top: this.readMinDrawerTopPx(), width: this.desktopLayout.width, height: this.desktopLayout.height || 560 };
      const startHeight = Math.max(DESKTOP_MIN_HEIGHT, Math.round(Number(rect.height) || this.desktopLayout.height || 560));
      const startTop = Math.max(8, Math.round(Number(rect.top) || this.readMinDrawerTopPx()));
      this._desktopResize = {
        edge,
        changesWidth,
        changesHeight,
        startX: Number(event.clientX || 0),
        startY: Number(event.clientY || 0),
        startWidth: this.desktopLayout.width,
        startHeight,
        startLeft: Number(rect.left || 0),
        startTop,
        mode: this.desktopLayout.mode,
        lastWidth: this.desktopLayout.width,
        lastHeight: startHeight,
        lastLeft: Number(rect.left || 0),
      };
      drawer.classList?.add?.('is-ytps-resizing');
      return;
    }
    const dragZone = event.target?.closest?.('.ytps-desktop-drag');
    if (dragZone) {
      const rect = typeof drawer.getBoundingClientRect === 'function' ? drawer.getBoundingClientRect() : { left: 12, top: 56, width: this.desktopLayout.width };
      const startW = this.desktopLayout.mode === 'center'
        ? clampDesktopNum(rect.width || this.desktopLayout.width, DESKTOP_MIN_WIDTH, DESKTOP_MAX_WIDTH, DESKTOP_DEFAULT_WIDTH)
        : this.desktopLayout.width;
      this._desktopDrag = {
        startX: Number(event.clientX || 0),
        startY: Number(event.clientY || 0),
        originLeft: Number(rect.left || 0),
        originTop: Number(rect.top || this.readMinDrawerTopPx()),
        width: startW,
        moved: false,
        lastLeft: Number(rect.left || 0),
        lastTop: Number(rect.top || 0),
      };
    }
  }
  setLocalUi(patch = {}) {
    this.localUi = { ...this.localUi, ...patch };
    writeLocalUi(this.localUi);
    this.state = { ...this.state, ...this.localUi };
    return this.localUi;
  }
  currentTargetKey(target = this.state.target || {}) {
    const clean = value => String(value ?? '').trim().replace(/[|\s]+/g, '_') || 'none';
    return [clean(target.cardKey || target.cardFingerprint || 'no-card'), clean(target.chatId || target.chatKey || 'no-chat')].join('|');
  }
  threadMatchesCurrentTarget(thread) {
    if (!thread || typeof thread !== 'object') return false;
    const record = thread.target && typeof thread.target === 'object' ? thread.target : thread;
    // The Milo base thread is intentionally portable across role cards and
    // chats. Keep it visible when the user moves between cards on either
    // device; card-scoped legacy threads still use the strict match below.
    if (record.scope === 'global' || record.cardKey === '*' || record.chatId === '*') return true;
    const cards = [record.cardKey, record.cardFingerprint, record.legacyCardKey].map(value => String(value ?? '').trim()).filter(Boolean);
    const target = this.state.target || {};
    const wantedCards = [target.cardKey, target.cardFingerprint, target.legacyCardKey].map(value => String(value ?? '').trim()).filter(Boolean);
    const chat = String(record.chatId || record.chatKey || '').trim();
    const wantedChat = String(target.chatId || target.chatKey || '').trim();
    // A card can briefly identify itself by content fingerprint before its
    // avatar id is available. Keep the same thread visible across that
    // transition while retaining strict chat isolation.
    return Boolean(cards.length && wantedCards.length && chat && wantedChat
      && chat === wantedChat && cards.some(card => wantedCards.includes(card)));
  }
  mount() {
    const host = this.options.adapter?.findNativePersonaPanel?.()
      || [...document.querySelectorAll('#persona-management-block')].find(item => item.offsetParent !== null)
      || document.querySelector('#persona-management-block');
    if (!host) return null;
    if (this.root && this.root.isConnected && this.host === host && host.contains(this.root)) return this;
    this.host = host;
    if (!this.root) {
      this.root = document.createElement('section');
      this.root.id = 'yt-persona-native-workspace';
      this.root.setAttribute('aria-label', '砚台人设馆');
      this.root.addEventListener('click', event => this.onClick(event));
      this.root.addEventListener('pointerdown', event => this.onPointerDown(event));
      this.root.addEventListener('dblclick', event => {
        if (event.target?.closest?.('.ytps-desktop-drag')) {
          this.updateDesktopLayout({ mode: this.desktopLayout.mode === 'center' ? 'right' : 'center', left: null, top: null });
          return;
        }
        const handle = event.target?.closest?.('.ytps-resize-handle');
        if (handle) {
          const edge = String(handle.dataset?.edge || '');
          if (edge === 'bottom') {
            this.updateDesktopLayout({ height: null });
          } else if (edge === 'bottom-left' || edge === 'bottom-right') {
            this.updateDesktopLayout({ width: DESKTOP_DEFAULT_WIDTH, height: null });
          } else {
            this.updateDesktopLayout({ width: DESKTOP_DEFAULT_WIDTH });
          }
        }
      });
      this.root.addEventListener('input', event => this.onInput(event));
      this.root.addEventListener('change', event => this.onChange(event));
      this.root.addEventListener('keydown', event => this.onKeyDown(event));
      this.root.addEventListener('error', event => {
        const image = event.target;
        if (image?.tagName !== 'IMG' || image.dataset.ytpsFallbackTried !== undefined) return;
        const fallback = image.dataset.fallbackSrc;
        if (!fallback || image.src === fallback) return;
        image.dataset.ytpsFallbackTried = '1';
        image.src = fallback;
      }, true);
      this.root.addEventListener('load', event => {
        this.applyGalleryThumbOrientation(event.target);
      }, true);
      this.root.addEventListener('dragover', event => { const z = event.target.closest('.ytps-dropzone'); if (z) { event.preventDefault(); event.stopPropagation(); z.classList.add('is-dragging'); } });
      this.root.addEventListener('dragleave', event => { const z = event.target.closest('.ytps-dropzone'); if (z) { event.stopPropagation(); z.classList.remove('is-dragging'); } });
      this.root.addEventListener('drop', event => { const z = event.target.closest('.ytps-dropzone'); if (!z) return; event.preventDefault(); event.stopPropagation(); z.classList.remove('is-dragging'); this.importFiles(event.dataTransfer?.files); });
    }
    this.host.prepend(this.root);
    this.bindDesktopWindowEvents();
    this.applyDesktopLayout();
    return this;
  }
  open() { if (!this.mount()) return null; this.visible = true; this.render(); return this; }
  close() {
    void this.flushEditorAutoSave({ silent: true, clearDraft: false });
    this.closePersonaPreview();
    this.visible = false;
    if (this.root && !this.root.hidden) this.root.hidden = true;
    return this;
  }
  dispose() {
    this.clearEditorAutoSaveTimer();
    this.closePersonaPreview();
    this._desktopDrag = null;
    this._desktopResize = null;
    while (this._desktopCleanups.length) {
      try { this._desktopCleanups.pop()?.(); } catch (_) { /* ignore */ }
    }
    const drawer = this.findPersonaDrawer();
    if (drawer) {
      drawer.removeAttribute?.('data-ytps-desktop-layout');
      drawer.removeAttribute?.('data-ytps-pinned');
      drawer.removeAttribute?.('data-ytps-custom-height');
      drawer.classList?.remove?.('is-ytps-dragging', 'is-ytps-resizing');
      drawer.style?.removeProperty?.('--ytps-side-width');
      drawer.style?.removeProperty?.('--ytps-side-top');
      drawer.style?.removeProperty?.('--ytps-dock-height');
      drawer.style?.removeProperty?.('--ytps-float-left');
      drawer.style?.removeProperty?.('--ytps-float-top');
    }
    this.fileInput?.remove?.();
    this.root?.remove?.();
    this.fileInput = null;
    this.visible = false;
    this.root = null;
    this.host = null;
    return this;
  }
  update(data = {}) {
    const s = data.state || {};
    const local = this.localUi || readLocalUi();
    this.localUi = local;
    const personas = data.personas || [];
    const editingPersonaId = local.editingPersonaId && personas.length && !personas.some(item => String(item?.id || '') === String(local.editingPersonaId)) ? '' : local.editingPersonaId;
    if (editingPersonaId !== local.editingPersonaId) this.setLocalUi({ editingPersonaId });
    this.state = {
      ...this.state, ...data, ...s,
      activeTab: local.tab || 'current',
      gallerySheet: local.gallerySheet === 'cards' ? 'cards' : 'avatars',
      galleryThumbFit: local.galleryThumbFit === 'contain' ? 'contain' : 'smart',
      selectedAssetId: local.selectedAssetId || '',
      editingPersonaId,
      libraryGroup: local.libraryGroup || 'all',
      libraryTags: normalizePersonaTagList(local.libraryTags),
      personaGroups: Array.isArray(s.personaGroups || data.personaGroups) ? (s.personaGroups || data.personaGroups) : this.state.personaGroups || [],
      personaTags: Array.isArray(s.personaTags || data.personaTags) ? (s.personaTags || data.personaTags) : this.state.personaTags || [],
      externalTags: data.externalTags && typeof data.externalTags === 'object' ? data.externalTags : (this.state.externalTags || { byPersonaId: {}, catalog: [] }),
      externalVersion: data.externalVersion !== undefined ? (data.externalVersion || null) : (this.state.externalVersion || null),
      personaMeta: s.personaMeta || data.personaMeta || this.state.personaMeta || {},
      personas,
      gallery: s.gallery || [],
      nativeGallery: data.nativeGallery || [],
      drafts: s.drafts || [],
      assistantThreads: s.assistantThreads || data.assistantThreads || this.state.assistantThreads || {},
      assistantActiveThreadKey: s.assistantActiveThreadKey || data.assistantActiveThreadKey || this.state.assistantActiveThreadKey || '',
      assistantTemplateId: String(s.assistantTemplateId || data.assistantTemplateId || this.state.assistantTemplateId || 'auto').trim() || 'auto',
      assistantUseActivePreset: s.assistantUseActivePreset !== undefined
        ? Boolean(s.assistantUseActivePreset)
        : (data.assistantUseActivePreset !== undefined ? Boolean(data.assistantUseActivePreset) : Boolean(this.state.assistantUseActivePreset)),
      assistantTemplates: normalizeCustomTemplates(s.assistantTemplates || data.assistantTemplates || this.state.assistantTemplates || []),
      assistantVibeChips: Array.isArray(s.assistantVibeChips)
        ? normalizeVibeChips(s.assistantVibeChips)
        : (Array.isArray(data.assistantVibeChips) ? normalizeVibeChips(data.assistantVibeChips) : (Array.isArray(this.state.assistantVibeChips) ? this.state.assistantVibeChips : null)),
      current: data.current || s.current || {},
      target: data.target || s.target || {},
    };
    if (!this.state.suggestions?.length && !this.state.aiSessionFresh) this.state.suggestions = this.state.drafts[0]?.candidates || [];
    if (this.root) {
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      const activeInRoot = Boolean(activeEl && this.root.contains?.(activeEl));
      const activeField = activeInRoot ? String(activeEl.dataset?.field || '') : '';
      const tab = this.state.activeTab || 'current';
      if (
        this._renderedTab === tab
        && ((activeField === 'query' && tab === 'library') || (activeField === 'assetQuery' && tab === 'gallery'))
        && this.patchSearchResults(activeField)
      ) {
        return this;
      }
      // 后台刷新（外部人设扩展事件、头像列表变动或焦点恢复）绝不销毁正在编辑的表单输入框，
      // 彻底防止手机端编辑人设描述时整块重绘导致闪屏、滚位回跳或软键盘中断。
      const isLiveTextEdit = Boolean(
        activeInRoot
        && this._renderedTab === tab
        && (
          ['editorName', 'editorNote', 'editorDescription', 'editorLorebook', 'editorTagInput', 'tplDraftName', 'tplDraftGuide', 'tplDraftSkeleton', 'aiPrompt', 'renamingAssetDraft'].includes(activeField)
          || ((tab === 'editor' || tab === 'create') && ['INPUT', 'TEXTAREA'].includes(String(activeEl?.tagName || '').toUpperCase()))
        ),
      );
      if (isLiveTextEdit) {
        return this;
      }
      this.render();
    }
    return this;
  }
  clearEditorDraftForPersona(id) {
    const wanted = String(id || '').trim();
    if (!wanted) return;
    if (this.state.editorDraft && String(this.state.editorDraft.id || '').trim() === wanted) {
      this.state.editorDraft = null;
    }
  }
  call(name, ...args) { const fn = this.options.actions?.[name]; if (typeof fn !== 'function') return Promise.resolve(); try { return Promise.resolve(fn(...args)); } catch (error) { this.options.report?.(error.message || String(error), 'error'); return Promise.reject(error); } }
  sourceLabel(scope) { return ({ session: '未绑定', chat: '当前存档', card: '当前角色卡', global: '当前默认', none: '未绑定' }[scope] || '未绑定'); }
  discoverExternalPersonaTools() {
    this._externalToolEls = new Map();
    if (typeof document === 'undefined') return [];
    const block = this.host || document.querySelector?.('#persona-management-block');
    const containers = block?.querySelectorAll
      ? [...block.querySelectorAll('.persona_controls_buttons_block')]
      : [...(document.querySelectorAll?.('.persona_controls_buttons_block') || [])];
    const found = [];
    const seen = new Set();
    let seq = 0;
    for (const box of containers) {
      if (!box || this.root?.contains?.(box)) continue;
      const children = box.children ? [...box.children] : [];
      for (const node of children) {
        if (!node || this.root?.contains?.(node)) continue;
        const id = String(node.id || '').trim();
        if (id && (NATIVE_PERSONA_CONTROL_IDS.has(id) || id.startsWith('ytps-') || id.startsWith('yt-persona-'))) continue;
        if (node.classList?.contains?.('displayNone') || node.style?.display === 'none' || node.hidden) continue;
        const tag = String(node.tagName || '').toUpperCase();
        const isInteractive = tag === 'BUTTON' || tag === 'A'
          || node.classList?.contains?.('menu_button')
          || node.classList?.contains?.('interactable')
          || node.getAttribute?.('role') === 'button'
          || Boolean(id);
        if (!isInteractive) continue;
        const key = id || ('ext_tool_' + (++seq));
        if (seen.has(key)) continue;
        seen.add(key);
        const rawTitle = String(node.getAttribute?.('title') || node.getAttribute?.('aria-label') || node.textContent || id || '第三方插件').replace(/\s+/g, ' ').trim();
        const label = short(rawTitle.replace(/\s*[（(].*$/, '').trim() || rawTitle, 14);
        const clsList = String(node.className || '').split(/\s+/).filter(Boolean);
        const faStyle = clsList.find(c => c === 'fa-solid' || c === 'fa-regular' || c === 'fa-brands' || c === 'fas' || c === 'far' || c === 'fab') || '';
        const faIcon = clsList.find(c => /^fa-[a-z0-9-]+$/i.test(c) && !['fa-solid', 'fa-regular', 'fa-brands', 'fa-fw', 'fa-lg', 'fa-sm', 'fa-xs', 'fa-2x', 'fa-spin'].includes(c)) || '';
        const innerIcon = !faIcon && node.querySelector ? node.querySelector('i[class*="fa-"]') : null;
        const iconClass = faIcon
          ? ((faStyle || 'fa-solid') + ' ' + faIcon)
          : (innerIcon?.className ? String(innerIcon.className) : 'fa-solid fa-puzzle-piece');
        const isActive = Boolean(
          node.classList?.contains?.('ocs-persona-fav-on')
          || node.classList?.contains?.('active')
          || node.classList?.contains?.('selected')
          || node.getAttribute?.('aria-pressed') === 'true',
        );
        this._externalToolEls.set(key, node);
        found.push({ key, id, title: rawTitle, label, iconClass, isActive, disabled: Boolean(node.disabled) });
      }
    }
    // 透传 PersonaTweaker（设定微调）等挂载在 #persona_description 下方的第三方微调挂件，
    // 仅在检测到真实挂件时展示入口与实时补丁计数，未安装该脚本的用户零界面变化。
    const tweakerWidgets = [
      ...(block?.querySelectorAll?.('.persona-tweaker-widget') || []),
      ...(document.querySelectorAll?.('.persona-tweaker-widget') || []),
    ];
    for (const widget of tweakerWidgets) {
      if (!widget || this.root?.contains?.(widget)) continue;
      const trigger = widget.querySelector?.('input.menu_button, button.menu_button, input[type="submit"], input[type="button"], button');
      if (!trigger) continue;
      const key = 'persona_tweaker_widget';
      if (seen.has(key)) continue;
      seen.add(key);
      const summaryText = String(widget.querySelector?.('small')?.textContent || '').replace(/\s+/g, ' ').trim();
      let totalPatches = 0;
      for (const match of summaryText.matchAll(/(\d+)\s*条/g)) {
        totalPatches += Number(match[1]) || 0;
      }
      const isDisabled = Boolean(
        trigger.disabled === true
        || (typeof trigger.hasAttribute === 'function' && trigger.hasAttribute('disabled')),
      );
      const label = totalPatches > 0 ? ('设定微调 · ' + totalPatches) : '设定微调';
      const title = summaryText
        ? ('设定微调（' + summaryText + '）')
        : '设定微调（管理当前角色/聊天的人设微调补丁）';
      this._externalToolEls.set(key, trigger);
      found.push({
        key,
        id: String(trigger.id || ''),
        title,
        label,
        iconClass: 'fa-solid fa-sliders',
        isActive: totalPatches > 0,
        disabled: isDisabled,
      });
    }
    return found;
  }
  render() {
    if (!this.root) return;
    const tab = this.state.activeTab || 'current';
    const keepScroll = this._renderedTab === tab && !this._resetListScrollOnNextRender;
    this._resetListScrollOnNextRender = false;
    const prevListScrollTop = keepScroll ? Number(this.root.querySelector?.('.ytps-persona-list')?.scrollTop || 0) : 0;
    const prevGalleryScrollTop = keepScroll ? Number(this.root.querySelector?.('.ytps-gallery-grid')?.scrollTop || 0) : 0;
    const prevBodyScrollTop = keepScroll ? Number(this.root.querySelector?.('.ytps-body')?.scrollTop || 0) : 0;
    const drawerEl = keepScroll ? (this.findPersonaDrawer?.() || this.root.closest?.('#PersonaManagement, .drawer-content')) : null;
    const prevDrawerScrollTop = keepScroll ? Number(drawerEl?.scrollTop || 0) : 0;
    const externalTools = this.discoverExternalPersonaTools();
    const extBarHtml = externalTools.length > 0
      ? '<div class="ytps-ext-tools" role="group" aria-label="第三方人设插件入口">' + externalTools.map(tool => '<button type="button" class="ytps-ext-tool-btn' + (tool.isActive ? ' is-active' : '') + (tool.disabled ? ' is-disabled' : '') + '" data-action="trigger-external-tool" data-ext-key="' + esc(tool.key) + '" title="' + esc(tool.title) + '"' + (tool.isActive ? ' aria-pressed="true"' : '') + '><i class="' + esc(tool.iconClass) + '" aria-hidden="true"></i><span>' + esc(tool.label) + '</span></button>').join('') + '</div>'
      : '';
    const desktopMode = this.desktopLayout?.mode || 'center';
    const desktopPinned = Boolean(this.desktopLayout?.pinned && desktopMode !== 'center');
    const desktopBarHtml =
      '<div class="ytps-desktop-bar">' +
      '<div class="ytps-desktop-drag" title="按住拖动可自由挪动位置，拖到左右边缘自动贴边停靠（双击切换靠右/居中）"><i class="fa-solid fa-grip-vertical" aria-hidden="true"></i><span>人设馆</span></div>' +
      '<div class="ytps-desktop-tools">' +
      '<div class="ytps-desktop-mode-seg" role="group" aria-label="桌面停靠位置">' +
      '<button type="button" class="ytps-desktop-mode-btn' + (desktopMode === 'left' ? ' is-active' : '') + '" data-action="desktop-layout" data-mode="left" title="停靠到左侧（不挡中间聊天）" aria-label="停靠到左侧" aria-pressed="' + (desktopMode === 'left') + '"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><line x1="9.5" y1="4.5" x2="9.5" y2="19.5"/></svg></button>' +
      '<button type="button" class="ytps-desktop-mode-btn' + (desktopMode === 'center' ? ' is-active' : '') + '" data-action="desktop-layout" data-mode="center" title="居中对齐聊天栏" aria-label="居中对齐" aria-pressed="' + (desktopMode === 'center') + '"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><line x1="8" y1="4.5" x2="8" y2="19.5"/><line x1="16" y1="4.5" x2="16" y2="19.5"/></svg></button>' +
      '<button type="button" class="ytps-desktop-mode-btn' + (desktopMode === 'right' ? ' is-active' : '') + '" data-action="desktop-layout" data-mode="right" title="停靠到右侧（不挡中间聊天）" aria-label="停靠到右侧" aria-pressed="' + (desktopMode === 'right') + '"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><line x1="14.5" y1="4.5" x2="14.5" y2="19.5"/></svg></button>' +
      '</div>' +
      '<button type="button" class="ytps-desktop-pin-btn' + (desktopPinned ? ' is-active' : '') + '" data-action="desktop-pin" title="' + (desktopPinned ? '取消钉住（点击聊天区将自动收起）' : '钉住常驻（点击聊天区打字不收起）') + '" aria-label="钉住人设馆" aria-pressed="' + desktopPinned + '"><i class="fa-solid fa-thumbtack" aria-hidden="true"></i></button>' +
      '</div></div>';
    const resizeHandlesHtml =
      '<div class="ytps-resize-handle is-left" data-edge="left" title="左右拖动调整宽度（双击还原默认宽）"></div>' +
      '<div class="ytps-resize-handle is-right" data-edge="right" title="左右拖动调整宽度（双击还原默认宽）"></div>' +
      '<div class="ytps-resize-handle is-bottom" data-edge="bottom" title="上下拖动调整高度（双击还原默认高度）"></div>' +
      '<div class="ytps-resize-handle is-corner-bl" data-edge="bottom-left" title="拖动左下角同时调整宽高（双击还原默认尺寸）"></div>' +
      '<div class="ytps-resize-handle is-corner-br" data-edge="bottom-right" title="拖动右下角同时调整宽高（双击还原默认尺寸）"></div>';
    // The host already provides the surrounding persona-management title.
    // Keep this takeover focused on the four working tabs instead of adding a
    // second branded header and a low-discoverability collapse arrow.
    this.root.innerHTML = desktopBarHtml + '<div class="ytps-tabs-shell' + (externalTools.length > 0 ? ' has-ext-tools' : '') + '"><nav class=\"ytps-tabs\">' + Object.keys(TABS).map(key => '<button class=\"ytps-tab ' + (tab === key ? 'is-active' : '') + '\" data-action=\"tab\" data-tab=\"' + key + '\"><i class=\"fa-solid ' + TABS[key].icon + '\"></i><span>' + TABS[key].label + '</span></button>').join('') + '</nav>' + extBarHtml + '</div>' +
      '<div class=\"ytps-body\">' + this.view() + '</div>' + resizeHandlesHtml;
    this._renderedTab = tab;
    if (this.root.hidden !== !this.visible) this.root.hidden = !this.visible;
    this.applyDesktopLayout();
    this.syncDesktopBarState();
    this.syncDrawerListHeight(tab);
    if (tab === 'gallery') {
      this.syncGalleryThumbOrientations();
    }
    if (keepScroll) {
      if (prevListScrollTop > 0) {
        const listEl = this.root.querySelector?.('.ytps-persona-list');
        if (listEl) listEl.scrollTop = prevListScrollTop;
      }
      if (prevGalleryScrollTop > 0) {
        const gridEl = this.root.querySelector?.('.ytps-gallery-grid');
        if (gridEl) gridEl.scrollTop = prevGalleryScrollTop;
      }
      if (prevBodyScrollTop > 0) {
        const bodyEl = this.root.querySelector?.('.ytps-body');
        if (bodyEl) bodyEl.scrollTop = prevBodyScrollTop;
      }
      if (prevDrawerScrollTop > 0 && drawerEl) {
        drawerEl.scrollTop = prevDrawerScrollTop;
      }
    }
    if (tab === 'assistant') {
      requestAnimationFrame(() => {
        const history = this.root?.querySelector('.ytps-ai-history');
        if (history) history.scrollTop = history.scrollHeight;
      });
    }
  }
  syncDrawerListHeight(tab = this.state.activeTab || 'current') {
    if (!this.root) return;
    const measureAndFit = () => {
      if (!this.root || !this.root.isConnected) return;
      this.root.style.removeProperty('--ytps-list-max-height');
      this.root.style.removeProperty('--ytps-gallery-max-height');
      if (tab !== 'library' && tab !== 'gallery') return;
      if (typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(max-width: 700px)').matches) return;
      const drawer = this.root.closest('#PersonaManagement, .drawer-content');
      if (!drawer) return;
      const drawerRect = drawer.getBoundingClientRect();
      const rootRect = this.root.getBoundingClientRect();
      if (drawerRect.height <= 0 || rootRect.height <= 0) return;
      const style = typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle(drawer) : null;
      const padBottom = parseFloat(style?.paddingBottom || '0') || 0;
      const desktopMode = drawer.getAttribute?.('data-ytps-desktop-layout') || '';
      const hasDefiniteHeight = desktopMode === 'left' || desktopMode === 'right' || drawer.getAttribute?.('data-ytps-custom-height') === '1';
      if (hasDefiniteHeight) {
        const listSel = tab === 'gallery' ? '.ytps-gallery-grid' : '.ytps-persona-list';
        const targetEl = this.root.querySelector?.(listSel);
        if (targetEl && typeof targetEl.getBoundingClientRect === 'function') {
          const targetRect = targetEl.getBoundingClientRect();
          const avail = Math.floor(drawerRect.bottom - padBottom - targetRect.top - 14);
          if (Number.isFinite(avail) && avail > 120) {
            const clamped = Math.max(140, avail);
            this.root.style.setProperty(tab === 'gallery' ? '--ytps-gallery-max-height' : '--ytps-list-max-height', `${clamped}px`);
            return;
          }
        }
      }
      const unusedBottom = Math.floor(drawerRect.bottom - padBottom - rootRect.bottom);
      if (unusedBottom > 32) {
        this.root.style.setProperty('--ytps-list-max-height', `${440 + unusedBottom - 8}px`);
        this.root.style.setProperty('--ytps-gallery-max-height', `${520 + unusedBottom - 8}px`);
      }
    };
    measureAndFit();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(measureAndFit);
  }
  view() { return this.state.activeTab === 'library' ? this.library() : (this.state.activeTab === 'editor' || this.state.activeTab === 'create') ? this.editor() : this.state.activeTab === 'gallery' ? this.gallery() : this.state.activeTab === 'assistant' ? this.assistant() : this.current(); }
  current() {
    const p = this.state.current?.persona || this.state.native || {};
    const name = p.name || '尚未选择人设';
    const desc = p.description || '暂无描述';
    const rows = [['global', '默认'], ['card', '当前角色卡'], ['chat', '当前存档']];
    const extVersion = this.state.externalVersion && typeof this.state.externalVersion === 'object' ? this.state.externalVersion : null;
    const displayAvatarRef = extVersion?.avatarPath || p.avatarRef || '';
    const curFallback = extVersion?.avatarPath ? (p.avatarRef || galleryFallbackUrl(p.avatarRef, 'persona')) : galleryFallbackUrl(p.avatarRef, 'persona');
    const extVersionBadgeHtml = extVersion?.name
      ? ' <span class="ytps-ext-version-badge" title="当前生效版本（第三方版本管理）">版本 · ' + esc(short(extVersion.name, 16)) + '</span>'
      : '';
    const curTags = this.personaTagsFor(p);
    const curTagsHtml = curTags.length
      ? '<div class="ytps-row-tags ytps-current-tags" role="list" aria-label="人设标签">' + curTags.map(tag => this.renderTagPill(tag, { staticPill: true })).join('') + '</div>'
      : '';
    const curLorebook = String(p.lorebook || '').trim();
    const curLorebookHtml = curLorebook
      ? '<div class="ytps-current-lorebook-row"><button type="button" class="ytps-lorebook-jump-pill" data-action="open-lorebook" data-book="' + esc(curLorebook) + '" title="一键跳转到此人设绑定的世界书"><i class="fa-solid fa-earth-asia" aria-hidden="true"></i><span>世界书：' + esc(curLorebook) + '</span><i class="fa-solid fa-arrow-up-right-from-square ytps-lorebook-jump-arrow" aria-hidden="true"></i></button></div>'
      : '';
    const canPreviewCurrent = Boolean(p?.id);
    const previewTriggerAttrs = canPreviewCurrent
      ? ' data-action="preview-persona" data-id="' + esc(p.id) + '" role="button" tabindex="0" title="全屏完整浏览这份人设"'
      : '';
    const expandBtnHtml = canPreviewCurrent
      ? '<button type="button" class="ytps-icon-btn ytps-current-expand-btn" data-action="preview-persona" data-id="' + esc(p.id) + '" title="全屏完整浏览这份人设" aria-label="全屏浏览"><i class="fa-solid fa-expand" aria-hidden="true"></i></button>'
      : '';
    return '<div class="ytps-current"><div class="ytps-current-avatar' + (canPreviewCurrent ? ' is-clickable' : '') + '"' + previewTriggerAttrs + '>' + (displayAvatarRef ? '<img src="' + esc(displayAvatarRef) + '"' + (curFallback ? ' data-fallback-src="' + esc(curFallback) + '"' : '') + ' alt="">' : '<i class="fa-solid fa-user"></i>') + '<span class="ytps-image-fade"></span></div><div class="ytps-current-copy"><div class="ytps-current-head"><div class="ytps-current-title-wrap' + (canPreviewCurrent ? ' is-clickable' : '') + '"' + previewTriggerAttrs + '><div class="ytps-kicker">当前生效 · ' + esc(this.sourceLabel(this.state.current?.scope)) + extVersionBadgeHtml + '</div><h2>' + esc(name) + '</h2></div>' + expandBtnHtml + '</div>' + curTagsHtml + curLorebookHtml + '<div class="ytps-current-desc" tabindex="0" aria-label="当前人设设定全文">' + esc(desc) + '</div></div></div>' +
      '<div class="ytps-section-title ytps-binding-head"><strong>绑定到：</strong><button type="button" class="ytps-btn ytps-quiet ytps-sync-chat-btn" data-action="sync-chat-persona" title="已开聊时：将当前人设名与头像同步到本对话所有历史用户发言；停在开场白第 0 楼时：按新人设名刷新开场白里的 {{user}}（保留当前开场白分支）"><i class="fa-solid fa-rotate" aria-hidden="true"></i> 同步到本对话</button></div>' +
      '<div class="ytps-binding-grid" role="group" aria-label="绑定到">' + rows.map(([scope, label]) => { const active = this.state.current?.scope === scope; return '<button class="ytps-choice ' + (active ? 'is-active' : '') + '" data-action="bind-current" data-scope="' + scope + '" data-mode="' + (active ? 'none' : 'bind') + '" aria-pressed="' + active + '" title="' + (active ? '再次点击解除绑定' : '绑定到' + label) + '">' + label + (active ? ' <i class="fa-solid fa-link" aria-hidden="true"></i>' : '') + '</button>'; }).join('') + '</div>';
  }
  resolveTagColor(tagName, explicitOverrides = null) {
    const label = String(tagName || '').trim();
    const lower = label.toLocaleLowerCase();
    if (!lower) return PERSONA_TAG_PALETTE[0];
    const override = explicitOverrides?.[lower] || explicitOverrides?.[label];
    if (override) return normalizeTagColor(override, label);
    const catalogHit = (this.state.personaTags || []).find(item => String(item?.name || '').toLocaleLowerCase() === lower);
    if (catalogHit?.color) return normalizeTagColor(catalogHit.color, label);
    const extHit = (this.state.externalTags?.catalog || []).find(item => String(item?.name || '').toLocaleLowerCase() === lower);
    if (extHit?.color) return normalizeTagColor(extHit.color, label);
    return normalizeTagColor('', label);
  }
  personaTagsFor(persona) {
    const id = String(persona?.id || '').trim();
    if (!id) return [];
    const meta = this.state.personaMeta?.[id];
    if (meta && typeof meta === 'object' && Object.prototype.hasOwnProperty.call(meta, 'tags') && Array.isArray(meta.tags)) {
      return normalizePersonaTagList(meta.tags).map(name => {
        const color = this.resolveTagColor(name);
        return { name, color, fg: contrastTagTextColor(color), source: 'native' };
      });
    }
    const extList = this.state.externalTags?.byPersonaId?.[id];
    if (!Array.isArray(extList) || !extList.length) return [];
    return extList.map(item => {
      const name = String(item?.name || '').trim();
      if (!name) return null;
      const color = normalizeTagColor(item.color || this.resolveTagColor(name), name);
      return { name, color, fg: contrastTagTextColor(color), source: item.source || 'external' };
    }).filter(Boolean);
  }
  allActiveTagStats() {
    const map = new Map();
    for (const p of this.state.personas || []) {
      const seenOnPersona = new Set();
      for (const tag of this.personaTagsFor(p)) {
        const key = tag.name.toLocaleLowerCase();
        if (seenOnPersona.has(key)) continue;
        seenOnPersona.add(key);
        const existing = map.get(key);
        if (existing) existing.count += 1;
        else map.set(key, { name: tag.name, color: tag.color, fg: tag.fg, count: 1 });
      }
    }
    return [...map.values()].sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }
  allKnownTagSuggestions(excludeList = []) {
    const excluded = new Set(normalizePersonaTagList(excludeList).map(t => t.toLocaleLowerCase()));
    const map = new Map();
    for (const stat of this.allActiveTagStats()) {
      const key = stat.name.toLocaleLowerCase();
      if (!excluded.has(key) && !map.has(key)) map.set(key, stat.name);
    }
    for (const item of [...(this.state.personaTags || []), ...(this.state.externalTags?.catalog || [])]) {
      const name = String(item?.name || '').trim();
      const key = name.toLocaleLowerCase();
      if (name && !excluded.has(key) && !map.has(key)) map.set(key, name);
    }
    return [...map.values()].slice(0, 10);
  }
  renderTagPill(tag, { active = false, count = null, staticPill = false } = {}) {
    const style = '--ytps-tag-bg:' + esc(tag.color) + ';--ytps-tag-fg:' + esc(tag.fg) + ';';
    const countHtml = typeof count === 'number' ? ' <em>' + count + '</em>' : '';
    if (staticPill) {
      return '<span class="ytps-tag-pill is-static" role="listitem" style="' + style + '">' + esc(tag.name) + '</span>';
    }
    return '<button type="button" class="ytps-tag-pill ' + (active ? 'is-active' : '') + '" role="listitem" data-action="filter-persona-tag" data-tag="' + esc(tag.name) + '" aria-pressed="' + (active ? 'true' : 'false') + '" title="' + (active ? '点击取消筛选标签「' + esc(tag.name) + '」' : '点击按标签「' + esc(tag.name) + '」筛选') + '" style="' + style + '">' + esc(tag.name) + countHtml + '</button>';
  }
  renderTagEditorField(draft) {
    const tags = normalizePersonaTagList(draft.tags);
    const overrides = draft.tagColors && typeof draft.tagColors === 'object' ? draft.tagColors : {};
    const selectedColor = normalizeTagColor(draft.tagColor || PERSONA_TAG_PALETTE[tags.length % PERSONA_TAG_PALETTE.length]);
    const currentChips = tags.length
      ? '<div class="ytps-tag-editor-list">' + tags.map(name => {
        const color = this.resolveTagColor(name, overrides);
        const fg = contrastTagTextColor(color);
        return '<span class="ytps-tag-chip-edit" style="--ytps-tag-bg:' + esc(color) + ';--ytps-tag-fg:' + esc(fg) + ';"><button type="button" class="ytps-tag-chip-color" data-action="editor-cycle-tag-color" data-tag="' + esc(name) + '" title="点击切换标签颜色">' + esc(name) + '</button><button type="button" class="ytps-tag-chip-del" data-action="editor-remove-tag" data-tag="' + esc(name) + '" title="移除标签" aria-label="移除标签 ' + esc(name) + '">×</button></span>';
      }).join('') + '</div>'
      : '';
    const swatches = '<div class="ytps-tag-swatches" role="radiogroup" aria-label="标签颜色">' + PERSONA_TAG_PALETTE.map(hex => '<button type="button" class="ytps-tag-swatch ' + (selectedColor.toLowerCase() === hex.toLowerCase() ? 'is-selected' : '') + '" data-action="editor-select-tag-color" data-color="' + esc(hex) + '" style="--ytps-swatch-color:' + esc(hex) + ';" title="选择标签配色" aria-checked="' + (selectedColor.toLowerCase() === hex.toLowerCase() ? 'true' : 'false') + '" role="radio"></button>').join('') + '</div>';
    const suggestions = this.allKnownTagSuggestions(tags);
    const suggestHtml = suggestions.length
      ? '<div class="ytps-tag-suggestions"><small>常用：</small>' + suggestions.map(name => '<button type="button" class="ytps-tag-suggest-btn" data-action="editor-pick-suggest-tag" data-tag="' + esc(name) + '">+ ' + esc(name) + '</button>').join('') + '</div>'
      : '';
    return '<div class="ytps-field ytps-tags-field"><span>标签 <small>用于分类筛选 · 回车或逗号添加，留空不显示</small></span><div class="ytps-tag-editor">' + currentChips + '<div class="ytps-tag-editor-controls"><input class="ytps-input ytps-tag-input" data-field="editorTagInput" value="' + esc(draft.tagInput || '') + '" placeholder="如：现代、古风、悬疑、通用">' + swatches + '<button type="button" class="ytps-btn ytps-tag-add-btn" data-action="editor-add-tag">添加</button></div>' + suggestHtml + '</div></div>';
  }
  commitEditorTags(rawInput, { focusInput = false } = {}) {
    const creating = this.state.activeTab === 'create' || this.state.creatingPersona === true;
    const persona = creating ? {} : this.editorPersona();
    const draft = this.state.editorDraft || { id: persona.id || '', name: persona.name || '', note: persona.title || '', description: persona.description || '', lorebook: persona.lorebook || '', tags: this.personaTagsFor(persona).map(t => t.name), tagColors: {}, tagInput: '', tagColor: PERSONA_TAG_PALETTE[0] };
    const incoming = normalizePersonaTagList(rawInput);
    if (!incoming.length) return false;
    const prevTags = normalizePersonaTagList(draft.tags);
    const prevSet = new Set(prevTags.map(t => t.toLocaleLowerCase()));
    const nextTags = normalizePersonaTagList([...prevTags, ...incoming]);
    const nextColors = { ...(draft.tagColors || {}) };
    const pickedColor = draft.tagColor ? normalizeTagColor(draft.tagColor) : '';
    for (const label of incoming) {
      const lower = label.toLocaleLowerCase();
      if (!prevSet.has(lower) && pickedColor && !nextColors[lower]) {
        const hasCatalogColor = (this.state.personaTags || []).some(item => String(item?.name || '').toLocaleLowerCase() === lower)
          || (this.state.externalTags?.catalog || []).some(item => String(item?.name || '').toLocaleLowerCase() === lower);
        if (!hasCatalogColor || draft.tagColorPickedManually) {
          nextColors[lower] = pickedColor;
        }
      }
    }
    draft.tags = nextTags;
    draft.tagColors = nextColors;
    draft.tagInput = '';
    draft.tagColor = PERSONA_TAG_PALETTE[nextTags.length % PERSONA_TAG_PALETTE.length];
    draft.tagColorPickedManually = false;
    this.state.editorDraft = draft;
    this.render();
    if (!creating && draft.id) this.scheduleEditorAutoSave(400);
    if (focusInput) this.root?.querySelector('[data-field="editorTagInput"]')?.focus();
    return true;
  }
  clearEditorAutoSaveTimer() {
    if (this._editorAutoSaveTimer) {
      clearTimeout(this._editorAutoSaveTimer);
      this._editorAutoSaveTimer = null;
    }
  }
  editorAutoSaveLabel(status = this._editorAutoSaveStatus) {
    if (status === 'pending') return '待保存…';
    if (status === 'saving') return '保存中…';
    if (status === 'saved') return '已自动保存';
    if (status === 'error') return '保存失败';
    return '自动保存';
  }
  setEditorAutoSaveStatus(status = 'idle') {
    this._editorAutoSaveStatus = status;
    const badge = this.root?.querySelector?.('.ytps-editor-save-state');
    if (badge) {
      badge.textContent = this.editorAutoSaveLabel(status);
      if (badge.dataset) badge.dataset.state = status;
    }
  }
  isEditorDraftDirty(draft = this.state.editorDraft) {
    if (!draft || this.state.creatingPersona) return false;
    const id = String(draft.id || '').trim();
    if (!id) return false;
    const persona = (this.state.personas || []).find(item => String(item.id) === id);
    if (!persona) return false;
    const curTags = normalizePersonaTagList(this.personaTagsFor(persona).map(t => t.name));
    const nextTags = normalizePersonaTagList(draft.tags);
    const tagsEqual = curTags.length === nextTags.length && curTags.every((t, i) => t === nextTags[i]);
    const curColors = {};
    for (const t of this.personaTagsFor(persona)) {
      curColors[t.name.toLocaleLowerCase()] = String(t.color || '').toLowerCase();
    }
    const nextColorMap = draft.tagColors && typeof draft.tagColors === 'object' ? draft.tagColors : {};
    const colorsEqual = nextTags.every(tag => {
      const k = tag.toLocaleLowerCase();
      const nextC = String(nextColorMap[k] || '').toLowerCase();
      return !nextC || nextC === curColors[k];
    });
    return (
      String(draft.name ?? '') !== String(persona.name ?? '')
      || String(draft.note ?? '') !== String(persona.title ?? '')
      || String(draft.description ?? '') !== String(persona.description ?? '')
      || String(draft.lorebook ?? '') !== String(persona.lorebook ?? '')
      || !tagsEqual
      || !colorsEqual
    );
  }
  scheduleEditorAutoSave(delayMs = 900) {
    if (this.state.creatingPersona || this.state.activeTab !== 'editor') return;
    const draft = this.state.editorDraft;
    if (!draft || !String(draft.id || '').trim()) return;
    this.clearEditorAutoSaveTimer();
    if (!this.isEditorDraftDirty(draft)) {
      this.setEditorAutoSaveStatus('idle');
      return;
    }
    this.setEditorAutoSaveStatus('pending');
    const wait = Math.max(80, Number(delayMs) || 900);
    this._editorAutoSaveTimer = setTimeout(() => {
      this._editorAutoSaveTimer = null;
      void this.flushEditorAutoSave({ silent: true, clearDraft: false });
    }, wait);
  }
  async flushEditorAutoSave({ silent = true, clearDraft = false, explicitId = '' } = {}) {
    this.clearEditorAutoSaveTimer();
    if (this._editorAutoSaveInFlight) {
      try { await this._editorAutoSaveInFlight; } catch (_) { /* ignore */ }
    }
    const draft = this.state.editorDraft;
    const id = String(explicitId || draft?.id || '').trim();
    if (!draft || !id || this.state.creatingPersona) return false;
    if (!silent && String(draft.tagInput || '').trim()) {
      this.commitEditorTags(draft.tagInput, { focusInput: false });
    }
    if (silent && !String(draft.name || '').trim()) {
      // 玩家正在清空改名中途暂不覆盖，待输入新名称后再落盘
      this.setEditorAutoSaveStatus('pending');
      return false;
    }
    if (silent && !this.isEditorDraftDirty(draft)) {
      this.setEditorAutoSaveStatus('idle');
      return false;
    }
    const nextTags = normalizePersonaTagList(draft.tags);
    const nextTagColors = draft.tagColors && typeof draft.tagColors === 'object' ? { ...draft.tagColors } : {};
    const payload = {
      name: draft.name,
      note: draft.note,
      description: draft.description,
      lorebook: draft.lorebook,
      tags: nextTags,
      tagColors: nextTagColors,
    };
    this.setEditorAutoSaveStatus('saving');
    const run = (async () => {
      try {
        await this.call('updatePersona', id, payload);
        this.setEditorAutoSaveStatus('saved');
        if (clearDraft) {
          this.state.editorDraft = null;
          if (!silent) this.options.report?.('人设资料已保存。', 'success');
          this.render();
        } else if (!silent) {
          this.options.report?.('人设资料已保存。', 'success');
        }
        return true;
      } catch (error) {
        this.setEditorAutoSaveStatus('error');
        if (!silent) this.options.report?.(error.message || String(error), 'error');
        return false;
      }
    })();
    this._editorAutoSaveInFlight = run;
    try {
      return await run;
    } finally {
      if (this._editorAutoSaveInFlight === run) {
        this._editorAutoSaveInFlight = null;
      }
    }
  }
  personaGroups() {
    const groups = Array.isArray(this.state.personaGroups) ? this.state.personaGroups : [];
    return [{ id: UNCATEGORIZED_GROUP, name: '默认' }, ...groups.filter(group => String(group?.id || '') && String(group.id) !== UNCATEGORIZED_GROUP).map(group => ({ id: String(group.id), name: String(group.name || '未命名分组') }))];
  }
  personaGroupId(persona) {
    const id = String(persona?.id || '');
    const wanted = this.state.personaMeta?.[id]?.groupId;
    return this.personaGroups().some(group => String(group.id) === String(wanted)) ? String(wanted) : UNCATEGORIZED_GROUP;
  }
  personaGroupName(persona) { return this.personaGroups().find(group => String(group.id) === this.personaGroupId(persona))?.name || '默认'; }
  filteredLibraryPersonas() {
    const q = String(this.state.query || '').toLowerCase();
    const groups = this.personaGroups();
    const requestedGroup = String(this.state.libraryGroup || 'all');
    const selectedGroup = requestedGroup === 'all' || groups.some(group => String(group.id) === requestedGroup) ? requestedGroup : 'all';
    const tagStats = this.allActiveTagStats();
    const availableTagKeys = new Set(tagStats.map(item => item.name.toLocaleLowerCase()));
    const activeTags = normalizePersonaTagList(this.state.libraryTags).filter(name => availableTagKeys.has(name.toLocaleLowerCase()));
    const activeTagKeys = new Set(activeTags.map(name => name.toLocaleLowerCase()));
    const filtered = this.state.personas.filter(p => {
      const pTags = this.personaTagsFor(p);
      const pTagText = pTags.map(t => t.name).join(' ');
      const bindingText = q ? this.personaBindingLabel(p) : '';
      if (q && !(p.name + ' ' + p.title + ' ' + p.description + ' ' + pTagText + ' ' + bindingText).toLowerCase().includes(q)) return false;
      if (selectedGroup !== 'all' && this.personaGroupId(p) !== selectedGroup) return false;
      if (activeTagKeys.size > 0) {
        const pTagSet = new Set(pTags.map(t => t.name.toLocaleLowerCase()));
        for (const wantedTag of activeTagKeys) {
          if (!pTagSet.has(wantedTag)) return false;
        }
      }
      return true;
    }).slice().reverse();
    const list = clusterSameNamePersonas(filtered);
    return { q, groups, selectedGroup, tagStats, activeTags, activeTagKeys, list };
  }
  buildLibrarySections() {
    const { q, groups, selectedGroup, tagStats, activeTags, activeTagKeys, list } = this.filteredLibraryPersonas();
    const groupOptions = '<option value="all" ' + (selectedGroup === 'all' ? 'selected' : '') + '>全部</option>' + groups.map(group => '<option value="' + esc(group.id) + '" ' + (selectedGroup === String(group.id) ? 'selected' : '') + '>' + esc(group.name) + '</option>').join('');
    const selectedCustomGroup = selectedGroup !== 'all' && selectedGroup !== UNCATEGORIZED_GROUP ? groups.find(group => String(group.id) === selectedGroup) : null;
    const groupManage = selectedCustomGroup ? '<span class="ytps-group-manage" role="group" aria-label="管理分组"><button class="ytps-icon-btn ytps-group-manage-btn" data-action="rename-persona-group" data-id="' + esc(selectedCustomGroup.id) + '" title="重命名分组" aria-label="重命名分组"><i class="fa-solid fa-pen"></i></button><button class="ytps-icon-btn ytps-group-manage-btn ytps-danger" data-action="delete-persona-group" data-id="' + esc(selectedCustomGroup.id) + '" title="删除分组" aria-label="删除分组"><i class="fa-solid fa-trash"></i></button></span>' : '';
    const batchMode = Boolean(this.state.libraryBatchMode);
    const validIdSet = new Set((this.state.personas || []).map(p => String(p?.id || '')).filter(Boolean));
    const selectedIds = (Array.isArray(this.state.librarySelectedIds) ? this.state.librarySelectedIds : []).map(v => String(v || '')).filter(id => validIdSet.has(id));
    if (selectedIds.length !== (this.state.librarySelectedIds || []).length) {
      this.state.librarySelectedIds = selectedIds;
    }
    const selectedSet = new Set(selectedIds);
    const selCount = selectedSet.size;
    const visibleAllSelected = list.length > 0 && list.every(p => selectedSet.has(String(p.id)));
    const batchGroupOptions = '<option value="" selected>移入分组…</option>' + groups.map(group => '<option value="' + esc(group.id) + '">移入：' + esc(group.name) + '</option>').join('');
    const batchBar = batchMode
      ? '<div class="ytps-batch-bar" role="region" aria-label="批量整理人设"><div class="ytps-batch-bar-left"><span class="ytps-batch-count">已选 ' + selCount + ' 项</span><button type="button" class="ytps-btn" data-action="' + (visibleAllSelected ? 'batch-clear-selection' : 'batch-select-visible') + '">' + (visibleAllSelected ? '取消全选' : '全选当前') + '</button>' + (selCount > 0 && !visibleAllSelected ? '<button type="button" class="ytps-btn" data-action="batch-clear-selection">清空</button>' : '') + '</div><div class="ytps-batch-bar-right"><select class="ytps-input ytps-batch-group-select" data-field="batchMoveGroup" aria-label="批量移入分组" ' + (selCount === 0 ? 'disabled' : '') + '>' + batchGroupOptions + '</select><button type="button" class="ytps-btn ytps-danger ytps-batch-delete-btn" data-action="batch-delete-personas" ' + (selCount === 0 ? 'disabled' : '') + '><i class="fa-solid fa-trash-can"></i> 删除' + (selCount > 0 ? ' (' + selCount + ')' : '') + '</button></div></div>'
      : '';
    const tagFilterBar = tagStats.length > 0
      ? '<div class="ytps-tag-filter-bar" role="list" aria-label="按人设标签筛选"><span class="ytps-tag-filter-label"><i class="fa-solid fa-tags" aria-hidden="true"></i></span>' + tagStats.map(tag => this.renderTagPill(tag, { active: activeTagKeys.has(tag.name.toLocaleLowerCase()), count: tag.count })).join('') + (activeTags.length ? '<button type="button" class="ytps-tag-clear" data-action="clear-tag-filter">清除</button>' : '') + '</div>'
      : '';
    const orphanCount = this.state.personas.filter(p => p?.avatarMissing).length;
    const orphanBar = orphanCount > 0
      ? '<div class="ytps-orphan-bar" role="status"><span><i class="fa-solid fa-triangle-exclamation"></i> 检测到 <b>' + orphanCount + '</b> 份原头像小图已删除的残留人设（可点右侧垃圾桶删除、进编辑补传新头像，或一键清理）</span><button class="ytps-btn ytps-danger" data-action="purge-orphan-personas"><i class="fa-solid fa-trash-can"></i> 一键清理残留</button></div>'
      : '';
    const emptyText = (activeTags.length || q) ? '没有符合当前筛选条件的人设。' : '这个分组里还没有人设。';
    const foldedGroups = groupSameNamePersonas(list, this.state.personaMeta);
    const hasDuplicateNames = foldedGroups.some(g => g.isFolder);
    const foldWanted = this.state.libraryFoldSameName !== false;
    const foldActive = !batchMode && foldWanted && hasDuplicateNames;
    const foldToggleBtn = hasDuplicateNames
      ? '<button type="button" class="ytps-btn ytps-fold-toggle ' + (foldWanted && !batchMode ? 'is-active' : '') + '" data-action="toggle-library-fold" title="' + (foldWanted ? '当前按同名合辑折叠，点击切换为全部平铺' : '当前全部平铺，点击按同名折叠为主封面文件夹') + '"><i class="fa-solid ' + (foldWanted ? 'fa-layer-group' : 'fa-bars') + '"></i> ' + (foldWanted ? '合辑' : '平铺') + '</button>'
      : '';
    const batchToggleBtn = '<button type="button" class="ytps-btn ytps-batch-toggle ' + (batchMode ? 'is-active' : '') + '" data-action="toggle-library-batch" title="' + (batchMode ? '退出批量整理' : '多选人设进行批量删除或批量移入分组') + '"><i class="fa-solid ' + (batchMode ? 'fa-check' : 'fa-list-check') + '"></i> ' + (batchMode ? '完成' : '批量') + '</button>';
    const toolbarHtml = '<div class="ytps-toolbar"><input class="ytps-input" data-field="query" value="' + esc(this.state.query || '') + '" placeholder="搜索" title="支持按人设名、备注、描述、标签或绑定角色名搜索"><select class="ytps-input ytps-library-group" data-field="libraryGroup" aria-label="筛选人设分组">' + groupOptions + '</select>' + groupManage + '<span class="ytps-count">' + list.length + ' / ' + this.state.personas.length + '</span><button class="ytps-btn ytps-group-create" data-action="create-persona-group"><i class="fa-solid fa-folder-plus"></i> 新建分组</button>' + foldToggleBtn + batchToggleBtn + '</div>';
    const listHtml = foldActive
      ? foldedGroups.map(group => (group.isFolder
        ? this.personaVariantFolder(group, activeTagKeys, { forceExpand: Boolean(q || activeTags.length), selectedGroup })
        : this.personaRow(group.cover, activeTagKeys, { batchMode, batchSelected: selectedSet.has(String(group.cover.id)) }))).join('')
      : list.map(p => this.personaRow(p, activeTagKeys, { batchMode, batchSelected: selectedSet.has(String(p.id)) })).join('');
    const resultsHtml = batchBar + tagFilterBar + orphanBar + (list.length ? '<div class="ytps-persona-list">' + listHtml + '</div>' : '<div class="ytps-empty">' + emptyText + '</div>');
    return { list, totalCount: this.state.personas.length, toolbarHtml, resultsHtml };
  }
  library() {
    const { toolbarHtml, resultsHtml } = this.buildLibrarySections();
    return toolbarHtml + '<div class="ytps-library-results">' + resultsHtml + '</div>';
  }
  personaBindingLabel(p) {
    const bindings = this.state.bindings || {};
    if (bindings.global && String(bindings.global) === String(p.id)) return '当前默认';
    if (bindings.chat && String(bindings.chat) === String(p.id)) return '当前存档：' + String(this.state.target?.chatTitle || '当前存档');
    if (bindings.card && String(bindings.card) === String(p.id)) {
      const character = this.state.target?.character?.data || this.state.target?.character || {};
      return '当前角色卡：' + String(character.name || '当前角色卡');
    }
    const connections = Array.isArray(p.connections || p.raw?.connections) ? (p.connections || p.raw.connections) : [];
    if (connections.length) {
      const cards = this.state.nativeGallery || [];
      const names = connections.map(item => {
        const id = String(item?.id || '');
        const card = cards.find(entry => String(entry.avatarId || '') === id || String(entry.id || '') === 'native-card-' + id);
        return card?.name || '';
      }).filter(Boolean);
      if (names.length) return '已绑定：' + names.join('、');
      const currentCharacter = this.state.target?.character?.data || this.state.target?.character || {};
      const currentId = this.state.target?.character?.avatar || currentCharacter.avatar || '';
      const current = connections.find(item => item?.type === 'character' && String(item.id || '') === String(currentId));
      if (current) return '角色卡：' + String(currentCharacter.name || '当前角色卡');
      return '已绑定角色卡 ' + connections.length + ' 个';
    }
    if (p.isCurrent) return '当前使用 · 未单独绑定';
    return '未绑定';
  }
  personaRow(p, activeTagKeys = null, { batchMode = false, batchSelected = false } = {}) {
    const binding = this.personaBindingLabel(p);
    const note = p.title || '原生人设';
    const groupOptions = this.personaGroups().map(group => '<option value="' + esc(group.id) + '" ' + (this.personaGroupId(p) === String(group.id) ? 'selected' : '') + '>' + esc(group.name) + '</option>').join('');
    const useAction = batchMode
      ? (p.isCurrent ? '<span class="ytps-current-state" role="status">当前</span>' : '')
      : (p.isCurrent
        ? '<span class="ytps-current-state" role="status" title="当前正在使用的人设">当前</span>'
        : '<button class="ytps-btn ytps-primary" data-action="use" data-id="' + esc(p.id) + '">设为当前</button>');
    const rowFallback = galleryFallbackUrl(p.avatarRef, 'persona');
    const avatarHtml = p.avatarRef && !p.avatarMissing
      ? '<img src="' + esc(p.avatarRef) + '"' + (rowFallback ? ' data-fallback-src="' + esc(rowFallback) + '"' : '') + ' alt="">'
      : '<i class="fa-solid fa-user"></i>';
    const warnChip = p.avatarMissing
      ? '<span class="ytps-chip ytps-chip-warn" title="原头像小图已被删除；可直接删除清理残留，或进入编辑重新上传头像">无原图</span>'
      : '';
    const rowTags = this.personaTagsFor(p);
    const tagsHtml = rowTags.length
      ? '<div class="ytps-row-tags" role="list" aria-label="人设标签">' + rowTags.map(tag => this.renderTagPill(tag, { active: Boolean(activeTagKeys?.has?.(tag.name.toLocaleLowerCase())), staticPill: batchMode })).join('') + '</div>'
      : '';
    const mainAction = batchMode ? 'batch-toggle-persona' : 'preview-persona';
    const mainTitle = batchMode ? (batchSelected ? '点击取消选中此人设' : '点击选中此人设') : '点击完整浏览人设档案';
    const rightColHtml = batchMode
      ? '<div class="ytps-row-batch-col"><button type="button" class="ytps-batch-check ' + (batchSelected ? 'is-checked' : '') + '" data-action="batch-toggle-persona" data-id="' + esc(p.id) + '" aria-pressed="' + (batchSelected ? 'true' : 'false') + '" aria-label="' + (batchSelected ? '取消选中' : '选中') + esc(p.name) + '"><i class="fa-solid fa-check"></i></button></div>'
      : '<div class="ytps-row-actions"><label class="ytps-persona-group"><select data-field="personaGroup" data-id="' + esc(p.id) + '" aria-label="移动' + esc(p.name) + '到分组">' + groupOptions + '</select></label><div class="ytps-row-tools"><button class="ytps-icon-btn" data-action="edit-persona" data-id="' + esc(p.id) + '" title="编辑人设"><i class="fa-solid fa-pen"></i></button><button class="ytps-icon-btn" data-action="copy-persona" data-id="' + esc(p.id) + '" title="复制人设"><i class="fa-solid fa-copy"></i></button><button class="ytps-icon-btn ytps-danger" data-action="delete-persona" data-id="' + esc(p.id) + '" title="删除人设"><i class="fa-solid fa-trash"></i></button></div></div>';
    return '<article class="ytps-persona-row ' + (p.isCurrent ? 'is-current' : '') + (p.avatarMissing ? ' is-orphan' : '') + (batchMode ? ' is-batch-mode' : '') + (batchSelected ? ' is-batch-selected' : '') + '"><div class="ytps-row-avatar" data-action="' + mainAction + '" data-id="' + esc(p.id) + '" role="button" tabindex="0" title="' + mainTitle + '">' + avatarHtml + '<span class="ytps-image-fade"></span></div><div class="ytps-row-main" data-action="' + mainAction + '" data-id="' + esc(p.id) + '" role="button" tabindex="0" title="' + mainTitle + '"><div class="ytps-row-title"><strong>' + esc(p.name) + '</strong><span class="ytps-binding-inline">（' + esc(binding) + '）</span>' + (p.isDefault ? '<span class="ytps-chip">默认</span>' : '') + warnChip + '</div><div class="ytps-row-meta"><small>' + esc(note) + '</small><div class="ytps-row-primary">' + useAction + '</div></div><p>' + esc(short(p.description || '暂无描述', 800)) + '</p>' + tagsHtml + '</div>' + rightColHtml + '</article>';
  }
  personaVariantFolder(group, activeTagKeys = null, { forceExpand = false, selectedGroup = 'all' } = {}) {
    const cover = group.cover;
    const variants = group.variants || [];
    const folderKey = group.key;
    const expanded = Boolean(forceExpand || this._expandedVariantFolders?.has(folderKey));
    const activeVariant = variants.find(v => v.isCurrent) || null;
    const coverFallback = galleryFallbackUrl(cover.avatarRef, 'persona');
    const coverAvatarHtml = cover.avatarRef && !cover.avatarMissing
      ? '<img src="' + esc(cover.avatarRef) + '"' + (coverFallback ? ' data-fallback-src="' + esc(coverFallback) + '"' : '') + ' alt="">'
      : '<i class="fa-solid fa-user"></i>';
    const memberIdsAttr = variants.map(v => String(v.id || '')).filter(Boolean).join(',');
    const activeHint = activeVariant
      ? '<span class="ytps-current-state" role="status" title="当前正在使用此合辑中的分支">' + esc(activeVariant.id === cover.id ? '当前' : ('当前 · ' + short(activeVariant.title || '分支', 10))) + '</span>'
      : '<button type="button" class="ytps-btn ytps-primary" data-action="use" data-id="' + esc(cover.id) + '">用封面版</button>';
    const branchPreviewText = variants
      .map(v => (v.title || '通用原版') + (this.personaBindingLabel(v) !== '未绑定' ? ' · ' + this.personaBindingLabel(v) : ''))
      .slice(0, 4)
      .join(' / ');
    const coverNote = cover.title || '主人设封面';
    const coverTags = this.personaTagsFor(cover);
    const tagsHtml = coverTags.length
      ? '<div class="ytps-row-tags" role="list" aria-label="人设标签">' + coverTags.map(tag => this.renderTagPill(tag, { active: Boolean(activeTagKeys?.has?.(tag.name.toLocaleLowerCase())) })).join('') + '</div>'
      : '';
    const toggleLabel = expanded ? '收起版本' : ('展开 ' + variants.length + ' 版');
    const rightHtml = '<div class="ytps-row-actions ytps-folder-actions">'
      + '<button type="button" class="ytps-btn ytps-folder-expand-btn ' + (expanded ? 'is-open' : '') + '" data-action="toggle-variant-folder" data-folder-key="' + esc(folderKey) + '" aria-expanded="' + (expanded ? 'true' : 'false') + '"><i class="fa-solid fa-chevron-' + (expanded ? 'up' : 'down') + '"></i> ' + esc(toggleLabel) + '</button>'
      + '<div class="ytps-row-tools">'
      + '<button type="button" class="ytps-icon-btn" data-action="create-variant" data-id="' + esc(cover.id) + '" title="从主人设衍生新分支版本"><i class="fa-solid fa-code-branch"></i></button>'
      + '<button type="button" class="ytps-icon-btn" data-action="preview-persona" data-id="' + esc(cover.id) + '" title="完整浏览封面人设"><i class="fa-solid fa-expand"></i></button>'
      + '<button type="button" class="ytps-icon-btn" data-action="edit-persona" data-id="' + esc(cover.id) + '" title="编辑封面人设"><i class="fa-solid fa-pen"></i></button>'
      + '</div></div>';

    let drawerHtml = '';
    if (expanded) {
      const itemsHtml = variants.map(v => {
        const isCover = String(v.id) === String(cover.id);
        const vBinding = this.personaBindingLabel(v);
        const vNote = v.title || (isCover ? '通用原版 / 封面' : '未写备注');
        const vGroupName = selectedGroup === 'all' ? this.personaGroupName(v) : '';
        const vFallback = galleryFallbackUrl(v.avatarRef, 'persona');
        const vAvatar = v.avatarRef && !v.avatarMissing
          ? '<img src="' + esc(v.avatarRef) + '"' + (vFallback ? ' data-fallback-src="' + esc(vFallback) + '"' : '') + ' alt="">'
          : '<i class="fa-solid fa-user"></i>';
        const vUseBtn = v.isCurrent
          ? '<span class="ytps-current-state" role="status">当前</span>'
          : '<button type="button" class="ytps-btn ytps-primary ytps-variant-mini-btn" data-action="use" data-id="' + esc(v.id) + '">设为当前</button>';
        const coverPinBtn = isCover
          ? ''
          : '<button type="button" class="ytps-icon-btn ytps-variant-icon-btn" data-action="set-variant-cover" data-id="' + esc(v.id) + '" data-members="' + esc(memberIdsAttr) + '" title="设为合辑封面"><i class="fa-solid fa-thumbtack"></i></button>';
        return '<div class="ytps-variant-item ' + (v.isCurrent ? 'is-current' : '') + (isCover ? ' is-cover' : '') + '">'
          + '<button type="button" class="ytps-variant-avatar" data-action="preview-persona" data-id="' + esc(v.id) + '" title="点击浏览此分支完整档案">' + vAvatar + '</button>'
          + '<div class="ytps-variant-info" data-action="preview-persona" data-id="' + esc(v.id) + '" role="button" tabindex="0">'
          + '<div class="ytps-variant-head"><b>' + esc(vNote) + '</b>'
          + (isCover ? '<span class="ytps-chip ytps-variant-cover-chip">封面</span>' : '')
          + (v.isDefault ? '<span class="ytps-chip">默认</span>' : '')
          + (vGroupName && vGroupName !== '默认' ? '<span class="ytps-chip">' + esc(vGroupName) + '</span>' : '')
          + '</div>'
          + '<div class="ytps-variant-sub">' + esc(vBinding) + '</div>'
          + '<p class="ytps-variant-desc">' + esc(short(v.description || '暂无描述', 110)) + '</p>'
          + '</div>'
          + '<div class="ytps-variant-ops">'
          + vUseBtn
          + '<div class="ytps-variant-tools">'
          + coverPinBtn
          + '<button type="button" class="ytps-icon-btn ytps-variant-icon-btn" data-action="edit-persona" data-id="' + esc(v.id) + '" title="编辑此分支"><i class="fa-solid fa-pen"></i></button>'
          + '<button type="button" class="ytps-icon-btn ytps-variant-icon-btn" data-action="create-variant" data-id="' + esc(v.id) + '" title="基于此分支衍生新版本"><i class="fa-solid fa-code-branch"></i></button>'
          + '<button type="button" class="ytps-icon-btn ytps-variant-icon-btn ytps-danger" data-action="delete-persona" data-id="' + esc(v.id) + '" title="删除此分支"><i class="fa-solid fa-trash"></i></button>'
          + '</div></div></div>';
      }).join('');
      drawerHtml = '<div class="ytps-variant-drawer" role="region" aria-label="' + esc(group.name) + ' 分支版本列表">'
        + itemsHtml
        + '<div class="ytps-variant-foot">'
        + '<button type="button" class="ytps-btn ytps-variant-add-btn" data-action="create-variant" data-id="' + esc(cover.id) + '"><i class="fa-solid fa-plus"></i> 从封面新建分支版本</button>'
        + '<span class="ytps-variant-hint">各分支均为独立原生人设，可分别绑定不同角色卡</span>'
        + '</div></div>';
    }

    return '<div class="ytps-variant-folder ' + (expanded ? 'is-expanded' : '') + '">'
      + '<article class="ytps-persona-row is-variant-folder ' + (group.hasCurrent ? 'is-current' : '') + (expanded ? ' is-expanded' : '') + '">'
      + '<div class="ytps-row-avatar" data-action="toggle-variant-folder" data-folder-key="' + esc(folderKey) + '" role="button" tabindex="0" title="点击展开/收起同名分支版本">' + coverAvatarHtml + '<span class="ytps-image-fade"></span></div>'
      + '<div class="ytps-row-main" data-action="toggle-variant-folder" data-folder-key="' + esc(folderKey) + '" role="button" tabindex="0" title="点击展开/收起此人设的 ' + variants.length + ' 个分支版本">'
      + '<div class="ytps-row-title"><strong>' + esc(cover.name) + '</strong><span class="ytps-chip ytps-variant-count-pill">' + variants.length + ' 个版本</span>' + (cover.isDefault ? '<span class="ytps-chip">默认</span>' : '') + '</div>'
      + '<div class="ytps-row-meta"><small>' + esc(coverNote) + '</small><div class="ytps-row-primary">' + activeHint + '</div></div>'
      + '<p>' + esc(short(cover.description || branchPreviewText || '暂无描述', 240)) + '</p>'
      + '<div class="ytps-folder-branches-preview">' + esc(short(branchPreviewText, 90)) + '</div>'
      + tagsHtml
      + '</div>'
      + rightHtml
      + '</article>'
      + drawerHtml
      + '</div>';
  }
  editorPersona() {
    if (this.state.activeTab === 'create' || this.state.creatingPersona) return {};
    const wanted = String(this.state.editingPersonaId || this.state.current?.persona?.id || '');
    return this.state.personas.find(item => String(item.id) === wanted) || this.state.current?.persona || {};
  }
  galleryTargetPersona() {
    if (this.state.creatingPersona) return {};
    const wanted = String(this.state.editingPersonaId || this.state.current?.persona?.id || '');
    if (!wanted) return {};
    return this.state.personas.find(item => String(item.id) === wanted)
      || (String(this.state.current?.persona?.id || '') === wanted ? this.state.current.persona : {});
  }
  personaScope(id) {
    const wanted = String(id || '');
    if (String(this.state.current?.persona?.id || '') === wanted && this.state.current?.scope && this.state.current.scope !== 'none') return this.state.current.scope;
    const bindings = this.state.bindings || {};
    for (const scope of ['chat', 'card', 'global']) if (String(bindings[scope] || '') === wanted) return scope;
    return 'none';
  }
  editor() {
    const creating = this.state.activeTab === 'create' || this.state.creatingPersona === true;
    const persona = creating ? {} : this.editorPersona();
    const id = String(persona.id || '');
    const existing = this.state.editorDraft && String(this.state.editorDraft.id || '') === id ? this.state.editorDraft : null;
    if (existing && !creating && id) {
      if ((existing.name === '[Unnamed Persona]' || !existing.name) && persona.name && persona.name !== '[Unnamed Persona]') {
        existing.name = persona.name;
      }
      if (!existing.description && persona.description) {
        existing.description = persona.description;
      }
    }
    const initialTags = creating ? [] : this.personaTagsFor(persona).map(t => t.name);
    const initialTagColors = {};
    if (!creating) {
      for (const t of this.personaTagsFor(persona)) {
        initialTagColors[t.name.toLocaleLowerCase()] = t.color;
      }
    }
    const draft = existing || { id, name: persona.name || '', note: persona.title || '', description: persona.description || '', lorebook: persona.lorebook || '', tags: initialTags, tagColors: initialTagColors, tagInput: '', tagColor: PERSONA_TAG_PALETTE[initialTags.length % PERSONA_TAG_PALETTE.length] };
    if (!Array.isArray(draft.tags)) draft.tags = initialTags;
    if (!draft.tagColors || typeof draft.tagColors !== 'object') draft.tagColors = initialTagColors;
    if (!existing && (id || creating)) this.state.editorDraft = draft;
    const tagEditorField = this.renderTagEditorField(draft);
    const avatar = persona.avatarRef || '';
    const avatarFallback = galleryFallbackUrl(avatar, 'persona');
    const hasAvatarImg = Boolean(avatar && !persona.avatarMissing);
    const ambientImg = hasAvatarImg
      ? '<img class="ytps-editor-avatar-ambient" src="' + esc(avatar) + '"' + (avatarFallback ? ' data-fallback-src="' + esc(avatarFallback) + '"' : '') + ' alt="" aria-hidden="true">'
      : '';
    const portraitInner = hasAvatarImg
      ? '<img src="' + esc(avatar) + '"' + (avatarFallback ? ' data-fallback-src="' + esc(avatarFallback) + '"' : '') + ' alt="' + esc(draft.name || '人设头像') + '"><span class="ytps-image-fade"></span>'
      : '<i class="fa-solid fa-user"></i><span class="ytps-image-fade"></span>';
    const image = ambientImg + '<span class="ytps-editor-avatar-portrait">' + portraitInner + '</span>';
    if (creating) {
      const createButton = '<button class="ytps-btn ytps-primary ytps-editor-save" data-action="save-new-persona"><i class="fa-solid fa-check"></i> 创建人设</button>';
      const recent = this.state.recentCreatedPersona;
      const recentBar = recent?.id ? '<div class="ytps-create-result" role="status"><span><i class="fa-solid fa-circle-check"></i> 已创建“' + esc(recent.name || '未命名人设') + '”</span><div class="ytps-create-result-actions"><button class="ytps-btn ytps-primary" data-action="edit-persona" data-id="' + esc(recent.id) + '">立即编辑</button><button class="ytps-btn" data-action="continue-new-persona">继续新建</button></div></div>' : '';
      return '<div class="ytps-editor"><div class="ytps-editor-head"><div><span class="ytps-kicker">人设馆</span><h2>新建人设</h2><p class="ytps-muted">填写后点击“创建人设”保存。</p></div></div>' + recentBar + '<div class="ytps-editor-fields ytps-create-fields"><div class="ytps-name-note-row"><label class="ytps-field ytps-name-field"><span class="ytps-name-label"><b>名称</b></span><input class="ytps-input" data-field="editorName" value="' + esc(draft.name) + '" placeholder="人设名称"></label><label class="ytps-field ytps-note-field"><span class="ytps-name-label"><span><b>备注</b> <small>显示在头像下面</small></span>' + createButton + '</span><input class="ytps-input" data-field="editorNote" value="' + esc(draft.note) + '" placeholder="一句简短说明"></label></div><label class="ytps-field"><span>描述</span><textarea class="ytps-textarea" data-field="editorDescription" placeholder="这份人设会以什么身份进入故事？">' + esc(draft.description) + '</textarea></label>' + tagEditorField + '<p class="ytps-muted">保存后可通过“立即编辑”更换头像、设置世界书与归属。</p></div></div>';
    }
    const currentScope = this.personaScope(id);
    const scopeButton = (scope, label) => '<button class="ytps-choice ' + (currentScope === scope ? 'is-active' : '') + '" data-action="editor-bind" data-scope="' + scope + '" data-id="' + esc(id) + '">' + label + '</button>';
    const draftLorebook = String(draft.lorebook || '').trim();
    const openLorebookBtn = draftLorebook
      ? '<button class="ytps-btn ytps-quiet ytps-lorebook-open-btn" data-action="open-lorebook" data-book="' + esc(draftLorebook) + '" type="button" title="一键跳转到这本世界书"><i class="fa-solid fa-earth-asia"></i> 查看</button>'
      : '';
    const lorebookField = '<div class="ytps-field ytps-lorebook-field"><span>绑定人设世界书 <small>可留空</small></span><div class="ytps-lorebook-picker"><input class="ytps-input" data-field="editorLorebook" value="' + esc(draft.lorebook) + '" placeholder="未选择" readonly><button class="ytps-btn" data-action="choose-lorebook" data-id="' + esc(id) + '" type="button"><i class="fa-solid fa-book-open"></i> 选择</button>' + openLorebookBtn + '</div></div>';
    const saveStatus = '<span class="ytps-editor-save-state" data-state="' + esc(this._editorAutoSaveStatus || 'idle') + '">' + esc(this.editorAutoSaveLabel()) + '</span>';
    const saveButton = '<span class="ytps-editor-save-group">' + saveStatus + '<button class="ytps-btn ytps-primary ytps-editor-save" data-action="save-editor" data-id="' + esc(id) + '"><i class="fa-solid fa-check"></i> 保存修改</button></span>';
    const nativeEditButton = '<button class="ytps-btn ytps-quiet ytps-editor-native" data-action="open-native-edit" data-id="' + esc(id) + '"><i class="fa-solid fa-sliders"></i> 原生编辑</button>';
    return '<div class="ytps-editor"><div class="ytps-editor-layout"><button type="button" class="ytps-editor-avatar" data-action="editor-avatar-gallery" title="点击打开人设头像图库">' + image + '<span class="ytps-editor-avatar-hint"><i class="fa-solid fa-images"></i> 更换头像</span></button><div class="ytps-editor-fields"><div class="ytps-name-note-row"><label class="ytps-field ytps-name-field"><span class="ytps-name-label"><b>名称</b></span><input class="ytps-input" data-field="editorName" value="' + esc(draft.name) + '" placeholder="人设名称"></label><label class="ytps-field ytps-note-field"><span class="ytps-name-label"><span><b>备注</b> <small>显示在头像下面</small></span>' + saveButton + '</span><input class="ytps-input" data-field="editorNote" value="' + esc(draft.note) + '" placeholder="一句简短说明"></label></div><label class="ytps-field"><span>描述</span><textarea class="ytps-textarea" data-field="editorDescription" placeholder="这份人设会以什么身份进入故事？">' + esc(draft.description) + '</textarea></label>' + tagEditorField + lorebookField + '</div></div><section class="ytps-editor-section"><div class="ytps-section-title"><strong>常用归属</strong><span>选择后会沿用酒馆原生绑定</span>' + nativeEditButton + '</div><div class="ytps-choice-grid"><button class="ytps-choice ' + (currentScope === 'none' ? 'is-active' : '') + '" data-action="editor-unbind" data-id="' + esc(id) + '">未绑定</button>' + scopeButton('global', '默认') + scopeButton('card', '当前角色卡') + scopeButton('chat', '当前存档') + '</div></section><div class="ytps-editor-footer"><button class="ytps-btn ytps-quiet" data-action="export-persona" data-id="' + esc(id) + '"><i class="fa-solid fa-file-export"></i> 导出</button></div></div>';
  }
  buildGallerySections() {
    const sheet = this.state.gallerySheet === 'cards' ? 'cards' : 'avatars';
    const custom = this.state.gallery || [];
    const all = sheet === 'cards' ? [...(this.state.nativeGallery || []), ...custom.filter(a => a.kind === 'card')] : custom.filter(a => a.kind !== 'card');
    const q = String(this.state.assetQuery || '').toLowerCase();
    const list = all.filter(a => !q || String(a.name).toLowerCase().includes(q));
    const selected = list.find(a => String(a.id) === String(this.state.selectedAssetId || ''));
    const sheetTabs = '<div class="ytps-gallery-tabs" role="tablist"><button class="ytps-gallery-tab ' + (sheet === 'avatars' ? 'is-active' : '') + '" data-action="gallery-sheet" data-sheet="avatars" role="tab" aria-selected="' + (sheet === 'avatars') + '"><i class="fa-solid fa-user"></i><span>人设头像</span><small>上传、选择、裁切</small></button><button class="ytps-gallery-tab ' + (sheet === 'cards' ? 'is-active' : '') + '" data-action="gallery-sheet" data-sheet="cards" role="tab" aria-selected="' + (sheet === 'cards') + '"><i class="fa-solid fa-address-card"></i><span>角色卡图库</span><small>为书架联动预留</small></button></div>';
    const uploadLabel = sheet === 'avatars' ? '从相册导入素材' : '导入角色卡文件';
    const empty = sheet === 'avatars' ? '还没有头像素材。导入后会保存在图库，不会自动新建人设。' : '还没有角色卡素材；当前酒馆角色卡会自动汇总到这里。';
    const targetPersona = this.galleryTargetPersona();
    const galleryTargetId = String(targetPersona?.id || '');
    const targetName = short(targetPersona?.name || '当前人设', 18);
    const applyLabel = '裁切并设为“' + esc(targetName) + '”头像';
    const topApplyBtn = selected && sheet === 'avatars' && galleryTargetId
      ? '<button class="ytps-btn ytps-primary" data-action="upload-gallery-avatar" data-id="' + esc(selected.id) + '"><i class="fa-solid fa-crop-simple"></i> ' + applyLabel + '</button>'
      : '';
    const backLabel = galleryTargetId ? '取消并返回编辑' : '返回新建 / 编辑';
    const selectedRenameBtn = selected && selected.source !== 'native'
      ? '<button class="ytps-btn ytps-quiet ytps-gallery-sel-rename" data-action="start-rename-asset" data-id="' + esc(selected.id) + '" title="修改图片显示名称"><i class="fa-solid fa-pen"></i> 改名</button>'
      : '';
    const selectedBar = selected && sheet === 'avatars' ? '<div class="ytps-gallery-selection"><div class="ytps-gallery-selection-head"><span class="ytps-gallery-selection-name" title="' + esc(selected.name || '这张图片') + '"><i class="fa-solid fa-check"></i> 已选：' + esc(selected.name || '这张图片') + '</span>' + selectedRenameBtn + '</div>' + (galleryTargetId
      ? '<button class="ytps-btn ytps-primary" data-action="upload-gallery-avatar" data-id="' + esc(selected.id) + '"><i class="fa-solid fa-crop-simple"></i> ' + applyLabel + '</button>'
      : '<small class="ytps-muted">请先创建或选择一份人设后再应用头像；导入素材不会自动创建人设。</small>') + '</div>' : '';
    const helpText = sheet === 'avatars'
      ? (galleryTargetId
        ? '点击任意图片下方的「设为头像」（或勾选图片后点「裁切并设为头像」）即可裁切更换；直接点左上角返回不会修改原头像。'
        : '点击图片即可选中；右上角可查看原图。图片只会进入图库，不会自动创建人设；应用时仍会走酒馆原生裁切。')
      : '角色卡图片单独放置，后续可与砚台书架的封面管理联动。';
    const fitMode = this.state.galleryThumbFit === 'contain' ? 'contain' : 'smart';
    const fitToggleBtn = '<button type="button" class="ytps-btn ytps-fold-toggle ' + (fitMode === 'contain' ? 'is-active' : '') + '" data-action="toggle-gallery-fit" title="' + (fitMode === 'contain' ? '当前完整展示整张原图，点击切回智能 3:4 护脸预览' : '当前智能 3:4 护脸预览（竖图自动看脸、横图自动不裁边），点击切为全部显示完整原图') + '"><i class="fa-solid ' + (fitMode === 'contain' ? 'fa-expand' : 'fa-crop-simple') + '"></i> ' + (fitMode === 'contain' ? '全图' : '智能') + '</button>';
    const headerHtml = '<div class="ytps-gallery-back"><button class="ytps-btn ytps-quiet" data-action="gallery-back-editor"><i class="fa-solid fa-arrow-left"></i> ' + backLabel + '</button>' + topApplyBtn + '</div>' + sheetTabs + '<div class="ytps-toolbar"><input class="ytps-input" data-field="assetQuery" value="' + esc(this.state.assetQuery || '') + '" placeholder="搜索' + (sheet === 'avatars' ? '头像' : '角色卡') + '…">' + fitToggleBtn + '<button class="ytps-btn ytps-primary" data-action="import-assets"><i class="fa-solid fa-' + (sheet === 'avatars' ? 'images' : 'upload') + '"></i> ' + uploadLabel + '</button><span class="ytps-count">' + list.length + ' 项</span></div>';
    const resultsHtml = '<div class="ytps-gallery-help"><i class="fa-solid fa-circle-info"></i><span>' + helpText + '</span></div>' + selectedBar + '<div class="ytps-dropzone" data-action="import-assets"><i class="fa-solid fa-cloud-arrow-up"></i><span>拖入' + (sheet === 'avatars' ? '头像图片' : 'PNG 角色卡或 JSON') + '</span></div>' + (list.length ? '<div class="ytps-gallery-grid ' + (sheet === 'cards' ? 'is-card-sheet' : 'is-avatar-sheet') + (fitMode === 'contain' ? ' is-fit-contain' : '') + '">' + list.map(a => this.assetCard(a)).join('') + '</div>' : '<div class="ytps-empty">' + empty + '</div>');
    return { list, headerHtml, resultsHtml };
  }
  applyGalleryThumbOrientation(img) {
    if (!img || String(img.tagName || '').toUpperCase() !== 'IMG') return '';
    const thumb = img.closest?.('.ytps-asset-thumb');
    if (!thumb) return '';
    const nw = Number(img.naturalWidth || 0);
    const nh = Number(img.naturalHeight || 0);
    const orient = nw > 0 && nh > 0 ? classifyGalleryThumbOrientation(nw, nh) : '';
    const cls = thumb.classList;
    if (cls && orient) {
      cls.remove?.('is-orient-tall', 'is-orient-portrait', 'is-orient-square', 'is-orient-landscape');
      cls.add?.('is-orient-' + orient);
      if (thumb.dataset) thumb.dataset.ytpsOrient = orient;
    }
    const needBackdrop = orient === 'landscape' || this.state.galleryThumbFit === 'contain';
    const rawSrc = String(img.currentSrc || img.getAttribute?.('src') || img.src || '').trim();
    if (thumb.style) {
      if (needBackdrop && rawSrc) {
        const safeSrc = rawSrc.replace(/["\\\n\r()]/g, ch => encodeURIComponent(ch));
        thumb.style.setProperty?.('--ytps-thumb-bg', 'url("' + safeSrc + '")');
      } else {
        thumb.style.removeProperty?.('--ytps-thumb-bg');
      }
    }
    return orient;
  }
  syncGalleryThumbOrientations() {
    if (!this.root?.querySelectorAll) return;
    const imgs = this.root.querySelectorAll('.ytps-asset-thumb img');
    for (const img of imgs) {
      if (img?.complete && Number(img.naturalWidth || 0) > 0) {
        this.applyGalleryThumbOrientation(img);
      } else if (this.state.galleryThumbFit === 'contain') {
        this.applyGalleryThumbOrientation(img);
      }
    }
  }
  gallery() {
    const { headerHtml, resultsHtml } = this.buildGallerySections();
    return headerHtml + '<div class="ytps-gallery-results">' + resultsHtml + '</div>';
  }
  patchSearchResults(field) {
    if (!this.root) return false;
    if (field === 'query' && this.state.activeTab === 'library') {
      const box = this.root.querySelector?.('.ytps-library-results');
      if (!box) return false;
      const { list, totalCount, resultsHtml } = this.buildLibrarySections();
      box.innerHTML = resultsHtml;
      const countEl = this.root.querySelector?.('.ytps-toolbar .ytps-count');
      if (countEl) countEl.textContent = list.length + ' / ' + totalCount;
      return true;
    }
    if (field === 'assetQuery' && this.state.activeTab === 'gallery') {
      const box = this.root.querySelector?.('.ytps-gallery-results');
      if (!box) return false;
      const { list, resultsHtml } = this.buildGallerySections();
      box.innerHTML = resultsHtml;
      this.syncGalleryThumbOrientations();
      const countEl = this.root.querySelector?.('.ytps-toolbar .ytps-count');
      if (countEl) countEl.textContent = list.length + ' 项';
      return true;
    }
    return false;
  }
  async importFiles(files) {
    if (!files?.length) return;
    const added = await this.call('addGalleryAssets', files, this.state.gallerySheet === 'cards' ? 'card' : 'avatar');
    // Browsers do not fire change when the user chooses the same file twice.
    if (this.fileInput) this.fileInput.value = '';
    const first = Array.isArray(added) ? added[0] : null;
    if (first?.id) {
      this.state.selectedAssetId = first.id;
      this.render();
      await this.call('selectGalleryAsset', first.id);
    }
  }
  previewAsset(url, name = '图库预览', fallback = '') {
    if (!url || !this.root) return;
    this.root.querySelector('.ytps-lightbox')?.remove?.();
    const box = document.createElement('div');
    box.className = 'ytps-lightbox';
    box.innerHTML = '<button class="ytps-lightbox-close" data-action="lightbox-close" title="关闭"><i class="fa-solid fa-xmark"></i></button><figure><img src="' + esc(url) + '"' + (fallback ? ' data-fallback-src="' + esc(fallback) + '"' : '') + ' alt=""><figcaption>' + esc(name) + '</figcaption></figure>';
    this.root.appendChild(box);
  }
  closePersonaPreview() {
    if (this._previewKeyHandler) {
      document.removeEventListener?.('keydown', this._previewKeyHandler, true);
      this._previewKeyHandler = null;
    }
    this.previewOverlay?.remove?.();
    this.previewOverlay = null;
    document.getElementById?.('ytps-persona-preview-overlay')?.remove?.();
    this.root?.querySelector?.('.ytps-preview-overlay')?.remove?.();
  }
  previewPersona(id) {
    const wanted = String(id || '').trim();
    const mountParent = document.body || this.root;
    if (!wanted || !mountParent) return;
    const p =
      (this.state.personas || []).find(item => String(item.id) === wanted) ||
      (String(this.state.current?.persona?.id || '') === wanted ? this.state.current.persona : null);
    if (!p) return;

    this.closePersonaPreview();
    const binding = this.personaBindingLabel(p);
    const note = String(p.title || '').trim();
    const desc = String(p.description || '').trim();
    const lorebook = String(p.lorebook || '').trim();
    const tags = this.personaTagsFor(p);
    const avatar = p.avatarRef && !p.avatarMissing ? p.avatarRef : '';
    const avatarFallback = galleryFallbackUrl(avatar, 'persona');
    const charCount = [...desc].length;

    const ambientHtml = avatar
      ? '<img class="ytps-preview-ambient" src="' + esc(avatar) + '"' + (avatarFallback ? ' data-fallback-src="' + esc(avatarFallback) + '"' : '') + ' alt="" aria-hidden="true">'
      : '';
    const portraitHtml = avatar
      ? '<img src="' + esc(avatar) + '"' + (avatarFallback ? ' data-fallback-src="' + esc(avatarFallback) + '"' : '') + ' alt="' + esc(p.name || '人设头像') + '">'
      : '<i class="fa-solid fa-user"></i>';
    const tagsHtml = tags.length
      ? '<div class="ytps-row-tags ytps-preview-tags" role="list" aria-label="人设标签">' + tags.map(tag => this.renderTagPill(tag, { staticPill: true })).join('') + '</div>'
      : '';
    const lorebookHtml = lorebook
      ? '<button type="button" class="ytps-preview-meta-pill is-clickable" data-action="open-lorebook" data-book="' + esc(lorebook) + '" title="点击一键打开这本世界书"><i class="fa-solid fa-earth-asia" aria-hidden="true"></i><span>世界书：' + esc(lorebook) + '</span><i class="fa-solid fa-arrow-up-right-from-square ytps-lorebook-jump-arrow" aria-hidden="true"></i></button>'
      : '';
    const useBtnHtml = p.isCurrent
      ? '<span class="ytps-current-state" role="status">当前生效中</span>'
      : '<button class="ytps-btn ytps-primary" data-action="preview-use-persona" data-id="' + esc(p.id) + '" type="button">设为当前</button>';

    const overlay = document.createElement('div');
    overlay.id = 'ytps-persona-preview-overlay';
    overlay.className = 'ytps-preview-overlay';
    overlay.dataset.action = 'preview-persona-backdrop';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', (p.name || '人设') + ' · 档案详情');
    overlay.innerHTML =
      '<div class="ytps-preview-card">' +
        '<div class="ytps-preview-hero">' +
          ambientHtml +
          '<button class="ytps-preview-close" data-action="preview-persona-close" type="button" title="关闭预览" aria-label="关闭预览"><i class="fa-solid fa-xmark"></i></button>' +
          '<div class="ytps-preview-portrait">' + portraitHtml + '</div>' +
          '<div class="ytps-preview-heading">' +
            '<div class="ytps-preview-title-row"><h3>' + esc(p.name || '未命名人设') + '</h3><span class="ytps-chip">' + esc(binding) + '</span>' + (p.isDefault ? '<span class="ytps-chip">默认</span>' : '') + '</div>' +
            (note ? '<div class="ytps-preview-note">' + esc(note) + '</div>' : '') +
            tagsHtml +
            lorebookHtml +
          '</div>' +
        '</div>' +
        '<div class="ytps-preview-body">' +
          '<div class="ytps-preview-body-head"><span>人设完整设定</span><small>' + (desc ? ('共 ' + charCount + ' 字') : '暂无描述') + '</small></div>' +
          '<div class="ytps-preview-desc' + (desc ? '' : ' is-empty') + '">' + esc(desc || '这份人设还没有填写描述内容，可以点下方「去编辑」补充。') + '</div>' +
        '</div>' +
        '<div class="ytps-preview-footer">' +
          '<div class="ytps-preview-footer-left">' + useBtnHtml + '</div>' +
          '<div class="ytps-preview-footer-right">' +
            '<button class="ytps-btn" data-action="preview-edit-persona" data-id="' + esc(p.id) + '" type="button"><i class="fa-solid fa-pen"></i> 去编辑</button>' +
            '<button class="ytps-btn ytps-quiet" data-action="preview-persona-close" type="button">关闭</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    overlay.addEventListener?.('touchstart', event => { event.stopPropagation(); }, { passive: true });
    overlay.addEventListener?.('mousedown', event => { event.stopPropagation(); });
    overlay.addEventListener?.('pointerdown', event => { event.stopPropagation(); });
    overlay.addEventListener?.('click', event => this.onClick(event));
    overlay.addEventListener?.('error', event => {
      const image = event.target;
      if (image?.tagName !== 'IMG' || image.dataset?.ytpsFallbackTried !== undefined) return;
      const fallback = image.dataset?.fallbackSrc;
      if (!fallback || image.src === fallback) return;
      image.dataset.ytpsFallbackTried = '1';
      image.src = fallback;
    }, true);

    this.previewOverlay = overlay;
    this._previewOpenedAt = Date.now();
    mountParent.appendChild(overlay);
    this._previewKeyHandler = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.closePersonaPreview();
      }
    };
    document.addEventListener?.('keydown', this._previewKeyHandler, true);
  }
  assetCard(a) {
    const selected = this.state.selectedAssetId && String(this.state.selectedAssetId) === String(a.id);
    const isNative = a.source === 'native';
    // Shared host settings intentionally omit Blob URLs. Keep a hosted or
    // thumbnail URL usable in the immediate render while local bytes hydrate.
    const imageUrl = a.url || a.remoteUrl || a.previewUrl || a.thumbnailUrl || '';
    const fallback = galleryFallbackUrl(imageUrl, isNative ? 'avatar' : 'persona');
    const preview = imageUrl ? '<button class="ytps-asset-preview" data-action="preview-asset" data-url="' + esc(imageUrl) + '" data-fallback="' + esc(fallback) + '" data-name="' + esc(a.name || '') + '" title="查看原图"><i class="fa-solid fa-expand"></i></button>' : '';
    const image = imageUrl ? '<img src="' + esc(imageUrl) + '"' + (fallback ? ' data-fallback-src="' + esc(fallback) + '"' : '') + ' alt="">' : '<i class="fa-solid ' + (a.kind === 'card' ? 'fa-address-card' : 'fa-image') + '"></i>';
    const canApplyAvatar = !isNative && a.kind !== 'card' && Boolean(this.galleryTargetPersona()?.id);
    const applyBtn = canApplyAvatar ? '<button class="ytps-asset-use" data-action="upload-gallery-avatar" data-id="' + esc(a.id) + '" title="裁切并设为当前编辑人设的头像"><i class="fa-solid fa-crop-simple"></i> 设为头像</button>' : '';
    const isRenaming = !isNative && String(this.state.renamingAssetId || '') === String(a.id);
    const nameBlock = isRenaming
      ? '<div class="ytps-asset-rename-form"><input class="ytps-input ytps-asset-rename-input" data-field="renamingAssetDraft" data-id="' + esc(a.id) + '" maxlength="80" value="' + esc(this.state.renamingAssetDraft ?? a.name ?? '') + '" placeholder="输入图片名称"><div class="ytps-asset-rename-actions"><button class="ytps-btn ytps-primary ytps-asset-rename-save" data-action="save-rename-asset" data-id="' + esc(a.id) + '" type="button">保存</button><button class="ytps-btn ytps-quiet ytps-asset-rename-cancel" data-action="cancel-rename-asset" type="button">取消</button></div></div>'
      : '<div class="ytps-asset-name-row"><b title="' + esc(a.name || '') + '">' + esc(a.name || '') + '</b>' + (!isNative ? '<button class="ytps-asset-rename-btn" data-action="start-rename-asset" data-id="' + esc(a.id) + '" type="button" title="给图片改名" aria-label="给图片改名"><i class="fa-solid fa-pen"></i></button>' : '') + '</div>';
    return '<article class="ytps-asset ' + (selected ? 'is-selected' : '') + ' ' + (isNative ? 'is-native' : '') + '"><button class="ytps-asset-select" data-action="select-asset" data-id="' + esc(a.id) + '" title="' + (isNative ? '选择此图' : '选用此图') + '">' + (selected ? '<i class="fa-solid fa-check"></i>' : '<i class="fa-solid fa-' + (isNative ? 'eye' : 'check') + '"></i>') + '</button>' + preview + '<div class="ytps-asset-thumb" data-action="select-asset" data-id="' + esc(a.id) + '" title="点击选择这张图">' + image + '</div><div class="ytps-asset-meta">' + nameBlock + '<small>' + (isNative ? '酒馆角色卡' : a.kind === 'card' ? '角色卡文件' : a.isStarter ? '内置体验图 · 可删除' : '头像素材') + '</small>' + applyBtn + '</div>' + (!isNative ? '<button class="ytps-remove" data-action="remove-asset" data-id="' + esc(a.id) + '" title="移除素材"><i class="fa-solid fa-xmark"></i></button>' : '') + '</article>';
  }
  assistantTurns() {
    const threads = this.state.assistantThreads && typeof this.state.assistantThreads === 'object' ? this.state.assistantThreads : {};
    const active = threads[this.state.assistantActiveThreadKey];
    // Never fall back to the newest thread. A newest thread can belong to a
    // different card/chat and made the mobile page appear to switch personas.
    if (!active || !this.threadMatchesCurrentTarget(active)) return [];
    return Array.isArray(active.turns) ? active.turns : [];
  }
  cleanHistoricalTurn(turn) {
    const rawAnswer = String(turn?.assistant || turn?.reply || turn?.summary || '').trim();
    const storedProposals = Array.isArray(turn?.proposals) ? turn.proposals : [];
    if (rawAnswer && (/^\s*[\[{]/.test(rawAnswer) || /"(?:mode|reply|candidates)"\s*:/.test(rawAnswer) || /<milo_(?:reply|persona)\b/i.test(rawAnswer))) {
      const preview = extractJsonPreview(rawAnswer, turn?.mode || 'chat');
      if ((preview.isJson || preview.isTag) && (preview.reply || preview.candidates.length)) {
        let reply = preview.reply;
        if (!preview.complete && reply && !preview.candidates.length && !reply.includes('⚠️')) {
          reply += '\n\n（⚠️ 上次接口返回在此处中断，以上为已接收到的内容）';
        }
        return { reply, proposals: storedProposals.length ? storedProposals : preview.candidates };
      }
    }
    return { reply: rawAnswer, proposals: storedProposals };
  }
  turnFallbackProposals(turns = [], turnIndex = -1) {
    if (turnIndex < 0 || turnIndex !== turns.length - 1) return [];
    const latestTurn = turns[turnIndex];
    if (!latestTurn || latestTurn.mode === 'chat' || latestTurn.mode === 'explain' || Array.isArray(latestTurn.proposals)) return [];
    const latestAnswer = String(latestTurn.assistant || '');
    if (/人设\s*[12]\s*[·:：]/.test(latestAnswer)) return [];
    const currentTarget = this.currentTargetKey();
    const draft = (this.state.drafts || []).find(item => item?.targetKey && item.targetKey === currentTarget);
    return this.state.suggestions?.length ? this.state.suggestions : (draft?.candidates || []);
  }
  candidateAt(turnIndex, candIndex) {
    const turns = this.assistantTurns();
    const turn = turns[turnIndex];
    if (!turn) return null;
    const cleaned = this.cleanHistoricalTurn(turn);
    const list = cleaned.proposals.length ? cleaned.proposals : this.turnFallbackProposals(turns, turnIndex);
    return list[candIndex] || null;
  }
  findMatchingImportedPersona(candidate, turnKey, candIndex) {
    const cacheKey = `${turnKey}:${candIndex}`;
    const cached = this.state.importedCandidates?.[cacheKey];
    const personas = Array.isArray(this.state.personas) ? this.state.personas : [];
    const currentId = String(this.state.current?.persona?.id || '');
    if (cached?.id) {
      const found = personas.find(item => String(item?.id || '') === String(cached.id));
      if (found) return { id: found.id, name: found.name || cached.name, isCurrent: currentId === String(found.id) };
    }
    const body = String(candidate?.persona || candidate?.description || '').trim();
    if (body.length >= 24) {
      const head = body.slice(0, 64);
      const matched = personas.find(item => String(item?.description || '').trim().slice(0, 64) === head);
      if (matched) return { id: matched.id, name: matched.name, isCurrent: currentId === String(matched.id) };
    }
    return null;
  }
  renderProposalCards(candidates = [], { turnKey = 'live', turnIndex = -1, streaming = false, refineSourceId = '' } = {}) {
    if (!Array.isArray(candidates) || !candidates.length) return '';
    const hasActiveCard = Boolean(this.state.target?.cardKey && this.state.target.cardKey !== 'no-card');
    const inheritId = String(refineSourceId || (this.state.refineCurrentPersona ? this.state.current?.persona?.id : '') || '').trim();
    const cards = candidates.slice(0, 2).map((item, idx) => {
      const name = inferCandidateName(item, idx);
      const title = String(item?.title || ('方向 ' + (idx + 1))).trim();
      const body = String(item?.persona || item?.description || item?.concept || '').trim();
      if (!title && !body) return '';
      const imported = !streaming && turnIndex >= 0 ? this.findMatchingImportedPersona(item, turnKey, idx) : null;
      let actionsHtml = '';
      if (!streaming && body && turnIndex >= 0) {
        if (imported) {
          const cachedMeta = this.state.importedCandidates?.[`${turnKey}:${idx}`];
          const alreadyBoundCard = Boolean(cachedMeta?.boundCard);
          actionsHtml = '<div class="ytps-ai-proposal-actions">'
            + '<span class="ytps-ai-imported-badge"><i class="fa-solid fa-circle-check"></i> ' + (alreadyBoundCard ? '已导入并绑给当前角色' : imported.isCurrent ? '已导入并启用' : '已存入档案') + ' · ' + esc(imported.name) + '</span>'
            + (hasActiveCard && !alreadyBoundCard ? '<button class="ytps-btn ytps-primary ytps-proposal-btn" data-action="bind-candidate-card" data-id="' + esc(imported.id) + '" data-turn-key="' + esc(turnKey) + '" data-cand="' + idx + '"><i class="fa-solid fa-link"></i> 绑给当前角色</button>' : '')
            + (!imported.isCurrent ? '<button class="ytps-btn ytps-primary ytps-proposal-btn" data-action="use" data-id="' + esc(imported.id) + '"><i class="fa-solid fa-check"></i> 设为当前</button>' : '')
            + '<button class="ytps-btn ytps-proposal-btn" data-action="open-editor" data-id="' + esc(imported.id) + '"><i class="fa-solid fa-pen-to-square"></i> 编辑 / 换头像</button>'
            + '<button class="ytps-btn ytps-quiet ytps-proposal-btn" data-action="copy-candidate" data-turn="' + turnIndex + '" data-cand="' + idx + '"><i class="fa-regular fa-copy"></i> 复制</button>'
            + '</div>';
        } else {
          const inheritAttr = inheritId ? ' data-inherit-from="' + esc(inheritId) + '"' : '';
          actionsHtml = '<div class="ytps-ai-proposal-actions">'
            + (hasActiveCard ? '<button class="ytps-btn ytps-primary ytps-proposal-btn" data-action="import-candidate" data-turn="' + turnIndex + '" data-cand="' + idx + '" data-turn-key="' + esc(turnKey) + '" data-activate="1" data-bind-card="1"' + inheritAttr + '><i class="fa-solid fa-link"></i> 导入并绑给当前角色</button>' : '')
            + '<button class="ytps-btn ' + (hasActiveCard ? '' : 'ytps-primary ') + 'ytps-proposal-btn" data-action="import-candidate" data-turn="' + turnIndex + '" data-cand="' + idx + '" data-turn-key="' + esc(turnKey) + '" data-activate="1"' + inheritAttr + '><i class="fa-solid fa-user-check"></i> 导入酒馆并启用</button>'
            + '<button class="ytps-btn ytps-proposal-btn" data-action="import-candidate" data-turn="' + turnIndex + '" data-cand="' + idx + '" data-turn-key="' + esc(turnKey) + '" data-activate="0"' + inheritAttr + '><i class="fa-solid fa-folder-plus"></i> 仅存入档案</button>'
            + '<button class="ytps-btn ytps-quiet ytps-proposal-btn" data-action="copy-candidate" data-turn="' + turnIndex + '" data-cand="' + idx + '"><i class="fa-regular fa-copy"></i> 复制正文</button>'
            + '</div>';
        }
      }
      return '<div class="ytps-ai-proposal-card">'
        + '<div class="ytps-ai-proposal-head"><span class="ytps-ai-proposal-badge">人设 ' + (idx + 1) + '</span><strong class="ytps-ai-proposal-name">' + esc(name) + '</strong>' + (title && title !== name ? '<span class="ytps-ai-proposal-title">' + esc(title) + '</span>' : '') + '</div>'
        + '<div class="ytps-ai-proposal-body">' + esc(body || (streaming ? '正在落笔人设正文…' : '')) + '</div>'
        + actionsHtml
        + '</div>';
    }).filter(Boolean).join('');
    return cards ? '<div class="ytps-ai-proposals">' + cards + '</div>' : '';
  }
  assistantRound(turn, turnIndex, fallbackCandidates = [], totalTurns = 0) {
    const user = String(turn?.user || '').trim();
    const cleaned = this.cleanHistoricalTurn(turn);
    const answer = cleaned.reply;
    const proposals = cleaned.proposals.length ? cleaned.proposals : fallbackCandidates;
    const turnKey = String(turn?.turnId || turn?.at || ('turn_' + turnIndex));
    const cardsHtml = this.renderProposalCards(proposals, { turnKey, turnIndex, streaming: false, refineSourceId: String(turn?.refineSourceId || '') });
    if (!user && !answer && !cardsHtml) return '';
    const isLatest = totalTurns > 0 && turnIndex === totalTurns - 1;
    const regenBtnHtml = user
      ? '<button type="button" class="ytps-ai-turn-regen" data-action="regenerate-assistant-turn" data-turn="' + turnIndex + '" data-turn-key="' + esc(turnKey) + '" title="' + (isLatest ? '按本轮提问原地重新生成' : '沿用本轮提问重新生成一版') + '"' + (this.state.aiBusy ? ' disabled' : '') + '><i class="fa-solid fa-rotate-right"></i> 重新生成</button>'
      : '';
    const turnBarHtml = '<div class="ytps-ai-turn-bar">'
      + '<span class="ytps-ai-turn-index">第 ' + (turnIndex + 1) + ' 轮</span>'
      + '<span class="ytps-ai-turn-actions">'
      + regenBtnHtml
      + '<button type="button" class="ytps-ai-turn-del" data-action="delete-assistant-turn" data-turn="' + turnIndex + '" data-turn-key="' + esc(turnKey) + '" title="删除这一轮对话与候选（不影响已导入的人设）"' + (this.state.aiBusy ? ' disabled' : '') + '><i class="fa-regular fa-trash-can"></i> 删除本轮</button>'
      + '</span>'
      + '</div>';
    return '<article class="ytps-ai-turn">'
      + turnBarHtml
      + (user ? '<div class="ytps-ai-bubble ytps-ai-user"><b>你</b><p>' + esc(short(user, 2400)) + '</p></div>' : '')
      + (answer ? '<div class="ytps-ai-bubble ytps-ai-assistant"><b>Milo</b><p>' + esc(answer) + '</p></div>' : '')
      + cardsHtml
      + '</article>';
  }
  streamingTurnInnerHtml(streaming = this.state.aiStreaming) {
    if (!streaming) return '';
    const user = String(streaming.user || '').trim();
    const reply = String(streaming.reply || '').trim();
    const cardsHtml = this.renderProposalCards(streaming.candidates || [], { turnKey: 'streaming', turnIndex: -1, streaming: true });
    const statusText = cardsHtml ? '正在撰写候选人设档案…' : (reply ? 'Milo 正在往下写…' : 'Milo 正在看剧本构思…');
    const dots = '<div class="ytps-ai-inline-thinking"><span></span><span></span><span></span><em>' + statusText + '</em></div>';
    return (user ? '<div class="ytps-ai-bubble ytps-ai-user"><b>你</b><p>' + esc(short(user, 2400)) + '</p></div>' : '')
      + '<div class="ytps-ai-bubble ytps-ai-assistant"><b>Milo</b>' + (reply ? '<p>' + esc(reply) + '</p>' : '') + dots + '</div>'
      + cardsHtml;
  }
  updateStreamingDom() {
    if (!this.root || this.state.activeTab !== 'assistant' || !this.state.aiStreaming) return;
    const history = this.root.querySelector('.ytps-ai-history');
    const container = this.root.querySelector('.ytps-ai-streaming-turn');
    if (!container) {
      this.render();
      return;
    }
    const nearBottom = history ? (history.scrollHeight - history.scrollTop - history.clientHeight < 110) : true;
    container.innerHTML = this.streamingTurnInnerHtml(this.state.aiStreaming);
    if (history && nearBottom) history.scrollTop = history.scrollHeight;
  }
  async copyText(text) {
    const value = String(text || '').trim();
    if (!value) return false;
    try {
      if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(value);
        return true;
      }
    } catch (_) { /* fallback below */ }
    try {
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', 'readonly');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return Boolean(ok);
    } catch (_) {
      return false;
    }
  }
  assistant() {
    const turns = this.assistantTurns();
    const streamingHtml = this.state.aiStreaming ? '<article class="ytps-ai-turn ytps-ai-streaming-turn">' + this.streamingTurnInnerHtml(this.state.aiStreaming) + '</article>' : '';
    const hasContent = turns.length > 0 || Boolean(streamingHtml);
    const history = hasContent
      ? '<div class="ytps-ai-history">' + turns.map((turn, idx) => this.assistantRound(turn, idx, this.turnFallbackProposals(turns, idx), turns.length)).join('') + streamingHtml + '</div>'
      : '<div class="ytps-empty ytps-ai-empty">还没有片场对话。写下你想让 User 进入故事的感觉，Milo 会给你两条可以直接导入酒馆开拍的路。</div>';
    const busyNotice = (this.state.aiBusy && !this.state.aiStreaming)
      ? '<div class="ytps-ai-thinking"><span></span><span></span><span></span><em>Milo 正在看剧本…</em></div>'
      : '';
    const errorNotice = (!this.state.aiBusy && this.state.aiError)
      ? '<div class="ytps-ai-error-banner" role="alert"><i class="fa-solid fa-circle-exclamation"></i><span>' + esc(this.state.aiError) + '</span><button type="button" class="ytps-icon-btn" data-action="dismiss-ai-error" title="关闭提示"><i class="fa-solid fa-xmark"></i></button></div>'
      : '';
    const primaryActionBtn = this.state.aiBusy
      ? '<button class="ytps-btn ytps-danger ytps-ai-send" data-action="assistant-stop"><i class="fa-solid fa-stop"></i> 停止</button>'
      : '<button class="ytps-btn ytps-primary ytps-ai-send" data-action="assistant-send"><i class="fa-solid fa-paper-plane"></i> 发送</button>';
    const curPersona = this.state.current?.persona || this.state.native || {};
    const curPersonaName = String(curPersona?.name || '').trim();
    const hasCurPersona = Boolean(curPersona?.id || curPersonaName);
    const refineChecked = Boolean(hasCurPersona && this.state.refineCurrentPersona === true);
    const refineBarHtml = hasCurPersona
      ? '<label class="ytps-ai-refine-bar' + (refineChecked ? ' is-active' : '') + '" title="锁定当前生效人设的名字与核心底色，仅按当前角色卡背景微调身份与关系，导入时自动沿用原头像与标签"><input type="checkbox" data-field="refineCurrentPersona" ' + (refineChecked ? 'checked' : '') + '><span class="ytps-ai-refine-copy"><b>保留当前人设微调</b><small>以「' + esc(short(curPersonaName || '当前人设', 14)) + '」为母版，按当前角色微调并可一键绑定</small></span></label>'
      : '';
    const customTpls = normalizeCustomTemplates(this.state.assistantTemplates);
    const activeTpl = resolvePersonaTemplate(this.state.assistantTemplateId || 'auto', customTpls);
    const selectedVibes = Array.isArray(this.state.assistantVibes) ? this.state.assistantVibes : [];
    const tplPanelOpen = Boolean(this.state.tplPanelOpen);
    const tplEditorOpen = Boolean(tplPanelOpen && this.state.tplEditorOpen);
    const allTplItems = [
      ...BUILTIN_PERSONA_TEMPLATES.map(t => ({ ...t, isCustom: false })),
      ...customTpls.map(t => ({ ...t, isCustom: true })),
    ];
    const helpTarget = this.state.tplHelpId ? allTplItems.find(t => t.id === this.state.tplHelpId) || null : null;

    let tplDrawerHtml = '';
    if (tplPanelOpen) {
      const gridCardsHtml = allTplItems.map(tpl => {
        const isOn = activeTpl.id === tpl.id;
        const isHelpOn = helpTarget?.id === tpl.id;
        return '<div class="ytps-ai-tpl-cell' + (isOn ? ' is-active' : '') + '">'
          + '<button type="button" class="ytps-ai-tpl-pick" data-action="select-assistant-template" data-tpl-id="' + esc(tpl.id) + '">'
          + '<span class="ytps-ai-tpl-dot"></span>'
          + '<span class="ytps-ai-tpl-name">' + esc(tpl.name) + '</span>'
          + (tpl.isCustom ? '<span class="ytps-ai-tpl-tag is-custom">自建</span>' : '')
          + '</button>'
          + '<button type="button" class="ytps-ai-tpl-help-btn' + (isHelpOn ? ' is-active' : '') + '" data-action="toggle-tpl-help" data-tpl-id="' + esc(tpl.id) + '" title="查看「' + esc(tpl.name) + '」说明" aria-label="查看说明">?</button>'
          + '</div>';
      }).join('');

      let helpBoxHtml = '';
      if (helpTarget) {
        const descText = helpTarget.isCustom
          ? (helpTarget.guide || short(String(helpTarget.skeleton || '').replace(/\s+/g, ' '), 80) || '你的自定义人设模板')
          : (helpTarget.shortDesc || '');
        const delConfirm = this.state.confirmDeleteTplId === helpTarget.id;
        const customOpsHtml = helpTarget.isCustom
          ? '<div class="ytps-ai-tpl-help-ops">'
            + '<button type="button" class="ytps-ai-tpl-mini-btn" data-action="open-tpl-editor" data-tpl-id="' + esc(helpTarget.id) + '">编辑</button>'
            + (delConfirm
              ? '<button type="button" class="ytps-ai-tpl-mini-btn is-danger" data-action="delete-tpl-confirm" data-tpl-id="' + esc(helpTarget.id) + '">确认删?</button><button type="button" class="ytps-ai-tpl-mini-btn" data-action="delete-tpl-cancel">取消</button>'
              : '<button type="button" class="ytps-ai-tpl-mini-btn is-danger" data-action="delete-tpl-ask" data-tpl-id="' + esc(helpTarget.id) + '">删除</button>')
            + '</div>'
          : '';
        helpBoxHtml = '<div class="ytps-ai-tpl-help-box">'
          + '<div class="ytps-ai-tpl-help-copy"><b>' + esc(helpTarget.name) + '</b><span>' + esc(descText) + '</span></div>'
          + customOpsHtml
          + '</div>';
      }

      let tplEditorHtml = '';
      if (tplEditorOpen) {
        const draft = this.state.tplEditorDraft || { id: '', name: '', guide: '', skeleton: '' };
        const seedOptions = '<option value="">可选：套用内置模板骨架作为底板…</option>'
          + BUILTIN_PERSONA_TEMPLATES.filter(t => t.skeleton).map(t => '<option value="' + esc(t.id) + '">套用「' + esc(t.name) + '」</option>').join('');
        tplEditorHtml = '<div class="ytps-ai-tpl-editor">'
          + '<div class="ytps-ai-tpl-ed-head"><b>' + (draft.id ? '编辑自定义模板' : '新建自定义模板') + '</b><button type="button" class="ytps-ai-tpl-mini-btn" data-action="close-tpl-editor">取消</button></div>'
          + '<div class="ytps-ai-tpl-ed-field"><label>模板名称</label><input class="ytps-input" type="text" data-field="tplDraftName" maxlength="32" placeholder="例如：我常用的古风人设" value="' + esc(draft.name || '') + '"></div>'
          + '<div class="ytps-ai-tpl-ed-field"><label>写法偏好（选填）</label><input class="ytps-input" type="text" data-field="tplDraftGuide" maxlength="600" placeholder="例如：多写外貌细节和说话口癖，别太苦情" value="' + esc(draft.guide || '') + '"></div>'
          + '<div class="ytps-ai-tpl-ed-field"><label>人设骨架（粘贴你惯用的栏位或格式）</label><select class="ytps-input ytps-ai-tpl-seed-select" data-field="tplSeedSelect">' + seedOptions + '</select><textarea class="ytps-textarea ytps-ai-tpl-skeleton" data-field="tplDraftSkeleton" rows="5" placeholder="例如：\n【姓名与身份】\n【外貌与穿着】\n【性格与反差】\n【习惯与雷点】\n【和 char 的关系起点】">' + esc(draft.skeleton || '') + '</textarea></div>'
          + '<div class="ytps-ai-tpl-ed-foot"><button type="button" class="ytps-btn ytps-primary" data-action="save-tpl-draft">保存并启用</button><button type="button" class="ytps-btn ytps-quiet" data-action="close-tpl-editor">收起</button></div>'
          + '</div>';
      }

      tplDrawerHtml = '<div class="ytps-ai-tpl-drawer">'
        + '<div class="ytps-ai-tpl-grid">' + gridCardsHtml + '</div>'
        + helpBoxHtml
        + '<div class="ytps-ai-tpl-drawer-foot">'
        + '<button type="button" class="ytps-ai-tpl-add-btn' + (tplEditorOpen ? ' is-active' : '') + '" data-action="open-tpl-editor" data-tpl-id=""><i class="fa-solid fa-' + (tplEditorOpen ? 'minus' : 'plus') + '"></i> ' + (tplEditorOpen ? '收起新建表单' : '新建自定义模板') + '</button>'
        + '</div>'
        + tplEditorHtml
        + '</div>';
    }

    const tplBarHtml = '<div class="ytps-ai-tpl-bar' + (tplPanelOpen ? ' is-open' : '') + '">'
      + '<button type="button" class="ytps-ai-tpl-toggle" data-action="toggle-tpl-panel" aria-expanded="' + (tplPanelOpen ? 'true' : 'false') + '">'
      + '<span class="ytps-ai-tpl-toggle-left"><i class="fa-solid fa-layer-group"></i><span>输出模板：<b>' + esc(activeTpl.name) + '</b></span></span>'
      + '<span class="ytps-ai-tpl-toggle-right">' + (tplPanelOpen ? '收起 ▴' : '切换 / 自定义 ▾') + '</span>'
      + '</button>'
      + tplDrawerHtml
      + '</div>';

    const vibeCatalog = normalizeVibeChips(this.state.assistantVibeChips);
    const vibeManageOpen = Boolean(this.state.vibeManageOpen);
    const vibePillsHtml = vibeCatalog.map(v => {
      if (vibeManageOpen) {
        return '<span class="ytps-ai-vibe-edit-chip" title="' + esc(v.hint || v.label) + '"><span>' + esc(v.label) + '</span><button type="button" class="ytps-ai-vibe-del-btn" data-action="delete-assistant-vibe" data-vibe-id="' + esc(v.id) + '" title="删除标签「' + esc(v.label) + '」" aria-label="删除">×</button></span>';
      }
      return '<button type="button" class="ytps-ai-vibe-pill' + (selectedVibes.includes(v.id) ? ' is-active' : '') + '" data-action="toggle-assistant-vibe" data-vibe-id="' + esc(v.id) + '" title="' + esc(v.hint || ('按「' + v.label + '」方向构思')) + '">' + esc(v.label) + '</button>';
    }).join('');
    const vibeAddFormHtml = vibeManageOpen
      ? '<div class="ytps-ai-vibe-editor">'
        + '<div class="ytps-ai-vibe-ed-inputs">'
        + '<input class="ytps-input ytps-ai-vibe-input-label" type="text" data-field="vibeDraftLabel" maxlength="18" placeholder="新标签名（如：公U / 恶役 / 万人迷）" value="' + esc(this.state.vibeDraftLabel || '') + '">'
        + '<input class="ytps-input ytps-ai-vibe-input-hint" type="text" data-field="vibeDraftHint" maxlength="320" placeholder="说明（选填，留空按标签名理解）" value="' + esc(this.state.vibeDraftHint || '') + '">'
        + '</div>'
        + '<div class="ytps-ai-vibe-ed-foot">'
        + '<button type="button" class="ytps-ai-tpl-mini-btn" data-action="add-assistant-vibe"><i class="fa-solid fa-plus"></i> 添加标签</button>'
        + '<span class="ytps-ai-vibe-ed-right"><button type="button" class="ytps-ai-tpl-mini-btn" data-action="reset-assistant-vibes">恢复默认</button><button type="button" class="ytps-ai-tpl-mini-btn is-primary" data-action="toggle-vibe-manage">完成</button></span>'
        + '</div></div>'
      : '';
    const vibeBarHtml = '<div class="ytps-ai-vibe-bar' + (vibeManageOpen ? ' is-editing' : '') + '"><div class="ytps-ai-vibe-row"><span class="ytps-ai-vibe-label">灵感</span><div class="ytps-ai-vibe-pills">'
      + vibePillsHtml
      + (vibeCatalog.length === 0 ? '<span class="ytps-ai-vibe-empty">暂无标签</span>' : '')
      + '<button type="button" class="ytps-ai-vibe-edit-btn' + (vibeManageOpen ? ' is-active' : '') + '" data-action="toggle-vibe-manage" title="' + (vibeManageOpen ? '完成编辑灵感标签' : '自定义增删灵感标签') + '">' + (vibeManageOpen ? '完成' : '<i class="fa-solid fa-pen"></i>') + '</button>'
      + '</div></div>' + vibeAddFormHtml + '</div>';

    const promptPlaceholder = refineChecked
      ? (turns.length
        ? '继续微调「' + (curPersonaName || '当前人设') + '」：写下想调整的地方，直接点发送即可……'
        : '基于「' + (curPersonaName || '当前人设') + '」按当前角色微调：写下想调整的身份或关系（留空直接点发送也会给出两版微调方案）……')
      : (selectedVibes.length
        ? '已选灵感可直接点发送，也可以再补一句想要的身份或氛围……'
        : (turns.length
          ? '继续和 Milo 聊：告诉他哪一版想怎么改（如“第1版换个职业，性格再松弛点”）……'
          : '请和 Milo 描述一下你想要的人设感觉，或直接点上方灵感标签开拍……'));
    let auxBadgeHtml = '';
    try {
      const stMate = globalThis?.[Symbol.for('yantai.control.registry.v1')]?.modules?.get?.('st-mate');
      const auxInfo = typeof stMate?.inspectAuxChannel === 'function' ? stMate.inspectAuxChannel() : null;
      if (auxInfo && (auxInfo.channelType === 'aux' || auxInfo.mode === 'station')) {
        const auxLabel = auxInfo.badgeLabel || (auxInfo.model ? `副通道 · ${auxInfo.model}` : '伴侣副通道');
        auxBadgeHtml = '<span class="ytps-ai-aux-pill" title="' + esc(auxInfo.detailLabel || '已接入 SillyTavern 伴侣副 API 通道') + '">' + esc(short(auxLabel, 26)) + '</span>';
      }
    } catch (_) { /* ignore */ }
    const introHtml = hasContent
      ? ''
      : '<p class="ytps-muted ytps-ai-intro">和 Milo 聊聊你想带进故事的人设感觉，支持自由切换输出模板或保存你的专属骨架，定稿后一键导入酒馆人设。</p>';
    return '<div class="ytps-ai-shell ytps-ai-modern"><section class="ytps-panel ytps-ai-chat-panel"><div class="ytps-panel-title"><i class="fa-solid fa-wand-magic-sparkles"></i><b>Milo</b><span>砚台片场搭档</span>' + auxBadgeHtml + '<button class="ytps-icon-btn" data-action="assistant-info" title="使用说明"><i class="fa-solid fa-circle-info"></i></button></div>' + introHtml + '<div class="ytps-checks ytps-ai-sources"><span class="ytps-ai-sources-label">本轮资料</span><label title="发送当前角色卡摘要，以及当前生效人设的姓名、备注和描述"><input type="checkbox" data-field="includeCard" ' + (this.state.includeCard !== false ? 'checked' : '') + '> 角色卡摘要</label><label title="如果当前酒馆版本提供了活动世界书，就发送截取后的资料"><input type="checkbox" data-field="includeWorld" ' + (this.state.includeWorld === true ? 'checked' : '') + '> 相关世界书</label><label title="发送当前存档最近几条消息的短摘录"><input type="checkbox" data-field="includeChat" ' + (this.state.includeChat === true ? 'checked' : '') + '> 当前存档片段</label><label title="默认关闭（纯净独立生成）。开启后会借用酒馆当前激活预设的语境与破限条目，并在末尾切入人设馆任务（适合想走自家预设文风或缓解严审拦截时开启）"><input type="checkbox" data-field="assistantUseActivePreset" ' + (this.state.assistantUseActivePreset === true ? 'checked' : '') + '> 沿用当前预设</label></div>' + tplBarHtml + refineBarHtml + history + busyNotice + errorNotice + '<div class="ytps-ai-composer">' + vibeBarHtml + '<textarea class="ytps-textarea ytps-ai-input" data-field="aiPrompt" placeholder="' + esc(promptPlaceholder) + '">' + esc(this.state.aiPrompt || '') + '</textarea><div class="ytps-ai-compose-row"><button class="ytps-btn ytps-quiet" data-action="clear-assistant" ' + (this.state.aiBusy ? 'disabled' : '') + '>清空记录</button>' + primaryActionBtn + '</div></div></section></div>';
  }
  async onClick(event) {
    const el = event.target.closest('[data-action]');
    const inScope = Boolean(
      el && (this.root?.contains?.(el) || this.previewOverlay?.contains?.(el)),
    );
    if (!inScope) return;
    if (el.dataset.action === 'preview-persona-backdrop' && event.target !== el) return;
    event.preventDefault();
    event.stopPropagation();
    const action = el.dataset.action;
    if (action === 'close') return this.call('close');
    if (action === 'trigger-external-tool') {
      const key = String(el.dataset.extKey || '').trim();
      const target = this._externalToolEls?.get(key) || (key ? document.getElementById?.(key) : null);
      if (target && (target.disabled === true || (typeof target.hasAttribute === 'function' && target.hasAttribute('disabled')))) {
        this.options.report?.(
          key === 'persona_tweaker_widget'
            ? '请先进入任意角色卡或群聊，再管理设定微调。'
            : '当前状态下该第三方插件按钮暂不可用。',
          'info',
        );
        return;
      }
      if (target && typeof target.click === 'function') {
        target.click();
        this.call('onExternalToolTriggered', key, String(target.id || '')).catch(() => {});
      } else {
        this.options.report?.('未找到该第三方插件按钮，请刷新后重试。', 'warning');
      }
      return;
    }
    if (action === 'filter-persona-tag') {
      const tag = String(el.dataset.tag || '').trim();
      if (!tag) return;
      const lower = tag.toLocaleLowerCase();
      const prev = normalizePersonaTagList(this.state.libraryTags);
      const exists = prev.some(item => item.toLocaleLowerCase() === lower);
      const next = exists ? prev.filter(item => item.toLocaleLowerCase() !== lower) : [...prev, tag];
      this.state.libraryTags = next;
      this.setLocalUi({ libraryTags: next });
      this.render();
      this.call('setLibraryTags', next).catch(() => {});
      return;
    }
    if (action === 'clear-tag-filter') {
      this.state.libraryTags = [];
      this.setLocalUi({ libraryTags: [] });
      this.render();
      this.call('setLibraryTags', []).catch(() => {});
      return;
    }
    if (action === 'editor-select-tag-color') {
      const color = normalizeTagColor(el.dataset.color || '');
      const persona = this.state.creatingPersona ? {} : this.editorPersona();
      const draft = this.state.editorDraft || { id: persona.id || '', tags: this.personaTagsFor(persona).map(t => t.name), tagColors: {}, tagInput: '' };
      draft.tagColor = color;
      draft.tagColorPickedManually = true;
      this.state.editorDraft = draft;
      this.render();
      return;
    }
    if (action === 'editor-add-tag') {
      const inputEl = this.root?.querySelector('[data-field="editorTagInput"]');
      const raw = inputEl ? inputEl.value : (this.state.editorDraft?.tagInput || '');
      if (!this.commitEditorTags(raw, { focusInput: true })) {
        this.options.report?.('请输入标签名称后再添加。', 'info');
      }
      return;
    }
    if (action === 'editor-pick-suggest-tag') {
      const tag = String(el.dataset.tag || '').trim();
      if (tag) this.commitEditorTags([tag], { focusInput: false });
      return;
    }
    if (action === 'editor-remove-tag') {
      const tag = String(el.dataset.tag || '').trim().toLocaleLowerCase();
      const draft = this.state.editorDraft;
      if (!draft || !tag) return;
      draft.tags = normalizePersonaTagList(draft.tags).filter(item => item.toLocaleLowerCase() !== tag);
      this.render();
      if (!this.state.creatingPersona && draft.id) this.scheduleEditorAutoSave(400);
      return;
    }
    if (action === 'editor-cycle-tag-color') {
      const tag = String(el.dataset.tag || '').trim();
      const draft = this.state.editorDraft;
      if (!draft || !tag) return;
      const lower = tag.toLocaleLowerCase();
      draft.tagColors = draft.tagColors && typeof draft.tagColors === 'object' ? draft.tagColors : {};
      const currentColor = this.resolveTagColor(tag, draft.tagColors).toLowerCase();
      const idx = PERSONA_TAG_PALETTE.findIndex(hex => hex.toLowerCase() === currentColor);
      draft.tagColors[lower] = PERSONA_TAG_PALETTE[(idx + 1) % PERSONA_TAG_PALETTE.length];
      this.render();
      if (!this.state.creatingPersona && draft.id) this.scheduleEditorAutoSave(400);
      return;
    }
    if (action === 'rename-persona-group') {
      const id = String(el.dataset.id || '');
      const group = this.personaGroups().find(item => String(item.id) === id);
      if (!group) return;
      const name = globalThis.prompt?.('重命名分组', group.name);
      if (name === null || name === undefined) return;
      try { await this.call('renamePersonaGroup', id, name); } catch (error) { this.options.report?.(error.message || String(error), 'error'); }
      return;
    }
    if (action === 'delete-persona-group') {
      const id = String(el.dataset.id || '');
      const group = this.personaGroups().find(item => String(item.id) === id);
      if (!group) return;
      const message = '删除分组“' + group.name + '”？其中的人设会移动到“默认”。';
      if (typeof globalThis.confirm === 'function' && !globalThis.confirm(message)) return;
      try { await this.call('deletePersonaGroup', id); } catch (error) { this.options.report?.(error.message || String(error), 'error'); }
      return;
    }
    if (action === 'create-persona-group') {
      const name = globalThis.prompt?.('新建分组', '未命名分组');
      if (!String(name || '').trim()) return;
      try { await this.call('createPersonaGroup', name); } catch (error) { this.options.report?.(error.message || String(error), 'error'); }
      return;
    }
    if (action === 'toggle-library-fold') {
      const nextFold = !(this.state.libraryFoldSameName !== false);
      this.state.libraryFoldSameName = nextFold;
      if (nextFold && this.state.libraryBatchMode) {
        this.state.libraryBatchMode = false;
        this.state.librarySelectedIds = [];
      }
      this.setLocalUi({ libraryFoldSameName: nextFold });
      this.render();
      return;
    }
    if (action === 'toggle-variant-folder') {
      const folderKey = String(el.dataset.folderKey || '').trim();
      if (!folderKey) return;
      if (!this._expandedVariantFolders) this._expandedVariantFolders = new Set();
      if (this._expandedVariantFolders.has(folderKey)) this._expandedVariantFolders.delete(folderKey);
      else this._expandedVariantFolders.add(folderKey);
      this.render();
      return;
    }
    if (action === 'set-variant-cover') {
      const targetId = String(el.dataset.id || '').trim();
      const memberIds = String(el.dataset.members || '').split(',').map(v => v.trim()).filter(Boolean);
      if (!targetId) return;
      try {
        await this.call('setVariantCover', targetId, memberIds);
        this.options.report?.('已将该版本设为主人设合辑封面。', 'success');
      } catch (error) {
        this.options.report?.(error.message || String(error), 'error');
      }
      return;
    }
    if (action === 'create-variant') {
      const sourceId = String(el.dataset.id || '').trim();
      if (!sourceId) return;
      try {
        await this.call('createVariantPersona', sourceId);
      } catch (error) {
        this.options.report?.(error.message || String(error), 'error');
      }
      return;
    }
    if (action === 'toggle-library-batch') {
      this.state.libraryBatchMode = !this.state.libraryBatchMode;
      this.state.librarySelectedIds = [];
      this.render();
      return;
    }
    if (action === 'batch-toggle-persona') {
      const id = String(el.dataset.id || '').trim();
      if (!id) return;
      const cur = new Set((Array.isArray(this.state.librarySelectedIds) ? this.state.librarySelectedIds : []).map(v => String(v || '')));
      if (cur.has(id)) cur.delete(id);
      else cur.add(id);
      this.state.librarySelectedIds = [...cur];
      this.render();
      return;
    }
    if (action === 'batch-select-visible') {
      const { list } = this.filteredLibraryPersonas();
      const cur = new Set((Array.isArray(this.state.librarySelectedIds) ? this.state.librarySelectedIds : []).map(v => String(v || '')));
      for (const item of list) {
        if (item?.id) cur.add(String(item.id));
      }
      this.state.librarySelectedIds = [...cur];
      this.render();
      return;
    }
    if (action === 'batch-clear-selection') {
      this.state.librarySelectedIds = [];
      this.render();
      return;
    }
    if (action === 'batch-delete-personas') {
      const ids = (Array.isArray(this.state.librarySelectedIds) ? this.state.librarySelectedIds : []).map(v => String(v || '')).filter(Boolean);
      if (!ids.length) return;
      try {
        const res = await this.call('deletePersonasBatch', ids);
        if (res?.cancelled) return;
        const removedSet = new Set((Array.isArray(res?.removed) ? res.removed : []).map(v => String(v)));
        this.state.librarySelectedIds = ids.filter(id => !removedSet.has(id));
        if (this.state.librarySelectedIds.length === 0) {
          this.state.libraryBatchMode = false;
        }
        this.render();
        if (res?.count > 0) {
          const suffix = res.failedCount > 0 ? `（另有 ${res.failedCount} 份删除失败）` : '';
          this.options.report?.(`已批量删除 ${res.count} 份人设${suffix}。`, 'success');
        }
      } catch (error) {
        this.options.report?.(error.message || String(error), 'error');
      }
      return;
    }
    if (action === 'tab') {
      if (this.state.activeTab === 'editor' && el.dataset.tab !== 'editor') {
        await this.flushEditorAutoSave({ silent: true, clearDraft: false });
      }
      if (el.dataset.tab !== 'library') {
        this.state.libraryBatchMode = false;
        this.state.librarySelectedIds = [];
      }
      this.state.activeTab = el.dataset.tab;
      this.state.creatingPersona = this.state.activeTab === 'create';
      if (this.state.creatingPersona) {
        this.state.editorDraft = { id: '', name: '', note: '', description: '', lorebook: '', tags: [], tagColors: {}, tagInput: '', tagColor: PERSONA_TAG_PALETTE[0] };
        this.state.recentCreatedPersona = null;
        this.setLocalUi({ tab: 'create', editingPersonaId: '' });
      } else if (this.state.activeTab === 'editor' && !this.state.editingPersonaId) {
        const fallbackId = String(this.editorPersona()?.id || '');
        this.state.editingPersonaId = fallbackId;
        this.setLocalUi({ tab: 'editor', editingPersonaId: fallbackId });
      } else {
        this.setLocalUi({ tab: this.state.activeTab });
      }
      this.render();
      if (this.state.creatingPersona) await this.call('startNewPersona');
      else if (this.state.activeTab === 'editor' && this.state.editingPersonaId) await this.call('setEditingPersona', this.state.editingPersonaId, 'editor');
      else await this.call('setTab', el.dataset.tab);
      return;
    }
    if (action === 'gallery-sheet') { this.state.gallerySheet = el.dataset.sheet === 'cards' ? 'cards' : 'avatars'; this.setLocalUi({ gallerySheet: this.state.gallerySheet }); this.state.assetQuery = ''; this.render(); await this.call('setGallerySheet', this.state.gallerySheet); return; }
    if (action === 'toggle-gallery-fit') {
      const nextFit = this.state.galleryThumbFit === 'contain' ? 'smart' : 'contain';
      this.state.galleryThumbFit = nextFit;
      this.setLocalUi({ galleryThumbFit: nextFit });
      this.render();
      return;
    }
    if (action === 'import-assets') { if (!this.fileInput) { this.fileInput = document.createElement('input'); this.fileInput.type = 'file'; this.fileInput.multiple = true; this.fileInput.addEventListener('change', () => this.importFiles(this.fileInput.files)); } this.fileInput.accept = this.state.gallerySheet === 'cards' ? 'image/*,.json' : 'image/*'; this.fileInput.click(); return; }
    if (action === 'remove-asset') return this.call('removeGalleryAsset', el.dataset.id);
    if (action === 'start-rename-asset') {
      const targetId = String(el.dataset.id || '');
      const hit = (this.state.gallery || []).find(item => String(item?.id || '') === targetId);
      if (!hit) return;
      this.state.renamingAssetId = targetId;
      this.state.renamingAssetDraft = String(hit.name || '');
      this.render();
      const input = this.root?.querySelector('.ytps-asset-rename-input');
      input?.focus?.();
      input?.select?.();
      return;
    }
    if (action === 'cancel-rename-asset') {
      this.state.renamingAssetId = '';
      this.state.renamingAssetDraft = '';
      this.render();
      return;
    }
    if (action === 'save-rename-asset') {
      const targetId = String(el.dataset.id || this.state.renamingAssetId || '');
      const input = this.root?.querySelector('.ytps-asset-rename-input');
      const nextName = String(input ? input.value : this.state.renamingAssetDraft || '').trim();
      if (!nextName) {
        this.options.report?.('请输入图片名称。', 'info');
        input?.focus?.();
        return;
      }
      try {
        await this.call('renameGalleryAsset', targetId, nextName);
        const localHit = (this.state.gallery || []).find(item => String(item?.id || '') === targetId);
        if (localHit) localHit.name = nextName;
        this.state.renamingAssetId = '';
        this.state.renamingAssetDraft = '';
        this.render();
        this.options.report?.('已修改图片名称！', 'success');
      } catch (error) {
        this.options.report?.(error.message || String(error), 'error');
      }
      return;
    }
    if (action === 'select-asset') { this.state.selectedAssetId = el.dataset.id || ''; this.setLocalUi({ selectedAssetId: this.state.selectedAssetId }); this.render(); return this.call('selectGalleryAsset', el.dataset.id); }
    if (action === 'upload-gallery-avatar') {
      try {
        const targetId = String(this.state.editingPersonaId || this.galleryTargetPersona()?.id || '');
        const result = await this.call('uploadGalleryAvatar', el.dataset.id, targetId);
        if (!result?.cancelled) {
          this.state.selectedAssetId = '';
          this.state.editingPersonaId = targetId;
          this.state.activeTab = 'editor';
          this.setLocalUi({ tab: 'editor', selectedAssetId: '', editingPersonaId: targetId });
          await this.call('setTab', 'editor');
          this.render();
          this.options.report?.('人设头像已更新！', 'success');
        }
        return result;
      } catch (error) {
        // Remote gallery assets can fail to load (for example after a device
        // switch). Keep the gallery open and surface the actionable error
        // instead of leaving the click handler as an unhandled rejection.
        this.options.report?.(error.message || String(error), 'error');
        return;
      }
    }
    if (action === 'desktop-layout') {
      const nextMode = String(el.dataset.mode || 'center');
      if (nextMode === 'center') {
        this.updateDesktopLayout({ mode: 'center', pinned: false, left: null, top: null });
      } else if (nextMode === 'left' || nextMode === 'right') {
        this.updateDesktopLayout({ mode: nextMode, left: null, top: null });
      }
      return;
    }
    if (action === 'desktop-pin') {
      if (this.desktopLayout.mode === 'center') {
        this.updateDesktopLayout({ mode: 'right', pinned: true, left: null, top: null });
      } else {
        this.updateDesktopLayout({ pinned: !this.desktopLayout.pinned });
      }
      return;
    }
    if (action === 'preview-asset') { this.previewAsset(el.dataset.url, el.dataset.name || '图库预览', el.dataset.fallback || ''); return; }
    if (action === 'lightbox-close') { el.closest('.ytps-lightbox')?.remove?.(); return; }
    if (action === 'preview-persona') { this.previewPersona(el.dataset.id); return; }
    if (action === 'preview-persona-close') { this.closePersonaPreview(); return; }
    if (action === 'preview-persona-backdrop') {
      if (event.target === el && Date.now() - (this._previewOpenedAt || 0) >= 260) {
        this.closePersonaPreview();
      }
      return;
    }
    if (action === 'preview-use-persona') {
      const targetId = el.dataset.id;
      this.closePersonaPreview();
      try { await this.call('usePersona', targetId); } catch (error) { this.options.report?.(error.message || String(error), 'error'); }
      return;
    }
    if (action === 'preview-edit-persona' || action === 'edit-persona' || action === 'open-editor') {
      const targetId = String(el.dataset.id || '').trim();
      this.closePersonaPreview();
      this.state.creatingPersona = false;
      this.state.editingPersonaId = targetId;
      this.setLocalUi({ tab: 'editor', editingPersonaId: this.state.editingPersonaId });
      this.state.editorDraft = null;
      this.state.activeTab = 'editor';
      // `setEditingPersona()` persists the shared state and triggers a full
      // refresh. Keep the persisted tab in sync before that refresh or the
      // saved `current` tab immediately overwrites this local editor view.
      this.state.ui = { ...(this.state.ui || {}), tab: 'editor', editingPersonaId: this.state.editingPersonaId };
      this.render();
      try { await this.call('setEditingPersona', this.state.editingPersonaId); } catch (error) { this.options.report?.(error.message || String(error), 'error'); }
      return;
    }
    if (action === 'editor-back') { this.state.activeTab = 'current'; this.setLocalUi({ tab: 'current', editingPersonaId: '' }); this.render(); await this.call('setTab', 'current'); return; }
    if (action === 'new-persona-form') { this.state.activeTab = 'create'; this.setLocalUi({ tab: 'create', editingPersonaId: '' }); this.state.creatingPersona = true; this.state.editorDraft = { id: '', name: '', note: '', description: '', lorebook: '', tags: [], tagColors: {}, tagInput: '', tagColor: PERSONA_TAG_PALETTE[0] }; this.state.recentCreatedPersona = null; this.render(); await this.call('startNewPersona'); return; }
    if (action === 'continue-new-persona') { this.state.recentCreatedPersona = null; this.state.editorDraft = { id: '', name: '', note: '', description: '', lorebook: '', tags: [], tagColors: {}, tagInput: '', tagColor: PERSONA_TAG_PALETTE[0] }; this.render(); this.root?.querySelector('[data-field="editorName"]')?.focus(); return; }
    if (action === 'editor-avatar-gallery') {
      const targetId = String(this.state.editingPersonaId || this.editorPersona()?.id || '');
      this.state.creatingPersona = false;
      this.state.editingPersonaId = targetId;
      this.state.activeTab = 'gallery';
      this.state.gallerySheet = 'avatars';
      this.setLocalUi({ tab: 'gallery', gallerySheet: 'avatars', editingPersonaId: targetId });
      this.render();
      if (targetId) await this.call('setEditingPersona', targetId, 'gallery');
      await this.call('setGallerySheet', 'avatars');
      await this.call('setTab', 'gallery');
      return;
    }
    if (action === 'gallery-back-editor') {
      const targetId = String(this.state.editingPersonaId || this.galleryTargetPersona()?.id || '');
      this.state.activeTab = 'editor';
      this.setLocalUi({ tab: 'editor', ...(targetId ? { editingPersonaId: targetId } : {}) });
      this.render();
      await this.call('setTab', 'editor');
      return;
    }
    if (action === 'editor-use') { await this.call('usePersona', el.dataset.id); this.state.activeTab = 'editor'; this.render(); return; }
    if (action === 'editor-bind') { await this.call('setBinding', el.dataset.scope, 'bind', el.dataset.id); this.render(); return; }
    if (action === 'editor-unbind') { for (const scope of ['chat', 'card', 'global']) await this.call('setBinding', scope, 'none', null); this.render(); return; }
    if (action === 'open-lorebook') {
      const bookName = String(el.dataset.book || '').trim();
      if (!bookName) return;
      this.closePersonaPreview();
      await this.call('openPersonaLorebook', bookName);
      return;
    }
    if (action === 'choose-lorebook') {
      const id = el.dataset.id || this.editorPersona()?.id;
      const result = await this.call('choosePersonaLorebook', id);
      if (result && !result.cancelled) {
        const persona = this.editorPersona();
        const draft = this.state.editorDraft || { id: persona.id || id };
        draft.lorebook = String(result.lorebook || '');
        this.state.editorDraft = draft;
        this.render();
      }
      return;
    }
    if (action === 'save-editor') {
      const draft = this.state.editorDraft;
      if (!draft || !el.dataset.id) return;
      await this.flushEditorAutoSave({ silent: false, clearDraft: true, explicitId: el.dataset.id });
      return;
    }
    if (action === 'save-new-persona') {
      const draft = this.state.editorDraft || {};
      if (!String(draft.name || '').trim()) { this.options.report?.('请先填写人设名称。', 'info'); return; }
      if (String(draft.tagInput || '').trim()) {
        this.commitEditorTags(draft.tagInput, { focusInput: false });
      }
      const nextTags = normalizePersonaTagList(draft.tags);
      const nextTagColors = draft.tagColors && typeof draft.tagColors === 'object' ? draft.tagColors : {};
      try {
        const created = await this.call('createPersona', { name: draft.name, title: draft.note, description: draft.description, tags: nextTags, tagColors: nextTagColors });
        if (!created?.id) throw new Error('酒馆没有返回新建人设的编号，请检查人设档案。');
        this.state.creatingPersona = true;
        this.state.activeTab = 'create';
        this.state.editorDraft = { id: '', name: '', note: '', description: '', lorebook: '', tags: [], tagColors: {}, tagInput: '', tagColor: PERSONA_TAG_PALETTE[0] };
        this.state.recentCreatedPersona = { id: created.id, name: created.name || String(draft.name).trim() };
        this.render();
        this.options.report?.('人设已创建，并已加入人设档案。', 'success');
      } catch (error) { this.options.report?.(error.message || String(error), 'error'); }
      return;
    }
    if (action === 'export-persona') {
      const p = this.state.personas.find(item => String(item.id) === String(el.dataset.id)) || this.editorPersona();
      const payload = { version: 1, exportedAt: new Date().toISOString(), persona: { id: p.id, name: p.name, title: p.title || '', description: p.description || '', avatar: p.avatarRef || '', lorebook: p.lorebook || '', tags: this.personaTagsFor(p).map(t => t.name) } };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = (p.name || 'yantai-persona') + '.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 500); return;
    }
    if (action === 'native-create') return this.call('openNativeCreate');
    if (action === 'purge-orphan-personas') {
      try {
        const res = await this.call('purgeOrphanPersonas');
        if (res?.ok && res.count > 0) {
          this.options.report?.('已清理 ' + res.count + ' 份无原图的残留人设记录。', 'success');
        }
      } catch (error) {
        this.options.report?.(error.message || String(error), 'error');
      }
      return;
    }
    if (action === 'use' || action === 'copy-persona' || action === 'delete-persona') {
      try { return await this.call(action === 'use' ? 'usePersona' : action === 'copy-persona' ? 'copyPersona' : 'deletePersona', el.dataset.id); }
      catch (error) { this.options.report?.(error.message || String(error), 'error'); return; }
    }
    if (action === 'default' || action === 'set-default-current') return this.call('setDefault', el.dataset.id);
    if (action === 'set-default') return this.call('setBinding', 'global', 'bind', el.dataset.id);
    if (action === 'edit' || action === 'open-edit' || action === 'open-native-edit') return this.call('openNativeEdit', el.dataset.id);
    if (action === 'bind-current') { const currentId = this.state.current?.persona?.id; if (currentId) return this.call('setBinding', el.dataset.scope, el.dataset.mode || 'bind', currentId); this.options.report?.('先在“人设档案”里选择一份人设。', 'info'); return; }
    if (action === 'sync-chat-persona') {
      try { return await this.call('syncPersonaToChat'); }
      catch (error) { this.options.report?.(error.message || String(error), 'error'); return; }
    }
    if (action === 'assistant-info') { this.options.report?.('Milo 使用独立纯净请求直连当前 API 并开启流式输出（不会重复套入酒馆主预设或主线记录）。给出候选方案后，可直接点击卡片下方的「导入酒馆并启用」一键写入原生人设库。', 'info'); return; }
    if (action === 'assistant-stop') {
      const streamed = this.state.aiStreaming ? { ...this.state.aiStreaming } : null;
      await this.call('cancelAssistantGeneration');
      let rescued = false;
      const hasStreamedContent = Boolean(
        streamed
        && (String(streamed.reply || '').trim().length > 16 || (Array.isArray(streamed.candidates) && streamed.candidates.length > 0)),
      );
      if (hasStreamedContent && typeof this.options.actions?.rescueStreamedTurn === 'function') {
        try {
          const saved = await this.call('rescueStreamedTurn', {
            request: streamed.user || '',
            reply: streamed.reply || '',
            candidates: streamed.candidates || [],
            mode: streamed.mode || 'propose',
            refineCurrentPersona: Boolean(this.state.refineCurrentPersona === true),
          });
          if (saved?.ok) {
            rescued = true;
            if (Array.isArray(saved.candidates) && saved.candidates.length) {
              this.state.suggestions = saved.candidates.slice(0, 2);
            }
            if (saved.thread?.id) {
              this.state.assistantThreads = { ...(this.state.assistantThreads || {}), [saved.thread.id]: saved.thread };
            }
          }
        } catch (_) { /* ignore rescue failure on manual stop */ }
      }
      if (!rescued && !this.state.aiPrompt && streamed?.user) this.state.aiPrompt = streamed.user;
      this.state.aiStreaming = null;
      this.state.aiBusy = false;
      this.render();
      this.options.report?.(rescued ? '已停止生成，并为你保留了已输出的内容。' : '已停止本次生成。', 'info');
      return;
    }
    if (action === 'copy-candidate') {
      const candidate = this.candidateAt(Number(el.dataset.turn), Number(el.dataset.cand));
      const body = String(candidate?.persona || candidate?.description || candidate?.concept || '').trim();
      if (!body) { this.options.report?.('没有可复制的人设正文。', 'info'); return; }
      const ok = await this.copyText(body);
      this.options.report?.(ok ? '人设正文已复制到剪贴板。' : '复制失败，请手动选中文本复制。', ok ? 'success' : 'warning');
      return;
    }
    if (action === 'bind-candidate-card') {
      const targetId = String(el.dataset.id || '').trim();
      const turnKey = String(el.dataset.turnKey || '');
      const candIndex = Number(el.dataset.cand);
      if (!targetId) return;
      try {
        await this.call('usePersona', targetId);
        await this.call('setBinding', 'card', 'bind', targetId);
        if (turnKey && Number.isFinite(candIndex)) {
          const cacheKey = `${turnKey}:${candIndex}`;
          const prevMeta = this.state.importedCandidates?.[cacheKey] || { id: targetId, name: '' };
          this.state.importedCandidates = {
            ...(this.state.importedCandidates || {}),
            [cacheKey]: { ...prevMeta, activated: true, boundCard: true },
          };
        }
        this.render();
        this.options.report?.('已切换并绑定到当前角色卡！', 'success');
      } catch (error) {
        this.options.report?.(error?.message || String(error), 'error');
      }
      return;
    }
    if (action === 'import-candidate') {
      const turnIndex = Number(el.dataset.turn);
      const candIndex = Number(el.dataset.cand);
      const turnKey = String(el.dataset.turnKey || ('turn_' + turnIndex));
      const activate = el.dataset.activate === '1';
      const bindCard = el.dataset.bindCard === '1';
      const inheritFromId = String(el.dataset.inheritFrom || '').trim();
      const candidate = this.candidateAt(turnIndex, candIndex);
      if (!candidate) { this.options.report?.('找不到这份候选人设，请刷新页面后重试。', 'error'); return; }
      try {
        const created = await this.call('importAssistantCandidate', candidate, { activate, bindCard, inheritFromId });
        if (created?.id) {
          this.state.importedCandidates = {
            ...(this.state.importedCandidates || {}),
            [`${turnKey}:${candIndex}`]: { id: created.id, name: created.name, activated: Boolean(created.activated), boundCard: Boolean(created.boundCard) },
          };
          this.render();
          this.options.report?.(
            created.boundCard
              ? `已导入「${created.name}」并绑定到当前角色卡！`
              : created.activated
                ? `已导入「${created.name}」并切换为当前生效人设！`
                : `已将「${created.name}」存入酒馆人设档案。`,
            'success',
          );
        }
      } catch (error) {
        this.options.report?.(error?.message || String(error), 'error');
      }
      return;
    }
    if (action === 'toggle-tpl-panel') {
      const nextOpen = !this.state.tplPanelOpen;
      this.state.tplPanelOpen = nextOpen;
      if (!nextOpen) {
        this.state.tplHelpId = '';
        this.state.tplEditorOpen = false;
        this.state.tplEditorDraft = null;
        this.state.confirmDeleteTplId = '';
      }
      this.render();
      return;
    }
    if (action === 'toggle-tpl-help') {
      const tid = String(el.dataset.tplId || '').trim();
      this.state.tplHelpId = this.state.tplHelpId === tid ? '' : tid;
      this.state.confirmDeleteTplId = '';
      this.render();
      return;
    }
    if (action === 'select-assistant-template') {
      const tplId = String(el.dataset.tplId || 'auto').trim() || 'auto';
      this.state.assistantTemplateId = tplId;
      this.state.tplPanelOpen = false;
      this.state.tplHelpId = '';
      this.state.tplEditorOpen = false;
      this.state.tplEditorDraft = null;
      this.state.confirmDeleteTplId = '';
      this.render();
      this.call('setAssistantTemplate', tplId).catch(() => {});
      return;
    }
    if (action === 'open-tpl-editor') {
      const editId = String(el.dataset.tplId || '').trim();
      const customTpls = normalizeCustomTemplates(this.state.assistantTemplates);
      const found = editId ? customTpls.find(t => t.id === editId) : null;
      // 再次点击「新建自定义模板」直接收起表单，不卡死
      if (!editId && this.state.tplEditorOpen && !this.state.tplEditorDraft?.id) {
        this.state.tplEditorOpen = false;
        this.state.tplEditorDraft = null;
        this.render();
        return;
      }
      this.state.tplPanelOpen = true;
      this.state.tplEditorOpen = true;
      this.state.confirmDeleteTplId = '';
      this.state.tplEditorDraft = found
        ? { id: found.id, name: found.name, guide: found.guide, skeleton: found.skeleton }
        : { id: '', name: '', guide: '', skeleton: '' };
      this.render();
      return;
    }
    if (action === 'close-tpl-editor') {
      this.state.tplEditorOpen = false;
      this.state.tplEditorDraft = null;
      this.render();
      return;
    }
    if (action === 'save-tpl-draft') {
      const draft = this.state.tplEditorDraft || {};
      try {
        const saved = await this.call('saveAssistantTemplate', draft);
        if (saved?.id) {
          const prev = normalizeCustomTemplates(this.state.assistantTemplates);
          const idx = prev.findIndex(t => t.id === saved.id);
          if (idx >= 0) prev[idx] = saved;
          else prev.push(saved);
          this.state.assistantTemplates = prev;
          this.state.assistantTemplateId = saved.id;
        }
        this.state.tplEditorOpen = false;
        this.state.tplEditorDraft = null;
        this.state.tplPanelOpen = false;
        this.options.report?.(`已保存并启用模板「${saved?.name || draft.name}」`, 'success');
        this.render();
      } catch (error) {
        this.options.report?.(error?.message || String(error), 'error');
      }
      return;
    }
    if (action === 'delete-tpl-ask') {
      this.state.confirmDeleteTplId = String(el.dataset.tplId || '').trim();
      this.render();
      return;
    }
    if (action === 'delete-tpl-cancel') {
      this.state.confirmDeleteTplId = '';
      this.render();
      return;
    }
    if (action === 'delete-tpl-confirm') {
      const delId = String(el.dataset.tplId || '').trim();
      if (!delId) return;
      try {
        await this.call('deleteAssistantTemplate', delId);
        this.state.assistantTemplates = normalizeCustomTemplates(this.state.assistantTemplates).filter(t => t.id !== delId);
        if (this.state.assistantTemplateId === delId) this.state.assistantTemplateId = 'auto';
        this.state.confirmDeleteTplId = '';
        this.options.report?.('已删除该自定义人设模板。', 'info');
        this.render();
      } catch (error) {
        this.options.report?.(error?.message || String(error), 'error');
      }
      return;
    }
    if (action === 'toggle-assistant-vibe') {
      const vibeId = String(el.dataset.vibeId || '').trim();
      if (!vibeId) return;
      const prev = Array.isArray(this.state.assistantVibes) ? [...this.state.assistantVibes] : [];
      const idx = prev.indexOf(vibeId);
      if (idx >= 0) prev.splice(idx, 1);
      else prev.push(vibeId);
      this.state.assistantVibes = prev;
      this.render();
      return;
    }
    if (action === 'toggle-vibe-manage') {
      this.state.vibeManageOpen = !this.state.vibeManageOpen;
      if (!this.state.vibeManageOpen) {
        this.state.vibeDraftLabel = '';
        this.state.vibeDraftHint = '';
      }
      this.render();
      return;
    }
    if (action === 'add-assistant-vibe') {
      const label = String(this.state.vibeDraftLabel || '').trim().slice(0, 18);
      const hint = String(this.state.vibeDraftHint || '').trim().slice(0, 320);
      if (!label) {
        this.options.report?.('请先输入灵感标签名。', 'info');
        return;
      }
      const cur = normalizeVibeChips(this.state.assistantVibeChips);
      if (cur.some(v => v.label.toLowerCase() === label.toLowerCase())) {
        this.options.report?.(`已有同名标签「${label}」。`, 'info');
        return;
      }
      const next = [...cur, { id: `vibe_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`, label, hint }].slice(0, 24);
      this.state.assistantVibeChips = next;
      this.state.vibeDraftLabel = '';
      this.state.vibeDraftHint = '';
      this.render();
      this.call('saveAssistantVibeChips', next).catch(() => {});
      return;
    }
    if (action === 'delete-assistant-vibe') {
      const delId = String(el.dataset.vibeId || '').trim();
      if (!delId) return;
      const cur = normalizeVibeChips(this.state.assistantVibeChips);
      const next = cur.filter(v => v.id !== delId);
      this.state.assistantVibeChips = next;
      this.state.assistantVibes = (Array.isArray(this.state.assistantVibes) ? this.state.assistantVibes : []).filter(id => id !== delId);
      this.render();
      this.call('saveAssistantVibeChips', next).catch(() => {});
      return;
    }
    if (action === 'reset-assistant-vibes') {
      this.state.assistantVibeChips = null;
      this.state.assistantVibes = [];
      this.render();
      this.call('saveAssistantVibeChips', null).catch(() => {});
      this.options.report?.('已恢复默认灵感标签。', 'info');
      return;
    }
    if (action === 'dismiss-ai-error') { this.state.aiError = ''; this.render(); return; }
    if (action === 'new-assistant') { this.state.aiSessionFresh = true; this.state.aiStreaming = null; this.state.aiError = ''; this.state.aiBusy = false; this.state.aiPrompt = ''; this.state.suggestions = []; const thread = await this.call('newAssistantThread'); if (thread?.activeThreadKey) this.state.assistantActiveThreadKey = thread.activeThreadKey; this.state.aiSessionFresh = false; this.render(); return; }
    if (action === 'clear-assistant') { this.state.aiSessionFresh = true; this.state.aiStreaming = null; this.state.aiError = ''; this.state.aiBusy = false; this.state.suggestions = []; this.state.aiPrompt = ''; const cleared = await this.call('clearAssistantThread'); if (cleared?.id) this.state.assistantActiveThreadKey = cleared.id; this.state.aiSessionFresh = false; this.render(); return; }
    if (action === 'delete-assistant-turn') {
      if (this.state.aiBusy) return;
      const turnIndex = Number(el.dataset.turn);
      const turnKey = String(el.dataset.turnKey || '');
      const res = await this.call('deleteAssistantTurn', { turnIndex, turnKey });
      if (res?.ok !== false) {
        if (Array.isArray(res?.suggestions)) this.state.suggestions = res.suggestions;
        if (res?.thread?.id) {
          this.state.assistantActiveThreadKey = res.thread.id;
          this.state.assistantThreads = { ...(this.state.assistantThreads || {}), [res.thread.id]: res.thread };
        }
        this.render();
        this.options.report?.('已删除该轮对话。', 'info');
      }
      return;
    }
    if (action === 'regenerate-assistant-turn') {
      if (this.state.aiBusy) return;
      const turnIndex = Number(el.dataset.turn);
      const turnKey = String(el.dataset.turnKey || '');
      const turns = this.assistantTurns();
      let targetTurn = null;
      if (turnKey) {
        targetTurn = turns.find(t => String(t?.turnId || t?.at || '') === turnKey) || null;
      }
      if (!targetTurn && Number.isInteger(turnIndex) && turnIndex >= 0 && turnIndex < turns.length) {
        targetTurn = turns[turnIndex];
      }
      const request = String(targetTurn?.user || '').trim();
      if (!request) { this.options.report?.('找不到可重新生成的提问内容。', 'info'); return; }
      const refineCurrentPersona = Boolean(this.state.refineCurrentPersona === true && (this.state.current?.persona?.id || this.state.current?.persona?.name));
      const vibeCatalog = normalizeVibeChips(this.state.assistantVibeChips);
      const vibeTags = (Array.isArray(this.state.assistantVibes) ? this.state.assistantVibes : []).filter(id => vibeCatalog.some(v => v.id === id));
      const templateId = String(this.state.assistantTemplateId || 'auto').trim() || 'auto';
      const useActivePreset = this.state.assistantUseActivePreset === true;
      const mode = turnIndex === 0 ? 'propose' : 'auto';
      this.state.aiBusy = true;
      this.state.aiError = '';
      this.state.aiStreaming = { user: request, reply: '', candidates: [], mode };
      this.render();
      const onStream = preview => {
        if (!this.state.aiBusy) return;
        this.state.aiStreaming = {
          user: request,
          reply: preview?.reply || '',
          candidates: Array.isArray(preview?.candidates) ? preview.candidates : [],
          mode: preview?.mode || mode,
        };
        this.updateStreamingDom();
      };
      try {
        const result = await this.call('regenerateAssistantTurn', {
          turnIndex,
          turnKey,
          templateId,
          vibeTags,
          includeCard: this.state.includeCard !== false,
          includeWorld: this.state.includeWorld === true,
          includeChat: this.state.includeChat === true,
          refineCurrentPersona,
          useActivePreset,
          onStream,
        });
        if (!result?.__yantaiStale) {
          if (result?.thread?.id) {
            this.state.assistantActiveThreadKey = result.thread.id;
            this.state.assistantThreads = { ...(this.state.assistantThreads || {}), [result.thread.id]: result.thread };
          }
          if (result?.candidates?.length) this.state.suggestions = result.candidates.slice(0, 2);
          if (result?.draft?.candidates?.length) this.state.suggestions = result.draft.candidates.slice(0, 2);
          if (result?.truncated) {
            this.options.report?.('本次重新生成中途断开，已为你保留并整理已接收到的内容。', 'warning');
          } else {
            this.options.report?.('已重新生成本轮回复。', 'success');
          }
        }
      } catch (error) {
        const streamed = this.state.aiStreaming;
        const hasStreamedContent = Boolean(
          error?.name !== 'AbortError'
          && streamed
          && (String(streamed.reply || '').trim().length > 16 || (Array.isArray(streamed.candidates) && streamed.candidates.length > 0)),
        );
        let rescued = false;
        if (hasStreamedContent && typeof this.options.actions?.rescueStreamedTurn === 'function') {
          try {
            const saved = await this.call('rescueStreamedTurn', {
              request,
              reply: streamed.reply || '',
              candidates: streamed.candidates || [],
              mode: streamed.mode || mode,
              refineCurrentPersona,
              replaceTurnIndex: turnIndex,
              replaceTurnKey: turnKey,
            });
            if (saved?.ok) {
              rescued = true;
              if (saved?.thread?.id) {
                this.state.assistantActiveThreadKey = saved.thread.id;
                this.state.assistantThreads = { ...(this.state.assistantThreads || {}), [saved.thread.id]: saved.thread };
              }
              if (Array.isArray(saved.candidates) && saved.candidates.length) {
                this.state.suggestions = saved.candidates.slice(0, 2);
              }
              this.options.report?.('接口在收尾阶段意外中断，已为你自动抢救并保留已生成的全部内容。', 'warning');
            }
          } catch (_) { /* fall through */ }
        }
        if (!rescued && error?.name !== 'AbortError') {
          const errMsg = error?.message || String(error);
          this.state.aiError = errMsg;
          this.options.report?.(errMsg, 'error');
        }
      }
      this.state.aiStreaming = null;
      this.state.aiBusy = false;
      this.render();
      return;
    }
    if (action === 'assistant-send') {
      const refineCurrentPersona = Boolean(this.state.refineCurrentPersona === true && (this.state.current?.persona?.id || this.state.current?.persona?.name));
      const vibeCatalog = normalizeVibeChips(this.state.assistantVibeChips);
      const vibeTags = (Array.isArray(this.state.assistantVibes) ? this.state.assistantVibes : []).filter(id => vibeCatalog.some(v => v.id === id));
      const templateId = String(this.state.assistantTemplateId || 'auto').trim() || 'auto';
      const promptInputEl = this.root?.querySelector?.('[data-field="aiPrompt"]');
      const livePromptText = promptInputEl && typeof promptInputEl.value === 'string'
        ? promptInputEl.value
        : this.state.aiPrompt;
      let request = String(livePromptText || '').trim();
      if (!request && refineCurrentPersona) {
        const curName = String(this.state.current?.persona?.name || '当前人设').trim();
        request = `请保留「${curName}」的名字与核心性格底色，结合当前角色卡背景给出两版轻度适配微调方案。`;
      } else if (!request && vibeTags.length > 0) {
        const vibeLabels = vibeCatalog.filter(v => vibeTags.includes(v.id)).map(v => v.label);
        request = `结合当前角色卡世界观，帮我按「${vibeLabels.join('、')}」的方向构思两版风格鲜明、差异明显的 User 人设。`;
      }
      if (!request) { this.options.report?.('先写下你想和 Milo 讨论的内容，或点选上方灵感标签再发送。', 'info'); return; }
      const hasHistory = this.assistantTurns().length > 0;
      const mode = hasHistory ? 'auto' : 'propose';
      this.state.aiBusy = true;
      this.state.aiError = '';
      this.state.aiPrompt = '';
      this.state.aiStreaming = { user: request, reply: '', candidates: [], mode };
      this.render();
      const onStream = preview => {
        if (!this.state.aiBusy) return;
        this.state.aiStreaming = {
          user: request,
          reply: preview?.reply || '',
          candidates: Array.isArray(preview?.candidates) ? preview.candidates : [],
          mode: preview?.mode || mode,
        };
        this.updateStreamingDom();
      };
      try {
        const actionName = hasHistory ? 'assistantChat' : 'createDraft';
        const result = await this.call(actionName, { request, mode, templateId, vibeTags, includeCard: this.state.includeCard !== false, includeWorld: this.state.includeWorld === true, includeChat: this.state.includeChat === true, refineCurrentPersona, useActivePreset: this.state.assistantUseActivePreset === true, onStream });
        if (!result?.__yantaiStale && result?.candidates?.length) this.state.suggestions = result.candidates.slice(0, 2);
        if (!result?.__yantaiStale && result?.draft?.candidates?.length) this.state.suggestions = result.draft.candidates.slice(0, 2);
        if (result?.truncated) {
          this.options.report?.('本次接口中途断开，已为你保留并整理已接收到的内容。', 'warning');
        }
      } catch (error) {
        const streamed = this.state.aiStreaming;
        const hasStreamedContent = Boolean(
          error?.name !== 'AbortError'
          && streamed
          && (String(streamed.reply || '').trim().length > 16 || (Array.isArray(streamed.candidates) && streamed.candidates.length > 0)),
        );
        let rescued = false;
        if (hasStreamedContent && typeof this.options.actions?.rescueStreamedTurn === 'function') {
          try {
            const saved = await this.call('rescueStreamedTurn', {
              request,
              reply: streamed.reply || '',
              candidates: streamed.candidates || [],
              mode: streamed.mode || mode,
              refineCurrentPersona,
            });
            if (saved?.ok) {
              rescued = true;
              if (Array.isArray(saved.candidates) && saved.candidates.length) {
                this.state.suggestions = saved.candidates.slice(0, 2);
              }
              this.options.report?.('接口在收尾阶段意外中断，已为你自动抢救并保留已生成的全部内容。', 'warning');
            }
          } catch (_) { /* fall through to normal error display */ }
        }
        if (!rescued) {
          if (!this.state.aiPrompt) this.state.aiPrompt = request;
          if (error?.name !== 'AbortError') {
            const errMsg = error?.message || String(error);
            this.state.aiError = errMsg;
            this.options.report?.(errMsg, 'error');
          }
        }
      }
      this.state.aiStreaming = null;
      this.state.aiBusy = false;
      this.render();
      return;
    }
    if (action === 'generate-ai') { this.state.aiBusy = true; this.state.aiSessionFresh = false; this.render(); try { const result = await this.call('createDraft', { request: this.state.aiPrompt || '', includeCard: this.state.includeCard !== false, includeWorld: this.state.includeWorld === true, includeChat: this.state.includeChat === true }); if (!result?.__yantaiStale) this.state.suggestions = result?.draft?.candidates || result?.candidates || []; } catch (error) { this.options.report?.(error.message || String(error), 'error'); } this.state.aiBusy = false; this.render(); return; }
    if (action === 'assistant-chat') { const request = String(this.state.aiPrompt || '').trim(); if (!request) { this.options.report?.('先写下你想和 Milo 讨论的内容。', 'info'); return; } this.state.aiBusy = true; this.render(); try { const result = await this.call('assistantChat', { request, includeCard: this.state.includeCard !== false, includeWorld: this.state.includeWorld === true, includeChat: this.state.includeChat === true }); if (!result?.__yantaiStale) { this.state.aiPrompt = ''; if (result?.candidates?.length) this.state.suggestions = result.candidates.slice(0, 2); } } catch (error) { this.options.report?.(error.message || String(error), 'error'); } this.state.aiBusy = false; this.render(); return; }
    if (action === 'save-candidate') { const candidate = (this.state.suggestions || [])[Number(el.dataset.index)]; const draft = (this.state.drafts || []).find(item => item?.targetKey === this.currentTargetKey()); if (candidate && draft) return this.call('saveCandidate', draft.id, candidate); }
    if (action === 'revise') { const instruction = globalThis.prompt?.('告诉 AI 要怎么调整这个方向', '保留核心感觉，写得更具体一些'); if (!instruction) return; this.state.aiBusy = true; this.render(); try { const result = await this.call('reviseDraft', (this.state.drafts || []).find(item => item?.targetKey === this.currentTargetKey())?.id, instruction); this.state.suggestions = result?.draft?.candidates || result?.candidates || []; } finally { this.state.aiBusy = false; this.render(); } }
  }
  onInput(event) {
    const field = event.target.dataset?.field; if (!field) return;
    this.state[field] = event.target.value;
    if (field === 'tplDraftName' || field === 'tplDraftGuide' || field === 'tplDraftSkeleton') {
      const map = { tplDraftName: 'name', tplDraftGuide: 'guide', tplDraftSkeleton: 'skeleton' };
      const draft = this.state.tplEditorDraft || { id: '', name: '', guide: '', skeleton: '' };
      draft[map[field]] = event.target.value;
      this.state.tplEditorDraft = draft;
      return;
    }
    if (field === 'editorTagInput') {
      const val = String(event.target.value || '');
      const persona = this.state.creatingPersona ? {} : this.editorPersona();
      const draft = this.state.editorDraft && String(this.state.editorDraft.id || '') === String(persona.id || '') ? this.state.editorDraft : { id: persona.id || '', tags: this.personaTagsFor(persona).map(t => t.name), tagColors: {} };
      if (/[,，、]/.test(val)) {
        const parts = val.split(/[,，、]/);
        const tail = parts.pop() || '';
        const head = parts.join(',');
        draft.tagInput = tail;
        this.state.editorDraft = draft;
        if (head.trim()) {
          this.commitEditorTags(head, { focusInput: true });
          const nextEl = this.root?.querySelector('[data-field="editorTagInput"]');
          if (nextEl) {
            nextEl.value = tail;
            draft.tagInput = tail;
          }
        }
      } else {
        draft.tagInput = val;
        this.state.editorDraft = draft;
      }
      return;
    }
    if (field.startsWith('editor')) {
      const map = { editorName: 'name', editorNote: 'note', editorDescription: 'description', editorLorebook: 'lorebook' };
      const key = map[field];
      if (key) {
        const persona = this.state.creatingPersona ? {} : this.editorPersona();
        const draft = this.state.editorDraft && String(this.state.editorDraft.id || '') === String(persona.id || '') ? this.state.editorDraft : { id: persona.id || '' };
        draft[key] = event.target.value;
        this.state.editorDraft = draft;
        if (!this.state.creatingPersona && draft.id) {
          this.scheduleEditorAutoSave(900);
        }
      }
      return;
    }
    if (field !== 'query' && field !== 'assetQuery') return;
    // Patch ONLY the results container so the focused <input> stays mounted in DOM;
    // destroying & recreating the input collapses mobile soft keyboards and breaks IME composition.
    if (this.patchSearchResults(field)) return;
    const start = event.target.selectionStart;
    const end = event.target.selectionEnd;
    this.render();
    const next = this.root?.querySelector('[data-field="' + field + '"]');
    if (next) {
      next.focus();
      if (typeof start === 'number' && typeof end === 'number') next.setSelectionRange(start, end);
    }
  }
  onChange(event) {
    const field = event.target.dataset?.field; if (!field) return;
    const value = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    if (field === 'libraryGroup') {
      this.state.libraryGroup = String(value || 'all');
      this.state.ui = { ...(this.state.ui || {}), libraryGroup: this.state.libraryGroup };
      this._resetListScrollOnNextRender = true;
      this.render();
      this.call('setLibraryGroup', this.state.libraryGroup).catch(() => {});
      return;
    }
    if (field === 'personaGroup') {
      this.call('setPersonaGroupForPersona', event.target.dataset.id, String(value || UNCATEGORIZED_GROUP)).catch(error => this.options.report?.(error.message || String(error), 'error'));
      return;
    }
    if (field === 'batchMoveGroup') {
      const targetGroup = String(value || '').trim();
      event.target.value = '';
      const ids = (Array.isArray(this.state.librarySelectedIds) ? this.state.librarySelectedIds : []).map(v => String(v || '')).filter(Boolean);
      if (!targetGroup || !ids.length) return;
      const groupName = this.personaGroups().find(g => String(g.id) === targetGroup)?.name || '默认';
      this.call('setPersonaGroupBatch', ids, targetGroup)
        .then(res => {
          if (res?.ok && res.count > 0) {
            this.state.librarySelectedIds = [];
            this.render();
            this.options.report?.(`已将 ${res.count} 份人设移入分组「${groupName}」。`, 'success');
          }
        })
        .catch(error => this.options.report?.(error.message || String(error), 'error'));
      return;
    }
    this.state[field] = value;
    if (field === 'tplSeedSelect') {
      const seedId = String(value || '').trim();
      const hit = BUILTIN_PERSONA_TEMPLATES.find(t => t.id === seedId);
      if (hit) {
        const draft = this.state.tplEditorDraft || { id: '', name: '', guide: '', skeleton: '' };
        draft.skeleton = hit.skeleton || '';
        if (!draft.guide && hit.guide) draft.guide = hit.guide;
        if (!draft.name) draft.name = `我的${hit.name}`;
        this.state.tplEditorDraft = draft;
        this.render();
      }
      return;
    }
    if (field === 'refineCurrentPersona') {
      this.render();
      return;
    }
    if (field === 'assistantUseActivePreset') {
      this.state.assistantUseActivePreset = Boolean(value);
      this.call('setAssistantUseActivePreset', this.state.assistantUseActivePreset).catch(() => {});
      return;
    }
    if (field === 'tplDraftName' || field === 'tplDraftGuide' || field === 'tplDraftSkeleton') {
      const map = { tplDraftName: 'name', tplDraftGuide: 'guide', tplDraftSkeleton: 'skeleton' };
      const draft = this.state.tplEditorDraft || { id: '', name: '', guide: '', skeleton: '' };
      draft[map[field]] = event.target.value;
      this.state.tplEditorDraft = draft;
      return;
    }
    if (field === 'editorTagInput') {
      const persona = this.state.creatingPersona ? {} : this.editorPersona();
      const draft = this.state.editorDraft && String(this.state.editorDraft.id || '') === String(persona.id || '') ? this.state.editorDraft : { id: persona.id || '', tags: this.personaTagsFor(persona).map(t => t.name), tagColors: {} };
      draft.tagInput = String(value || '');
      this.state.editorDraft = draft;
      return;
    }
    if (field.startsWith('editor')) {
      const map = { editorName: 'name', editorNote: 'note', editorDescription: 'description', editorLorebook: 'lorebook' };
      const key = map[field]; if (key) { const persona = this.state.creatingPersona ? {} : this.editorPersona(); const draft = this.state.editorDraft || { id: persona.id || '' }; draft[key] = value; this.state.editorDraft = draft; if (!this.state.creatingPersona && draft.id) this.scheduleEditorAutoSave(450); }
    }
  }
  onKeyDown(event) {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && String(event.key || '').toLowerCase() === 's') {
      const tab = this.state.activeTab || 'current';
      const saveBtn =
        tab === 'editor'
          ? this.root?.querySelector?.('[data-action="save-editor"]')
          : tab === 'create'
            ? this.root?.querySelector?.('[data-action="save-new-persona"]')
            : null;
      if (saveBtn) {
        event.preventDefault();
        event.stopPropagation();
        saveBtn.click();
        return;
      }
    }
    if (event.key === 'Escape' && this.root?.querySelector?.('.ytps-preview-overlay')) {
      event.preventDefault();
      event.stopPropagation();
      this.closePersonaPreview();
      return;
    }
    const folderTrigger = event.target?.closest?.('[data-action="toggle-variant-folder"]');
    if (folderTrigger && (event.key === 'Enter' || event.key === ' ') && !event.isComposing) {
      if (event.target === folderTrigger) {
        event.preventDefault();
        folderTrigger.click();
        return;
      }
    }
    const previewTrigger = event.target?.closest?.('[data-action="preview-persona"]');
    if (previewTrigger && (event.key === 'Enter' || event.key === ' ') && !event.isComposing) {
      if (event.target === previewTrigger) {
        event.preventDefault();
        this.previewPersona(previewTrigger.dataset.id);
        return;
      }
    }
    if (event.target?.dataset?.field === 'renamingAssetDraft') {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        this.root?.querySelector?.('.ytps-asset-rename-save')?.click?.();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.state.renamingAssetId = '';
        this.state.renamingAssetDraft = '';
        this.render();
      }
      return;
    }
    if (event.target?.dataset?.field === 'editorTagInput') {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        this.commitEditorTags(event.target.value, { focusInput: true });
      }
      return;
    }
    if (event.target?.dataset?.field !== 'aiPrompt') return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      const send = this.root?.querySelector('[data-action="assistant-send"]');
      if (send && !send.disabled) send.click();
    }
  }
}

export function createApp(options = {}) { return new App(options); }
export { TABS };

