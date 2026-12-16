import assert from 'node:assert/strict';
import test from 'node:test';
import { clusterSameNamePersonas, createApp } from '../ui.js';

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
