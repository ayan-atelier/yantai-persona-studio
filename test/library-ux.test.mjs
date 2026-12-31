import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { classifyGalleryThumbOrientation, clusterSameNamePersonas, createApp, groupSameNamePersonas } from '../ui.js';

function createMiniDomEnv() {
  const makeNode = (tagName = 'div', attrs = {}) => {
    const node = {
      tagName: String(tagName).toUpperCase(),
      id: attrs.id || '',
      className: attrs.className || '',
      dataset: { ...(attrs.dataset || {}) },
      style: {
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, String(v)); },
        removeProperty(k) { this._props.delete(k); },
        getPropertyValue(k) { return this._props.get(k) || ''; },
      },
      attributes: new Map(),
      listeners: new Map(),
      scrollTop: 0,
      scrollHeight: 1200,
      hidden: false,
      isConnected: true,
      parentNode: null,
      children: [],
      textContent: '',
      _innerHTML: '',
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.get(k) ?? null; },
      removeAttribute(k) { this.attributes.delete(k); },
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = this.listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      prepend(child) {
        child.parentNode = this;
        this.children.unshift(child);
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
      },
      remove() {
        this.isConnected = false;
      },
      contains(target) {
        if (!target) return false;
        if (target === this) return true;
        return this.children.some(c => c === target || c.contains?.(target));
      },
      closest(sel) {
        if (sel.includes('#PersonaManagement') || sel.includes('.drawer-content')) return drawer;
        return null;
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 390, bottom: 780, width: 390, height: 780 };
      },
      classList: {
        _set: new Set(String(attrs.className || '').split(/\s+/).filter(Boolean)),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, force) {
          if (force === undefined) {
            if (this._set.has(c)) this._set.delete(c);
            else this._set.add(c);
          } else if (force) this._set.add(c);
          else this._set.delete(c);
        },
        contains(c) { return this._set.has(c); },
      },
      querySelector(sel) {
        if (this._subNodes && this._subNodes.has(sel)) return this._subNodes.get(sel);
        return null;
      },
      querySelectorAll() { return []; },
    };

    Object.defineProperty(node, 'innerHTML', {
      get() { return this._innerHTML; },
      set(val) {
        this._innerHTML = String(val ?? '');
        // Simulate real browser DOM recreation on innerHTML write:
        // fresh child nodes with scrollTop = 0 and a brand-new <input>.
        if (this.id === 'yt-persona-native-workspace') {
          this._renderCount = (this._renderCount || 0) + 1;
          const listNode = makeNode('div', { className: 'ytps-persona-list' });
          const resultsNode = makeNode('div', { className: 'ytps-library-results' });
          const galleryResultsNode = makeNode('div', { className: 'ytps-gallery-results' });
          const countNode = makeNode('span', { className: 'ytps-count' });
          const queryInput = makeNode('input', { dataset: { field: 'query' } });
          const assetQueryInput = makeNode('input', { dataset: { field: 'assetQuery' } });
          queryInput.focus = () => { doc.activeElement = queryInput; };
          assetQueryInput.focus = () => { doc.activeElement = assetQueryInput; };
          this.children = [queryInput, assetQueryInput, countNode, resultsNode, galleryResultsNode, listNode];
          this._subNodes = new Map([
            ['.ytps-persona-list', listNode],
            ['.ytps-library-results', resultsNode],
            ['.ytps-gallery-results', galleryResultsNode],
            ['.ytps-toolbar .ytps-count', countNode],
            ['[data-field="query"]', queryInput],
            ['[data-field="assetQuery"]', assetQueryInput],
          ]);
        }
      },
    });
    return node;
  };

  const drawer = makeNode('div', { id: 'PersonaManagement', className: 'drawer-content openDrawer' });
  const host = makeNode('div', { id: 'persona-management-block' });
  host.parentNode = drawer;
  drawer.children.push(host);

  const doc = {
    activeElement: null,
    createElement: tag => makeNode(tag),
    querySelector: sel => (sel === '#persona-management-block' ? host : sel === '#PersonaManagement' ? drawer : null),
    querySelectorAll: sel => (sel === '#persona-management-block' ? [host] : []),
    getElementById: id => (id === 'PersonaManagement' ? drawer : id === 'persona-management-block' ? host : null),
    addEventListener() {},
    removeEventListener() {},
  };

  return { doc, drawer, host };
}

