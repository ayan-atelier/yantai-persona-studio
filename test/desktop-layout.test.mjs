import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createApp } from '../ui.js';

function createMiniEl(tag = 'div', doc) {
  const attrs = new Map();
  const classes = new Set();
  const styleMap = new Map();
  const listeners = new Map();
  const el = {
    tagName: String(tag).toUpperCase(),
    id: '',
    dataset: {},
    children: [],
    parentNode: null,
    hidden: false,
    _innerHTML: '',
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); },
    classList: {
      add: (...list) => list.forEach(c => classes.add(c)),
      remove: (...list) => list.forEach(c => classes.delete(c)),
      toggle: (c, force) => { const on = force === undefined ? !classes.has(c) : Boolean(force); if (on) classes.add(c); else classes.delete(c); return on; },
      contains: c => classes.has(c),
    },
    style: {
      setProperty: (k, v) => styleMap.set(k, String(v)),
      getPropertyValue: k => styleMap.get(k) || '',
      removeProperty: k => styleMap.delete(k),
    },
    setAttribute(k, v) { attrs.set(k, String(v)); if (k === 'id') el.id = String(v); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    prepend(child) { child.parentNode = el; el.children.unshift(child); },
    append(...list) { for (const c of list) { c.parentNode = el; el.children.push(c); } },
    remove() { if (el.parentNode) { el.parentNode.children = el.parentNode.children.filter(c => c !== el); el.parentNode = null; } },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { const arr = listeners.get(type); if (arr) listeners.set(type, arr.filter(x => x !== fn)); },
    dispatchEvent(evt) { for (const fn of (listeners.get(evt.type) || [])) fn(evt); },
    get isConnected() { let cur = el; while (cur) { if (cur === doc.body) return true; cur = cur.parentNode; } return false; },
    contains(other) { let cur = other; while (cur) { if (cur === el) return true; cur = cur.parentNode; } return false; },
    closest(sel) {
      let cur = el;
      while (cur) {
        if (sel.split(',').some(part => {
          const s = part.trim();
          if (s.startsWith('#')) return cur.id === s.slice(1);
          if (s.startsWith('.')) return cur.classList.contains(s.slice(1));
          return false;
        })) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    getBoundingClientRect() { return { left: 480, top: 56, width: 430, height: 640, bottom: 696 }; },
    get innerHTML() { return el._innerHTML; },
    set innerHTML(html) { el._innerHTML = String(html || ''); },
  };
  return el;
}

test('v1.2.19 人设馆桌面宽屏停靠（左/中/右/浮窗）、原生 pinnedOpen 钉住联动、自由拖动吸附与 Ctrl+S 存盘', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLS = globalThis.localStorage;
  const prevSS = globalThis.sessionStorage;

  const storeMap = new Map();
  const fakeStorage = {
    getItem: k => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: k => storeMap.delete(k),
  };
  const docListeners = new Map();
  const doc = {
    documentElement: { clientWidth: 1680, clientHeight: 960 },
    body: null,
    createElement: tag => createMiniEl(tag, doc),
    addEventListener: (t, fn) => { if (!docListeners.has(t)) docListeners.set(t, []); docListeners.get(t).push(fn); },
    removeEventListener: (t, fn) => { const arr = docListeners.get(t); if (arr) docListeners.set(t, arr.filter(x => x !== fn)); },
    dispatchEvent: evt => { for (const fn of (docListeners.get(evt.type) || [])) fn(evt); },
    querySelector: sel => (sel === '#PersonaManagement' ? drawer : sel === '#persona-management-block' ? host : sel.includes('.drawer-icon') ? icon : null),
    querySelectorAll: () => [],
  };
  doc.body = createMiniEl('body', doc);
  const drawer = createMiniEl('div', doc);
  drawer.id = 'PersonaManagement';
  drawer.className = 'drawer-content openDrawer ytps-drawer-takeover';
  const host = createMiniEl('div', doc);
  host.id = 'persona-management-block';
  const icon = createMiniEl('div', doc);
  icon.className = 'drawer-icon';
  drawer.append(host);
  doc.body.append(drawer, icon);

  const win = {
    innerWidth: 1680,
    innerHeight: 960,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '48px', paddingBottom: '0px' }),
  };

  globalThis.document = doc;
  globalThis.window = win;
  globalThis.localStorage = fakeStorage;
  globalThis.sessionStorage = fakeStorage;

  try {
    const app = createApp({ adapter: { findNativePersonaPanel: () => host }, actions: {} });
    app.open();

    // 1) 默认居中，不挂侧栏属性，不破坏老用户习惯
    assert.equal(drawer.getAttribute('data-ytps-desktop-layout'), null);
    assert.ok(app.root.innerHTML.includes('ytps-desktop-bar'), '宽屏人设馆应渲染极简桌面工具条');

    // 2) 一键点「钉住」：居中态自动停靠右侧并同步原生 pinnedOpen / drawerPinnedOpen
    const pinBtnEl = createMiniEl('button', doc);
    pinBtnEl.dataset.action = 'desktop-pin';
    app.root.append(pinBtnEl);
    await app.onClick({
      target: { closest: sel => (sel === '[data-action]' ? pinBtnEl : null) },
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(drawer.getAttribute('data-ytps-desktop-layout'), 'right');
    assert.equal(drawer.classList.contains('pinnedOpen'), true, '钉住人设馆应联动原生 pinnedOpen 防点击聊天区误关');
    assert.equal(icon.classList.contains('drawerPinnedOpen'), true);

    // 3) 拖动近左边缘松手自动吸附 left
    app.onPointerDown({
      button: 0,
      clientX: 520,
      clientY: 70,
      target: { closest: sel => (sel === '.ytps-desktop-drag' ? {} : null) },
    });
    doc.dispatchEvent({ type: 'pointermove', clientX: 50, clientY: 80 });
    doc.dispatchEvent({ type: 'pointerup' });
    assert.equal(drawer.getAttribute('data-ytps-desktop-layout'), 'left', '拖近屏幕左侧边缘松手应自动贴边吸附 left');

    // 4) 拖动右边缘调整宽度
    app.onPointerDown({
      button: 0,
      clientX: 440,
      target: { closest: sel => (sel === '.ytps-resize-handle' ? { dataset: { edge: 'right' } } : null) },
      preventDefault() {},
      stopPropagation() {},
    });
    doc.dispatchEvent({ type: 'pointermove', clientX: 520 });
    doc.dispatchEvent({ type: 'pointerup' });
    assert.equal(drawer.style.getPropertyValue('--ytps-side-width'), '510px');

    // 5) 编辑页按 Ctrl+S 拦截保存
    app.state.activeTab = 'editor';
    let saveClicks = 0;
    app.root.querySelector = sel => (sel === '[data-action="save-editor"]' ? { click: () => { saveClicks += 1; } } : null);
    let prevented = false;
    app.onKeyDown({
      ctrlKey: true,
      key: 's',
      preventDefault() { prevented = true; },
      stopPropagation() {},
    });
    assert.equal(prevented, true);
    assert.equal(saveClicks, 1, '编辑人设时按 Ctrl+S 应触发保存修改');

    // 6) 窄屏 (< 1200px) 自动撤回桌面停靠与原生钉住，零影响移动端
    win.innerWidth = 900;
    app.applyDesktopLayout();
    assert.equal(drawer.getAttribute('data-ytps-desktop-layout'), null);
    assert.equal(drawer.classList.contains('pinnedOpen'), false);

    // 7) CSS 守卫确认仅在 >= 1200px 启用
    const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
    assert.ok(css.includes('@media (min-width:1200px)') && css.includes('[data-ytps-desktop-layout="right"]'));

    app.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLS;
    globalThis.sessionStorage = prevSS;
  }
});