test('v1.2.20 重名 U 人设自动集中相邻显示且保留最新优先顺序', () => {
  const input = [
    { id: 'a3', name: '林晚', title: '大学版' },
    { id: 'b1', name: '江沉', title: '现代' },
    { id: 'c1', name: '谢知意', title: '古风' },
    { id: 'a2', name: ' 林晚 ', title: '古风版' },
    { id: 'd1', name: 'Alice', title: 'v2' },
    { id: 'a1', name: '林晚', title: '初版' },
    { id: 'd0', name: 'alice', title: 'v1' },
    { id: 'b0', name: '江沉', title: '校园' },
  ];
  const clustered = clusterSameNamePersonas(input);
  assert.deepEqual(
    clustered.map(p => p.id),
    ['a3', 'a2', 'a1', 'b1', 'b0', 'c1', 'd1', 'd0'],
    '同名（忽略首尾空格和大小写）人设必须紧挨着排在一起，同时整体仍按最新出现顺序排列',
  );

  // 空名条目不强行互相合并，各自保持原位
  const withEmpty = [
    { id: 'e1', name: '' },
    { id: 'x1', name: '苏砚' },
    { id: 'e2', name: '   ' },
    { id: 'x2', name: '苏砚' },
  ];
  assert.deepEqual(
    clusterSameNamePersonas(withEmpty).map(p => p.id),
    ['e1', 'x1', 'x2', 'e2'],
  );
});

test('v1.2.20 人设档案分组/多选重绘保留滚动位置，搜索输入与后台刷新绝不销毁搜索输入框（保住手机键盘）', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const { doc, drawer } = createMiniDomEnv();
  globalThis.document = doc;
  globalThis.window = { innerWidth: 390, innerHeight: 844, addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const personas = [
      { id: 'p1', name: '林晚', title: '旧版', description: '古风设定' },
      { id: 'p2', name: '江沉', title: '现代', description: '都市设定' },
      { id: 'p3', name: '谢知意', title: '校园', description: '学院设定' },
      { id: 'p4', name: '林晚', title: '新版', description: '现代设定' },
    ];
    const app = createApp({
      actions: {
        setLibraryGroup: async () => {},
      },
    });
    app.mount();
    app.state.activeTab = 'library';
    app.localUi = { ...(app.localUi || {}), tab: 'library', libraryGroup: 'all', libraryTags: [] };
    app.update({
      personas,
      personaGroups: [{ id: 'g1', name: '古风' }],
      personaMeta: {},
    });

    // 验证列表内重名「林晚」已紧挨着排在一起（p4、p1 在江沉/谢知意之前相邻）
    const { list } = app.filteredLibraryPersonas();
    assert.deepEqual(list.map(p => p.id), ['p4', 'p1', 'p3', 'p2']);

    // 1) 模拟用户滑到列表下方后勾选批量/分组触发重绘：滚动位置必须原位保留，不能跳回 0
    app.root.querySelector('.ytps-persona-list').scrollTop = 320;
    drawer.scrollTop = 140;
    app.state.libraryBatchMode = true;
    app.state.librarySelectedIds = ['p2'];
    app.render();
    assert.equal(app.root.querySelector('.ytps-persona-list').scrollTop, 320, '批量勾选重绘后列表 scrollTop 应原地保留');
    assert.equal(drawer.scrollTop, 140, '批量勾选重绘后外层抽屉 scrollTop 应原地保留');

    // 2) 模拟切换顶部「分组筛选」下拉框：应当正常回到顶部
    app.onChange({ target: { type: 'select-one', value: 'g1', dataset: { field: 'libraryGroup' } } });
    assert.equal(app.root.querySelector('.ytps-persona-list').scrollTop, 0, '切换分组筛选时应回到新分组列表顶部');

    // 切回「全部」准备测搜索框
    app.onChange({ target: { type: 'select-one', value: 'all', dataset: { field: 'libraryGroup' } } });
    const rendersBeforeSearch = app.root._renderCount;
    const liveSearchInput = app.root.querySelector('[data-field="query"]');
    liveSearchInput.focus();

    // 3) 模拟手机端在搜索栏打字 & 删字：只局部刷新 .ytps-library-results 和 .ytps-count，绝不销毁 input！
    liveSearchInput.value = '林';
    app.onInput({ target: liveSearchInput });
    assert.equal(app.root._renderCount, rendersBeforeSearch, '搜索输入不得整页重建 innerHTML');
    assert.equal(app.root.querySelector('[data-field="query"]'), liveSearchInput, '搜索 <input> 必须是同一个活节点，避免手机软键盘收起');
    assert.equal(doc.activeElement, liveSearchInput, '搜索框焦点全程不丢失');
    assert.equal(app.root.querySelector('.ytps-toolbar .ytps-count').textContent, '2 / 4');
    assert.match(app.root.querySelector('.ytps-library-results').innerHTML, /林晚/);

    // 删字回到空查询，同样不重建 input
    liveSearchInput.value = '';
    app.onInput({ target: liveSearchInput });
    assert.equal(app.root._renderCount, rendersBeforeSearch, '删除搜索字同样不得重建 innerHTML');
    assert.equal(app.root.querySelector('.ytps-toolbar .ytps-count').textContent, '4 / 4');

    // 4) 模拟搜索框正聚焦打字期间酒馆后台触发 update()：同样保护搜索框不销毁！
    liveSearchInput.value = '江';
    app.onInput({ target: liveSearchInput });
    app.update({
      personas,
      personaGroups: [{ id: 'g1', name: '古风' }],
      personaMeta: {},
    });
    assert.equal(app.root._renderCount, rendersBeforeSearch, '搜索框聚焦期间收到后台 update 不得销毁重建搜索框');
    assert.equal(doc.activeElement, liveSearchInput);
    assert.equal(app.root.querySelector('.ytps-toolbar .ytps-count').textContent, '1 / 4');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
  }
});

test('v1.2.21 同名合辑（主人设封面文件夹）折叠、封面优先级、搜索角色名自动展开与头像库防溢出样式校验', async () => {
  // 1) 纯分组与封面优先级：variantCover > isCurrent > isDefault > 无角色卡绑定通用原版 > 最新
  const personas = [
    { id: 'u1', name: '小鱼', title: '适配·陆沉', description: '陆沉线设定', connections: [{ type: 'character', id: 'luchen.png' }] },
    { id: 'u2', name: '小鱼', title: '通用原版', description: '通用母版设定', connections: [] },
    { id: 'u3', name: '小鱼', title: '适配·周之逸', description: '周之逸线设定', isCurrent: true, connections: [{ type: 'character', id: 'zhou.png' }] },
    { id: 'o1', name: '独立人设', title: '单份', description: '只有一个版本' },
  ];

  // 无显式封面时优先选当前激活的 u3
  const autoGrouped = groupSameNamePersonas(personas, {});
  assert.equal(autoGrouped.length, 2);
  assert.equal(autoGrouped[0].isFolder, true);
  assert.equal(autoGrouped[0].cover.id, 'u3');
  assert.equal(autoGrouped[0].variants.length, 3);
  assert.equal(autoGrouped[1].isFolder, false);

  // 指定 variantCover = u2 后封面切到 u2，且当前激活的 u3 紧排其后
  const pinnedGrouped = groupSameNamePersonas(personas, { u2: { variantCover: true } });
  assert.equal(pinnedGrouped[0].cover.id, 'u2');
  assert.deepEqual(pinnedGrouped[0].variants.map(v => v.id), ['u2', 'u3', 'u1']);

  // 无当前激活也无封面时优先选无单卡绑定的通用原版 u2
  const baseOnly = personas.map(p => ({ ...p, isCurrent: false }));
  const baseGrouped = groupSameNamePersonas(baseOnly, {});
  assert.equal(baseGrouped[0].cover.id, 'u2');

  // 2) UI 渲染：默认折叠为 1 张封面卡，点击展开分支抽屉，搜绑定角色名自动展开，切平铺/批量全展开
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const { doc } = createMiniDomEnv();
  globalThis.document = doc;
  globalThis.window = { innerWidth: 390, innerHeight: 844, addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    let coverSetCall = null;
    let variantCreatedFrom = '';
    const app = createApp({
      actions: {
        setVariantCover: async (id, members) => { coverSetCall = { id, members }; },
        createVariantPersona: async id => { variantCreatedFrom = id; },
      },
    });
    app.mount();
    app.state.activeTab = 'library';
    app.state.libraryFoldSameName = true;
    app.localUi = { ...(app.localUi || {}), tab: 'library', libraryGroup: 'all', libraryTags: [], libraryFoldSameName: true };
    app.update({
      personas,
      nativeGallery: [
        { id: 'native-card-luchen.png', avatarId: 'luchen.png', name: '陆沉' },
        { id: 'native-card-zhou.png', avatarId: 'zhou.png', name: '周之逸' },
      ],
      personaMeta: { u2: { variantCover: true } },
    });

    const fireAction = async dataset => {
      const btn = doc.createElement('button');
      btn.dataset = { ...dataset };
      app.root.appendChild(btn);
      await app.onClick({
        target: { closest: () => btn },
        preventDefault() {},
        stopPropagation() {},
      });
    };

    // 默认折叠：显示「3 个版本」合辑卡且尚未展开抽屉
    assert.match(app.root.innerHTML, /3 个版本/);
    assert.match(app.root.innerHTML, /data-action="toggle-library-fold"/);
    assert.doesNotMatch(app.root.innerHTML, /class="ytps-variant-drawer"/);

    // 点击展开合辑文件夹 -> 出现分支抽屉与新建分支按钮
    await fireAction({ action: 'toggle-variant-folder', folderKey: 'name:小鱼' });
    assert.match(app.root.innerHTML, /class="ytps-variant-drawer"/);
    assert.match(app.root.innerHTML, /适配·陆沉/);
    assert.match(app.root.innerHTML, /已绑定：陆沉/);

    // 点击设为封面与衍生分支均正确派发 action
    await fireAction({ action: 'set-variant-cover', id: 'u1', members: 'u2,u3,u1' });
    assert.equal(coverSetCall?.id, 'u1');
    assert.deepEqual(coverSetCall?.members, ['u2', 'u3', 'u1']);

    await fireAction({ action: 'create-variant', id: 'u2' });
    assert.equal(variantCreatedFrom, 'u2');

    // 收起文件夹后，搜索绑定角色名「陆沉」能精准搜到对应分支
    await fireAction({ action: 'toggle-variant-folder', folderKey: 'name:小鱼' });
    app.state.query = '陆沉';
    const { list: searchHits } = app.filteredLibraryPersonas();
    assert.deepEqual(searchHits.map(p => p.id), ['u1']);

    // 切换平铺后不再渲染合辑文件夹
    app.state.query = '';
    await fireAction({ action: 'toggle-library-fold' });
    assert.equal(app.state.libraryFoldSameName, false);
    assert.doesNotMatch(app.root.innerHTML, /class="ytps-variant-folder/);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
  }

  // 3) 校验头像库预览框 CSS 修复防溢出与 object-fit:cover 铺满
  const cssText = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.match(cssText, /\.ytps-asset-thumb\s*\{[^}]*position:relative;[^}]*overflow:hidden;/);
  assert.match(cssText, /\.ytps-asset-thumb img\s*\{[^}]*position:absolute;\s*inset:0;[^}]*object-fit:cover !important;/);
});