test('v1.2.25 人设馆电脑端底边调高度、底角同步调宽高与双击还原（覆盖居中/侧靠/浮窗并跨刷新持久化）', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLS = globalThis.localStorage;
  const prevSS = globalThis.sessionStorage;

  const storeMap = new Map();
  const fakeStorage = {
    getItem: k => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: k => storeMap.delete(k),
  };
  const docListeners = new Map();
  const doc = {
    documentElement: { clientWidth: 1680, clientHeight: 1000 },
    body: null,
    createElement: tag => createMiniEl(tag, doc),
    addEventListener: (t, fn) => { if (!docListeners.has(t)) docListeners.set(t, []); docListeners.get(t).push(fn); },
    removeEventListener: (t, fn) => { const arr = docListeners.get(t); if (arr) docListeners.set(t, arr.filter(x => x !== fn)); },
    dispatchEvent: evt => { for (const fn of (docListeners.get(evt.type) || [])) fn(evt); },
    querySelector: sel => (sel === '#PersonaManagement' ? drawer : sel === '#persona-management-block' ? host : sel.includes('.drawer-icon') ? icon : null),
    querySelectorAll: () => [],
  };
  doc.body = createMiniEl('body', doc);
  const drawer = createMiniEl('div', doc);
  drawer.id = 'PersonaManagement';
  drawer.className = 'drawer-content openDrawer ytps-drawer-takeover';
  const host = createMiniEl('div', doc);
  host.id = 'persona-management-block';
  const icon = createMiniEl('div', doc);
  icon.className = 'drawer-icon';
  drawer.append(host);
  doc.body.append(drawer, icon);

  const win = {
    innerWidth: 1680,
    innerHeight: 1000,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '48px', paddingBottom: '0px' }),
  };

  globalThis.document = doc;
  globalThis.window = win;
  globalThis.localStorage = fakeStorage;
  globalThis.sessionStorage = fakeStorage;

  try {
    const app = createApp({ adapter: { findNativePersonaPanel: () => host }, actions: {} });
    app.open();

    // 1) 渲染底边与双底角手柄
    assert.ok(app.root.innerHTML.includes('ytps-resize-handle is-bottom'), '应渲染底边高度手柄');
    assert.ok(app.root.innerHTML.includes('ytps-resize-handle is-corner-bl'), '应渲染左下角缩放手柄');
    assert.ok(app.root.innerHTML.includes('ytps-resize-handle is-corner-br'), '应渲染右下角缩放手柄');

    // 2) 居中模式下可直接拖动底边调高并持久化（忽略居中态水平调宽）
    app.onPointerDown({
      button: 0,
      clientX: 600,
      clientY: 696,
      target: { closest: sel => (sel === '.ytps-resize-handle' ? { dataset: { edge: 'bottom' } } : null) },
      preventDefault() {},
      stopPropagation() {},
    });
    doc.dispatchEvent({ type: 'pointermove', clientX: 600, clientY: 856 });
    doc.dispatchEvent({ type: 'pointerup' });
    assert.equal(drawer.getAttribute('data-ytps-custom-height'), '1');
    assert.equal(drawer.style.getPropertyValue('--ytps-dock-height'), '800px');
    assert.equal(app.desktopLayout.height, 800);

    // 3) 双击底边手柄一键还原默认高度（height -> null）
    app.root.dispatchEvent({
      type: 'dblclick',
      target: { closest: sel => (sel === '.ytps-resize-handle' ? { dataset: { edge: 'bottom' } } : null) },
    });
    assert.equal(app.desktopLayout.height, null);
    assert.equal(drawer.getAttribute('data-ytps-custom-height'), null);
    assert.equal(drawer.style.getPropertyValue('--ytps-dock-height'), '');

    // 4) 浮窗模式下拖动左下角，同时改变宽度、高度并反向同步 left 坐标
    app.updateDesktopLayout({ mode: 'float', width: 430, left: 480, top: 56 });
    app.onPointerDown({
      button: 0,
      clientX: 480,
      clientY: 696,
      target: { closest: sel => (sel === '.ytps-resize-handle' ? { dataset: { edge: 'bottom-left' } } : null) },
      preventDefault() {},
      stopPropagation() {},
    });
    doc.dispatchEvent({ type: 'pointermove', clientX: 420, clientY: 796 });
    doc.dispatchEvent({ type: 'pointerup' });
    assert.equal(app.desktopLayout.width, 490);
    assert.equal(app.desktopLayout.height, 740);
    assert.equal(app.desktopLayout.left, 420);
    assert.equal(drawer.style.getPropertyValue('--ytps-side-width'), '490px');
    assert.equal(drawer.style.getPropertyValue('--ytps-dock-height'), '740px');
    assert.equal(drawer.style.getPropertyValue('--ytps-float-left'), '420px');

    // 5) 双击底角一键还原默认宽度与高度
    app.root.dispatchEvent({
      type: 'dblclick',
      target: { closest: sel => (sel === '.ytps-resize-handle' ? { dataset: { edge: 'bottom-left' } } : null) },
    });
    assert.equal(app.desktopLayout.width, 430);
    assert.equal(app.desktopLayout.height, null);
    assert.equal(drawer.getAttribute('data-ytps-custom-height'), null);

    // 6) 窄屏（< 1200px）自动清理自定义高度属性
    app.updateDesktopLayout({ mode: 'right', width: 460, height: 720 });
    assert.equal(drawer.getAttribute('data-ytps-custom-height'), '1');
    win.innerWidth = 900;
    app.applyDesktopLayout();
    assert.equal(drawer.getAttribute('data-ytps-custom-height'), null);
    assert.equal(drawer.style.getPropertyValue('--ytps-dock-height'), '');

    // 7) CSS 规则检查：支持居中/侧靠/浮窗自定义高度与底边/底角手柄
    const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
    assert.ok(css.includes('[data-ytps-custom-height="1"]'));
    assert.ok(css.includes('.ytps-resize-handle.is-bottom'));
    assert.ok(css.includes('.ytps-resize-handle.is-corner-bl'));
    assert.ok(css.includes('.ytps-resize-handle.is-corner-br'));

    app.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLS;
    globalThis.sessionStorage = prevSS;
  }
});