test('v1.2.22 移动端编辑人设防闪屏：聚焦编辑输入框时跳过后台全量重绘，且头像区移除 backdrop-filter/translateZ(0) 并启用绘制隔离', () => {
  const { doc, win } = createMiniDomEnv();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const personas = [
      { id: 'u1', name: '{{user}}', title: '测试备注', description: '原始描述', createdAt: 1000 },
    ];
    const app = createApp({
      version: '1.2.22',
      adapter: { findNativePersonaPanel: () => doc.querySelector('#persona-management-block') },
      actions: {},
      getState: () => ({ state: { ui: { tab: 'editor', editingPersonaId: 'u1' } }, current: {}, target: {} }),
    });
    app.setLocalUi({ tab: 'editor', editingPersonaId: 'u1' });
    app.open();
    app.update({
      state: { ui: { tab: 'editor', editingPersonaId: 'u1' }, personaMeta: {} },
      personas,
      current: { personaId: 'u1' },
      bindings: {},
    });

    const descEl = doc.createElement('textarea');
    descEl.dataset = { field: 'editorDescription' };
    app.root.appendChild(descEl);
    doc.activeElement = descEl;

    const rendersBefore = app.root._renderCount || 0;
    // 模拟后台事件（第三方人设扩展 / focus 恢复）触发 update()
    app.update({
      state: { ui: { tab: 'editor', editingPersonaId: 'u1' }, personaMeta: {} },
      personas: [
        { id: 'u1', name: '{{user}}', title: '外部同步备注', description: '原始描述', createdAt: 1000 },
      ],
      current: { personaId: 'u1' },
      bindings: {},
    });
    assert.equal(app.root._renderCount || 0, rendersBefore, '编辑描述聚焦期间后台 update 绝不能触发 innerHTML 重建');
    assert.equal(doc.activeElement, descEl, '焦点应牢牢停留在编辑框内不丢键盘');

    // 移出焦点后后台 update 恢复正常刷新
    doc.activeElement = null;
    app.update({
      state: { ui: { tab: 'editor', editingPersonaId: 'u1' }, personaMeta: {} },
      personas: [
        { id: 'u1', name: '{{user}}', title: '外部同步备注', description: '原始描述', createdAt: 1000 },
      ],
      current: { personaId: 'u1' },
      bindings: {},
    });
    assert.equal(app.root._renderCount || 0, rendersBefore + 1, '失焦后后台 update 应正常刷新视图');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
  }

  const cssText = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.match(cssText, /\.ytps-editor-avatar\s*\{[^}]*isolation:isolate;\s*contain:paint;/);
  assert.doesNotMatch(cssText, /\.ytps-editor-avatar-hint\s*\{[^}]*backdrop-filter:/);
  assert.doesNotMatch(cssText, /\.ytps-editor-avatar-ambient\s*\{[^}]*translateZ\(0\)/);
});

test('v1.2.23 一键跳转人设绑定世界书：当前人设卡/编辑页/预览弹窗均展示跳转入口，优先走伴侣桥接并兜底酒馆原生世界书', async () => {
  const { openPersonaLorebook } = await import('../adapter.js');
  const { doc, win } = createMiniDomEnv();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const openedBooks = [];
    const personas = [
      { id: 'u1', name: '小砚', title: '测试人设', description: '一段人设描述', lorebook: '小砚专属世界书', isCurrent: true, createdAt: 1000 },
    ];
    const app = createApp({
      version: '1.2.23',
      adapter: { findNativePersonaPanel: () => doc.querySelector('#persona-management-block') },
      actions: {
        openPersonaLorebook: async bookName => {
          openedBooks.push(bookName);
          return { ok: true };
        },
      },
      getState: () => ({ state: { ui: { tab: 'current' } }, current: { persona: personas[0], scope: 'card' }, target: {} }),
    });
    app.open();
    app.update({
      state: { ui: { tab: 'current' }, personaMeta: {} },
      personas,
      current: { personaId: 'u1', persona: personas[0], scope: 'card' },
      bindings: { card: 'u1' },
    });

    // 1) 当前人设页签渲染跳转胶囊按钮并可点击触发 openPersonaLorebook
    assert.match(app.root.innerHTML, /data-action="open-lorebook"/);
    assert.match(app.root.innerHTML, /data-book="小砚专属世界书"/);
    const jumpBtn = doc.createElement('button');
    jumpBtn.dataset = { action: 'open-lorebook', book: '小砚专属世界书' };
    app.root.appendChild(jumpBtn);
    await app.onClick({ target: { closest: () => jumpBtn }, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(openedBooks, ['小砚专属世界书']);

    // 2) 编辑页绑定世界书栏同时展示「选择」与「查看」直达按钮
    app.setLocalUi({ tab: 'editor', editingPersonaId: 'u1' });
    app.state.activeTab = 'editor';
    app.state.editingPersonaId = 'u1';
    app.render();
    assert.match(app.root.innerHTML, /data-action="choose-lorebook"/);
    assert.match(app.root.innerHTML, /ytps-lorebook-open-btn/);

    // 3) adapter.openPersonaLorebook 优先走 SillyTavern 伴侣桥接
    const mateOpened = [];
    const mockRootWithMate = {
      [Symbol.for('yantai.control.registry.v1')]: {
        modules: new Map([
          ['st-mate', {
            getStatus: () => ({ enabled: true }),
            openWorldBook: name => mateOpened.push(name),
          }],
        ]),
      },
    };
    const rMate = await openPersonaLorebook('小砚专属世界书', { root: mockRootWithMate, doc });
    assert.equal(rMate.ok, true);
    assert.equal(rMate.target, 'st-mate');
    assert.deepEqual(mateOpened, ['小砚专属世界书']);

    // 4) 无伴侣或伴侣关闭时兜底酒馆官方 openWorldInfoEditor
    const nativeOpened = [];
    const rNative = await openPersonaLorebook('小砚专属世界书', {
      root: {},
      doc,
      worldInfoLoader: async () => ({
        openWorldInfoEditor: name => nativeOpened.push(name),
      }),
    });
    assert.equal(rNative.ok, true);
    assert.equal(rNative.target, 'native-api');
    assert.deepEqual(nativeOpened, ['小砚专属世界书']);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
  }
});

test('v1.2.24 图库 3:4 智能护脸构图：按原图比例自动分流（超长竖图贴顶锁脸 / 竖图黄金位 / 横图模糊底不裁边）+ 工具栏智能/全图切换', async () => {
  // 1) 纯比例分类校验
  assert.equal(classifyGalleryThumbOrientation(720, 1280), 'tall');
  assert.equal(classifyGalleryThumbOrientation(900, 1200), 'portrait');
  assert.equal(classifyGalleryThumbOrientation(1000, 1000), 'square');
  assert.equal(classifyGalleryThumbOrientation(1600, 900), 'landscape');
  assert.equal(classifyGalleryThumbOrientation(0, 0), 'portrait');

  // 2) 运行时按图分类与「智能 / 全图」切换校验
  const { doc, win } = createMiniDomEnv();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const app = createApp({
      version: '1.2.24',
      adapter: { findNativePersonaPanel: () => doc.querySelector('#persona-management-block') },
      actions: {},
      getState: () => ({
        state: {
          gallery: [
            { id: 'a1', name: '竖图人像', kind: 'avatar', url: '/img/tall.png' },
            { id: 'a2', name: '横图风景', kind: 'avatar', url: '/img/wide.png' },
          ],
        },
        personas: [{ id: 'u1', name: '阿砚' }],
        current: {},
        target: {},
      }),
    });
    app.mount();
    app.setLocalUi({ tab: 'gallery', gallerySheet: 'avatars' });
    app.state.activeTab = 'gallery';
    app.state.gallery = [
      { id: 'a1', name: '竖图人像', kind: 'avatar', url: '/img/tall.png' },
      { id: 'a2', name: '横图风景', kind: 'avatar', url: '/img/wide.png' },
    ];
    app.render();

    assert.match(app.root.innerHTML, /data-action="toggle-gallery-fit"/, '图库工具栏必须提供智能/全图切换钮');
    assert.doesNotMatch(app.root.innerHTML, /ytps-gallery-grid[^"]*is-fit-contain/, '默认启用智能 3:4 护脸模式');

    // 模拟加载超长竖图 vs 横图
    const tallThumb = doc.createElement('div');
    tallThumb.className = 'ytps-asset-thumb';
    const tallImg = { tagName: 'IMG', naturalWidth: 720, naturalHeight: 1280, src: '/img/tall.png', closest: () => tallThumb };
    assert.equal(app.applyGalleryThumbOrientation(tallImg), 'tall');
    assert.equal(tallThumb.classList.contains('is-orient-tall'), true);
    assert.equal(tallThumb.style.getPropertyValue('--ytps-thumb-bg'), '', '智能模式下竖图不需要模糊底');

    const wideThumb = doc.createElement('div');
    wideThumb.className = 'ytps-asset-thumb';
    const wideImg = { tagName: 'IMG', naturalWidth: 1600, naturalHeight: 900, src: '/img/wide.png', closest: () => wideThumb };
    assert.equal(app.applyGalleryThumbOrientation(wideImg), 'landscape');
    assert.equal(wideThumb.classList.contains('is-orient-landscape'), true);
    assert.match(wideThumb.style.getPropertyValue('--ytps-thumb-bg'), /url\("\/img\/wide\.png"\)/, '横图自动挂载同图模糊底防裁左右');

    // 点击切换到「全图」模式
    const fitBtn = doc.createElement('button');
    fitBtn.dataset.action = 'toggle-gallery-fit';
    app.root.appendChild(fitBtn);
    await app.onClick({ target: { closest: () => fitBtn }, preventDefault() {}, stopPropagation() {} });
    assert.equal(app.state.galleryThumbFit, 'contain');
    assert.match(app.root.innerHTML, /ytps-gallery-grid[^"]*is-fit-contain/, '切至全图模式后网格挂载 is-fit-contain');

    // 全图模式下竖图也自动启用同图模糊底
    app.applyGalleryThumbOrientation(tallImg);
    assert.match(tallThumb.style.getPropertyValue('--ytps-thumb-bg'), /url\("\/img\/tall\.png"\)/);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
  }

  // 3) CSS 核验：3:4 画册比例、默认护脸重心 50% 18%、超长竖图 50% 10%、观月札记高权重压制
  const cssText = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.match(cssText, /\.ytps-asset-thumb\s*\{[^}]*aspect-ratio:3 \/ 4;/);
  assert.match(cssText, /\.ytps-asset-thumb img\s*\{[^}]*object-position:50% 18% !important;/);
  assert.match(cssText, /\.ytps-asset-thumb\.is-orient-tall > img\s*\{[^}]*object-position:50% 10% !important;/);
  assert.match(cssText, /#PersonaManagement #yt-persona-native-workspace \.ytps-asset-thumb\.is-orient-landscape > img/);
  assert.match(cssText, /\.ytps-current-avatar img,\.ytps-row-avatar img\s*\{[^}]*object-position:50% 18%;/);
});

test('v1.2.31 人设编辑页自动保存：输入防抖自动落盘、切页/关闭自动补盘，且新建人设表单绝不误自动创建', async () => {
  const { doc, win } = createMiniDomEnv();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const savedCalls = [];
    const createdCalls = [];
    const personas = [
      { id: 'u-auto.png', name: '青天素雪', title: '旧备注', description: '旧描述', lorebook: '', isCurrent: true },
    ];
    const app = createApp({
      version: '1.2.31',
      adapter: { findNativePersonaPanel: () => doc.querySelector('#persona-management-block') },
      actions: {
        updatePersona: async (id, patch) => {
          savedCalls.push({ id, patch });
          personas[0] = { ...personas[0], name: patch.name, title: patch.note, description: patch.description };
        },
        createPersona: async payload => {
          createdCalls.push(payload);
          return { id: 'new-1.png', name: payload.name };
        },
        setTab: async () => {},
        setEditingPersona: async () => {},
        startNewPersona: async () => {},
      },
      getState: () => ({ state: { ui: { tab: 'editor' } }, current: { persona: personas[0], scope: 'card' }, target: {} }),
    });
    app.open();
    app.update({
      state: { ui: { tab: 'editor' }, personaMeta: {} },
      personas,
      current: { personaId: 'u-auto.png', persona: personas[0], scope: 'card' },
      bindings: { card: 'u-auto.png' },
    });
    app.state.activeTab = 'editor';
    app.state.editingPersonaId = 'u-auto.png';
    app.render();
    assert.match(app.root.innerHTML, /ytps-editor-save-state/, '编辑页应展示自动保存状态徽标');

    // 1) 编辑正文后无需点保存按钮，停手触发防抖自动保存（使用较短测试延迟验证）
    app.onInput({ target: { dataset: { field: 'editorDescription' }, value: '改后的新版人设描述' } });
    assert.equal(app._editorAutoSaveStatus, 'pending');
    app.scheduleEditorAutoSave(80);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(savedCalls.length, 1, '停手后应自动落盘一次');
    assert.equal(savedCalls[0].id, 'u-auto.png');
    assert.equal(savedCalls[0].patch.description, '改后的新版人设描述');
    assert.equal(app._editorAutoSaveStatus, 'saved');

    // 2) 刚改完备注还没到防抖时间就切走页签：必须立刻自动补盘绝不丢稿
    app.onInput({ target: { dataset: { field: 'editorNote' }, value: '刚改的备注' } });
    const tabBtn = doc.createElement('button');
    tabBtn.dataset = { action: 'tab', tab: 'current' };
    app.root.appendChild(tabBtn);
    await app.onClick({ target: { closest: () => tabBtn }, preventDefault() {}, stopPropagation() {} });
    assert.equal(savedCalls.length, 2, '切出编辑页前必须自动 flush 未存草稿');
    assert.equal(savedCalls[1].patch.note, '刚改的备注');

    // 3) 切到「新建人设」输入名字与描述：绝不触发自动保存或自动创建
    app.state.activeTab = 'create';
    app.state.creatingPersona = true;
    app.state.editorDraft = { id: '', name: '', note: '', description: '', lorebook: '', tags: [], tagColors: {}, tagInput: '' };
    app.onInput({ target: { dataset: { field: 'editorName' }, value: '未完成草稿' } });
    await app.flushEditorAutoSave({ silent: true });
    assert.equal(savedCalls.length, 2, '新建人设模式下不得误触发 updatePersona');
    assert.equal(createdCalls.length, 0, '新建人设模式下不得自动创建半成品');
    app.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
  }
});