test('v1.2.26 人设馆桌面顶条防主题撑大越界 + 侧边自动贴顶 10px 与浮窗拖到顶部 8px', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLS = globalThis.localStorage;
  const prevSS = globalThis.sessionStorage;

  const storeMap = new Map();
  const fakeStorage = {
    getItem: k => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: k => storeMap.delete(k),
  };
  const docListeners = new Map();
  let topbarRect = { left: 560, right: 1360, top: 0, bottom: 44, width: 800, height: 44 };
  const fakeTopbar = {
    hidden: false,
    getBoundingClientRect: () => topbarRect,
  };
  const doc = {
    documentElement: { clientWidth: 1920, clientHeight: 1080 },
    body: null,
    createElement: tag => createMiniEl(tag, doc),
    addEventListener: (t, fn) => { if (!docListeners.has(t)) docListeners.set(t, []); docListeners.get(t).push(fn); },
    removeEventListener: (t, fn) => { const arr = docListeners.get(t); if (arr) docListeners.set(t, arr.filter(x => x !== fn)); },
    dispatchEvent: evt => { for (const fn of (docListeners.get(evt.type) || [])) fn(evt); },
    querySelector: sel => {
      if (sel === '#PersonaManagement') return drawer;
      if (sel === '#persona-management-block') return host;
      if (sel === '.stm-topbar') return fakeTopbar;
      if (sel.includes('.drawer-icon')) return icon;
      return null;
    },
    querySelectorAll: () => [],
  };
  doc.body = createMiniEl('body', doc);
  const drawer = createMiniEl('div', doc);
  drawer.id = 'PersonaManagement';
  drawer.className = 'drawer-content openDrawer ytps-drawer-takeover';
  const host = createMiniEl('div', doc);
  host.id = 'persona-management-block';
  const icon = createMiniEl('div', doc);
  icon.className = 'drawer-icon';
  drawer.append(host);
  doc.body.append(drawer, icon);

  const win = {
    innerWidth: 1920,
    innerHeight: 1080,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: el => {
      if (el === doc.body) return { getPropertyValue: () => '48px', paddingBottom: '0px' };
      return { display: 'flex', visibility: 'visible', opacity: '1', getPropertyValue: () => '' };
    },
  };

  globalThis.document = doc;
  globalThis.window = win;
  globalThis.localStorage = fakeStorage;
  globalThis.sessionStorage = fakeStorage;

  try {
    const app = createApp({ adapter: { findNativePersonaPanel: () => host }, actions: {} });
    app.open();

    // 1) 居中顶栏未覆盖左右两侧空白时，侧靠直接贴顶 10px
    app.updateDesktopLayout({ mode: 'left', width: 430 });
    assert.equal(drawer.style.getPropertyValue('--ytps-side-top'), '10px');

    // 2) 满宽顶栏美化覆盖全屏时，侧靠自动避让顶栏下方（54px）
    topbarRect = { left: 0, right: 1920, top: 0, bottom: 48, width: 1920, height: 48 };
    app.applyDesktopLayout();
    assert.equal(drawer.style.getPropertyValue('--ytps-side-top'), '54px');

    // 3) 自由拖动浮窗可一直拖到距顶部 8px
    app.onPointerDown({
      button: 0,
      clientX: 520,
      clientY: 70,
      target: { closest: sel => (sel === '.ytps-desktop-drag' ? {} : null) },
    });
    doc.dispatchEvent({ type: 'pointermove', clientX: 600, clientY: 10 });
    doc.dispatchEvent({ type: 'pointerup' });
    assert.equal(app.desktopLayout.mode, 'float');
    assert.equal(app.desktopLayout.top, 8);
    assert.equal(drawer.style.getPropertyValue('--ytps-float-top'), '8px');

    // 4) 窄屏（< 1200px）完整清理 --ytps-side-top 与桌面状态
    win.innerWidth = 414;
    app.applyDesktopLayout();
    assert.equal(drawer.style.getPropertyValue('--ytps-side-top'), '');
    assert.equal(drawer.getAttribute('data-ytps-desktop-layout'), null);

    // 5) CSS 守卫：桌面顶条分段控件与按钮锁定 max-height/min-height !important，防止被主题撑出底边
    const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
    assert.ok(css.includes('#yt-persona-native-workspace .ytps-desktop-mode-seg'));
    assert.ok(css.includes('max-height:20px !important;'));
    assert.ok(css.includes('top:var(--ytps-side-top'));

    app.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLS;
    globalThis.sessionStorage = prevSS;
  }
});
