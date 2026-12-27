import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PERSONA_TAG_PALETTE,
  contrastTagTextColor,
  normalizePersonaTagCatalog,
  normalizePersonaTagList,
  normalizeTagColor,
  readExternalPersonaTags,
} from '../adapter.js';
import { createApp } from '../ui.js';

test('normalizePersonaTagList cleans whitespace, strips #, deduplicates case-insensitively and splits commas', () => {
  assert.deepEqual(
    normalizePersonaTagList(' #女大， 现代, 女大、男高 ; 现代 '),
    ['女大', '现代', '男高'],
  );
  assert.deepEqual(normalizePersonaTagList(['  甜妹 ', '甜妹', '', null, '冷面']), ['甜妹', '冷面']);
});

test('contrastTagTextColor chooses dark ink on pastel colors and light ink on deep Morandi colors', () => {
  assert.equal(contrastTagTextColor('#f5e6b3'), '#1e1c1a');
  assert.equal(contrastTagTextColor('rgb(240, 220, 200)'), '#1e1c1a');
  assert.equal(contrastTagTextColor('#8b6f8e'), '#f8f6f2');
  assert.equal(contrastTagTextColor('#5f7f96'), '#f8f6f2');
  assert.equal(normalizeTagColor('javascript:alert(1)', '女大'), normalizeTagColor('', '女大'));
  assert.ok(PERSONA_TAG_PALETTE.includes(normalizeTagColor('', '女大')));
});

test('readExternalPersonaTags reads XiaoBai20001212/persona-tags (extensionSettings.personaTags.tagMap) seamlessly', () => {
  const ctx = {
    extensionSettings: {
      personaTags: {
        tagMap: {
          'user_a.png': ['女大', '现代'],
          'user_b.png': ['男高', '校园'],
        },
        tagOrder: ['女大', '男高', '现代', '校园'],
      },
    },
  };
  const ext = readExternalPersonaTags(ctx, null);
  assert.deepEqual(
    ext.byPersonaId['user_a.png'].map(t => t.name),
    ['女大', '现代'],
  );
  assert.deepEqual(
    ext.byPersonaId['user_b.png'].map(t => t.name),
    ['男高', '校园'],
  );
  assert.equal(ext.byPersonaId['user_a.png'][0].source, 'persona-tags');
  assert.ok(PERSONA_TAG_PALETTE.includes(ext.byPersonaId['user_a.png'][0].color));
  assert.deepEqual(ext.catalog.map(t => t.name), ['女大', '男高', '现代', '校园']);
});

test('readExternalPersonaTags reads both PersonaTools and Samueras/PersonaTags non-destructively with original colors', () => {
  const ctx = {
    extensionSettings: {
      PersonaTools: {
        persona_tags: [
          { id: 't1', name: '女大', color: '#9c6fa0' },
          { id: 't2', name: '现代', color: '#c48a47' },
        ],
        persona_tag_map: {
          'p1.png': ['t1', 't2'],
        },
      },
    },
  };
  const scriptMod = {
    settings: {
      persona_tags: [
        { id: 's1', name: '男高', color: '#a86762' },
        { id: 's2', name: '女大', color: '#9c6fa0' },
      ],
      persona_tag_map: {
        'p1.png': ['s2'],
        'p2.png': ['s1'],
      },
    },
  };

  const ext = readExternalPersonaTags(ctx, scriptMod);
  assert.deepEqual(
    ext.byPersonaId['p1.png'].map(t => [t.name, t.color]),
    [['女大', '#9c6fa0'], ['现代', '#c48a47']],
  );
  assert.deepEqual(
    ext.byPersonaId['p2.png'].map(t => [t.name, t.color]),
    [['男高', '#a86762']],
  );
  assert.equal(ext.catalog.length, 3);
});

test('Persona Studio library hides all tag chrome when no persona is tagged and renders pills + filters when tagged', () => {
  const app = createApp({ actions: {}, report: () => {} });

  // 1. Untagged state: zero tag rows and zero filter bar (clean for users who never tag)
  app.update({
    state: { personaMeta: {}, personaGroups: [], personaTags: [] },
    personas: [
      { id: 'u1.png', name: '清砚', title: '日常', description: '喜欢极简界面', isCurrent: true },
    ],
    externalTags: { byPersonaId: {}, catalog: [] },
  });
  const untaggedHtml = app.library();
  assert.equal(untaggedHtml.includes('ytps-row-tags'), false, '无标签人设不渲染卡片标签区');
  assert.equal(untaggedHtml.includes('ytps-tag-filter-bar'), false, '全局无标签时不渲染标签筛选条');
  assert.equal(app.current().includes('ytps-current-tags'), false, '当前人设无标签时不渲染标签区');

  // 2. Mixed state: p1 has external PersonaTags, p2 has native Persona Studio tags, p3 has no tags
  app.update({
    state: {
      personaMeta: {
        'p2.png': { tags: ['男高', '现代'], tagsUpdatedAt: 100 },
        'p3.png': { tags: [], tagsUpdatedAt: 100 }, // explicitly cleared override beats external tags
      },
      personaGroups: [],
      personaTags: normalizePersonaTagCatalog([{ name: '男高', color: '#a86762', updatedAt: 100 }]),
    },
    personas: [
      { id: 'p1.png', name: '林晚', title: '校园', description: '大二摄影系', isCurrent: true },
      { id: 'p2.png', name: '周砚', title: '现代', description: '高中篮球队', isCurrent: false },
      { id: 'p3.png', name: '无标签', title: '留白', description: '极简展示', isCurrent: false },
    ],
    current: { persona: { id: 'p1.png', name: '林晚', description: '大二摄影系' }, scope: 'global' },
    externalTags: {
      byPersonaId: {
        'p1.png': [{ name: '女大', color: '#8b6f8e', source: 'PersonaTags' }],
        'p3.png': [{ name: '旧标签', color: '#6e8577', source: 'PersonaTags' }],
      },
      catalog: [{ name: '女大', color: '#8b6f8e', source: 'PersonaTags' }],
    },
  });

  const mixedHtml = app.library();
  assert.ok(mixedHtml.includes('ytps-tag-filter-bar'), '存在标签时渲染顶部标签筛选条');
  assert.ok(mixedHtml.includes('女大'), '兼容显示外部插件旧标签');
  assert.ok(mixedHtml.includes('#8b6f8e'), '保留外部标签原色');
  assert.ok(mixedHtml.includes('男高'), '显示人设馆原生标签');
  assert.equal(mixedHtml.includes('旧标签'), false, '在人设馆显式清空标签后不再回显旧外部标签');
  assert.equal(app.personaRow(app.state.personas[2]).includes('ytps-row-tags'), false, '单张无标签卡仍不渲染标签行');
  assert.ok(app.current().includes('ytps-current-tags'), '当前生效人设有标签时在当前页展示');

  // 3. Tag filtering (AND logic) & search by tag name
  app.state.libraryTags = ['男高'];
  const filteredHtml = app.library();
  assert.ok(filteredHtml.includes('周砚'));
  assert.equal(filteredHtml.includes('林晚'), false);
  assert.ok(filteredHtml.includes('data-action="clear-tag-filter"'));

  app.state.libraryTags = [];
  app.state.query = '女大';
  const searchHtml = app.library();
  assert.ok(searchHtml.includes('林晚'), '搜索框可直接搜到标签名');
  assert.equal(searchHtml.includes('周砚'), false);

  // 4. Editor pre-populates external tags so users can seamlessly edit/recolor them
  app.state.query = '';
  app.state.activeTab = 'editor';
  app.state.editingPersonaId = 'p1.png';
  app.state.editorDraft = null;
  const editorHtml = app.editor();
  assert.ok(editorHtml.includes('ytps-tag-editor'), '编辑页呈现标签编辑器');
  assert.ok(editorHtml.includes('女大'), '编辑页自动预填外部旧标签');
  assert.ok(editorHtml.includes('男高'), '编辑页推荐栏显示其他已有常用标签');
});


test('v1.1.12 clicking persona card opens full untruncated read-only preview modal', () => {
  const prevDoc = globalThis.document;
  const createdNodes = [];
  const rootChildren = [];
  const mockRoot = {
    querySelector(sel) {
      if (sel === '.ytps-preview-overlay') {
        return rootChildren.find(c => c.className === 'ytps-preview-overlay') || null;
      }
      return null;
    },
    appendChild(node) {
      rootChildren.push(node);
      return node;
    },
  };
  globalThis.document = {
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        dataset: {},
        attrs: {},
        innerHTML: '',
        setAttribute(k, v) { this.attrs[k] = String(v); },
        remove() {
          const idx = rootChildren.indexOf(this);
          if (idx >= 0) rootChildren.splice(idx, 1);
        },
      };
      createdNodes.push(el);
      return el;
    },
  };

  try {
    const longDesc = '甲'.repeat(860) + '结尾暗藏彩蛋';
    const app = createApp();
    app.root = mockRoot;
    app.state.personas = [
      {
        id: 'p_long.png',
        name: '江淮',
        title: '南下修书的落魄举人',
        description: longDesc,
        lorebook: '江南风物志',
        avatarRef: '/User Avatars/p_long.png',
        isCurrent: false,
        isDefault: true,
      },
    ];
    app.state.personaMeta = { 'p_long.png': { tags: ['古风', '悬疑'] } };

    const rowHtml = app.personaRow(app.state.personas[0]);
    assert.ok(rowHtml.includes('data-action="preview-persona"'), '卡片应绑定点击预览动作');
    assert.equal(rowHtml.includes('结尾暗藏彩蛋'), false, '列表卡片仍保持摘要截断');

    app.previewPersona('p_long.png');
    const overlay = mockRoot.querySelector('.ytps-preview-overlay');
    assert.ok(overlay, '应弹出只读详情预览层');
    assert.ok(overlay.innerHTML.includes('结尾暗藏彩蛋'), '预览弹窗应完整显示不截断正文');
    assert.ok(overlay.innerHTML.includes('江南风物志'), '预览弹窗应显示绑定世界书');
    assert.ok(overlay.innerHTML.includes('古风') && overlay.innerHTML.includes('悬疑'), '预览弹窗应显示标签');
    assert.ok(overlay.innerHTML.includes('data-action="preview-use-persona"'), '非当前人设应提供「设为当前」按钮');
    assert.ok(overlay.innerHTML.includes('data-action="preview-edit-persona"'), '预览弹窗应提供「去编辑」按钮');

    app.closePersonaPreview();
    assert.equal(mockRoot.querySelector('.ytps-preview-overlay'), null, '关闭后应卸载预览层');
  } finally {
    globalThis.document = prevDoc;
  }
});


test('v1.1.13 external persona tools passthrough: 仅在检测到第三方人设插件按钮时显示入口，没装插件零多余按钮', async () => {
  const { createApp } = await import('../ui.js');
  const prevDoc = globalThis.document;

  const makeMockEl = (tag, { id = '', className = '', title = '', children = [] } = {}) => {
    const el = {
      tagName: tag.toUpperCase(),
      id,
      className,
      hidden: false,
      style: {},
      children,
      clicked: 0,
      classList: {
        contains: cls => className.split(/\s+/).includes(cls),
      },
      getAttribute: attr => (attr === 'title' ? title : attr === 'role' ? 'button' : null),
      querySelector: () => null,
      click() { this.clicked += 1; },
    };
    return el;
  };

  try {
    const nativeBtn = makeMockEl('div', { id: 'persona_rename_button', className: 'menu_button fa-solid fa-pencil', title: 'Rename Persona' });
    const pwBtn = makeMockEl('div', { id: 'pw_persona_tool_btn', className: 'menu_button fa-solid fa-wand-magic-sparkles interactable', title: '打开人设生成器 (Persona Weaver)' });

    let blockChildren = [nativeBtn];
    const controlsBox = {
      children: blockChildren,
      contains: () => false,
    };
    const hostBlock = {
      querySelectorAll: sel => (sel.includes('persona_controls_buttons_block') ? [controlsBox] : []),
    };

    globalThis.document = {
      querySelector: () => hostBlock,
      querySelectorAll: sel => (sel.includes('persona_controls_buttons_block') ? [controlsBox] : []),
      getElementById: id => (id === 'pw_persona_tool_btn' ? pwBtn : null),
    };

    const app = createApp({ actions: {} });
    app.host = hostBlock;
    app.root = {
      innerHTML: '',
      hidden: false,
      isConnected: false,
      style: { removeProperty() {}, setProperty() {} },
      contains: () => false,
      querySelector: () => null,
      closest: () => null,
    };
    app.visible = true;
    app.state = {
      activeTab: 'current',
      personas: [],
      current: { persona: { id: 'p1', name: '叶稚鱼', description: '测试' }, scope: 'global' },
    };

    // 1. 仅存在酒馆原生按钮时：零多余按钮
    app.render();
    assert.equal(app.root.innerHTML.includes('ytps-ext-tools'), false, '未安装第三方人设插件时不得多出任何按钮');

    // 2. 注入 st-persona-weaver 按钮后：自动识别并渲染透传入口，点击代理触发原按钮
    controlsBox.children = [pwBtn, nativeBtn];
    app.render();
    assert.equal(app.root.innerHTML.includes('ytps-ext-tools'), true, '检测到 st-persona-weaver 时应渲染透传入口');
    assert.equal(app.root.innerHTML.includes('data-ext-key="pw_persona_tool_btn"'), true);
    assert.equal(app.root.innerHTML.includes('fa-wand-magic-sparkles'), true);

    const fakeTriggerBtn = {
      dataset: { action: 'trigger-external-tool', extKey: 'pw_persona_tool_btn' },
      closest: () => fakeTriggerBtn,
    };
    app.root.contains = node => node === fakeTriggerBtn;
    await app.onClick({
      target: fakeTriggerBtn,
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(pwBtn.clicked, 1, '点击透传入口应直接代理触发原插件按钮');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('v1.1.13 Milo refineCurrentPersona prompt & UI card bind button: 保留当前人设微调模式完整传入母版设定并提供一键导入并绑给当前角色', async () => {
  const { dataPrompt } = await import('../ai.js');
  const { createApp } = await import('../ui.js');

  const longBaseDesc = '叶稚鱼母版核心性格设定。' + '细节段落。'.repeat(300) + '结尾关键底色不能截断！';
  const promptText = dataPrompt('propose', {
    request: '按当前修仙角色卡微调身份',
    refineCurrentPersona: true,
    character: { name: '祁冷', description: '冷面剑修' },
    currentPersona: { id: 'ye.png', name: '叶稚鱼', title: '本体', description: longBaseDesc },
  }, []);

  assert.ok(promptText.includes('【微调模式：保留当前母版人设】'), '开启微调模式应注入明确的母版保留指令');
  assert.ok(promptText.includes('叶稚鱼'), '应指明保留母版人设姓名');
  assert.ok(promptText.includes('结尾关键底色不能截断！'), '微调模式下应放宽母版人设正文上限至 3600 字不提前截断');

  const app = createApp({ actions: {} });
  app.state = {
    activeTab: 'assistant',
    refineCurrentPersona: true,
    target: { cardKey: 'char:qileng.png', chatId: 'chat1' },
    current: { persona: { id: 'ye.png', name: '叶稚鱼', description: longBaseDesc }, scope: 'global' },
    personas: [{ id: 'ye.png', name: '叶稚鱼', description: longBaseDesc }],
    assistantActiveThreadKey: 't1',
    assistantThreads: {
      t1: {
        id: 't1',
        target: { cardKey: 'char:qileng.png', chatId: 'chat1' },
        turns: [{
          turnId: 'turn1',
          user: '按当前角色微调',
          assistant: '保留叶稚鱼底色给你两版微调',
          refineSourceId: 'ye.png',
          proposals: [{ id: 'a1', name: '叶稚鱼', title: '适配·同门药修', persona: '叶稚鱼在青云宗药庐长大……' }],
        }],
      },
    },
  };
  const html = app.assistant();
  assert.ok(html.includes('保留当前人设微调'), 'Milo 面板应显示「保留当前人设微调」开关');
  assert.ok(html.includes('data-bind-card="1"'), '聊天态候选卡片应提供「导入并绑给当前角色」按钮');
  assert.ok(html.includes('data-inherit-from="ye.png"'), '微调候选导入按钮应透传母版人设 ID 以继承头像和标签');
});

test('v1.2.5 current persona card renders full untruncated description in fixed-height scrollable container', () => {
  const longDesc = `${'【第一段设定】'.repeat(45)}\n\n【末尾秘密】只有在滑动到底部时才能看到的完整结尾内容。`;
  const app = createApp({ actions: {} });
  app.state = {
    activeTab: 'current',
    personaTags: [],
    externalTags: { byPersonaId: {}, catalog: [] },
    personaMeta: {},
    current: {
      scope: 'card',
      persona: { id: 'bai.png', name: '白鸟', description: longDesc, avatarRef: '/User Avatars/bai.png' },
    },
    personas: [{ id: 'bai.png', name: '白鸟', description: longDesc }],
  };
  const html = app.current();
  assert.ok(html.includes('class="ytps-current-desc"'), '应渲染独立可滑动的正文容器 .ytps-current-desc');
  assert.ok(html.includes('只有在滑动到底部时才能看到的完整结尾内容。'), '长设定不得在 260 字处被截断');
  assert.ok(html.includes('ytps-current-expand-btn'), '卡片右上角应保留全屏展开预览图标按钮');
  assert.equal(
    /<div class="ytps-current"[^>]*data-action="preview-persona"/.test(html),
    false,
    '外层 .ytps-current 容器不应绑定点击弹窗，防止在正文内滑动或选字时误触',
  );
});

test('v1.2.6 persona library cards widen summary budget for desktop CSS multi-line clamping while keeping mobile compact', async () => {
  const fs = await import('node:fs');
  const desc420 = `${'少年出身秦岭采药世家，自幼随母识百草，性格沉静机敏。'.repeat(18)}末尾线索节点。`;
  assert.ok(desc420.length > 400 && desc420.length < 800);
  const app = createApp({ actions: {} });
  app.state = {
    activeTab: 'library',
    personaTags: [],
    externalTags: { byPersonaId: {}, catalog: [] },
    personaMeta: {},
    personaGroups: [],
    current: {},
    personas: [{ id: 'herb.png', name: '采药女', description: desc420, avatarRef: '/User Avatars/herb.png' }],
  };
  const rowHtml = app.personaRow(app.state.personas[0], {});
  assert.ok(
    rowHtml.includes('末尾线索节点。'),
    '人设档案列表页 400+ 字设定不应再在 155 字处被提前砍断，交由 CSS 按屏宽行数省略',
  );

  const hugeDesc = '长'.repeat(1000);
  const hugeRowHtml = app.personaRow({ id: 'huge.png', name: '长篇', description: hugeDesc }, {});
  assert.ok(!hugeRowHtml.includes('长'.repeat(850)), '超长万字设定仍应在 800 字封顶防止 DOM 膨胀');

  const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(css.includes('min(23%,196px)'), 'PC 端头像列宽应设置 196px 上限防止超宽屏拉成巨幅卡片');
  assert.ok(css.includes('max-height:248px'), 'PC 端单张人设卡片应设最大高度上限');
  assert.ok(css.includes('-webkit-line-clamp:7'), 'PC 端卡片摘要应启用 7 行（有标签 6 行）多行省略');
  assert.ok(css.includes('-webkit-line-clamp:6'), 'PC 端带标签人设卡片应启用 6 行省略');
  assert.ok(css.includes('font-size:11px; line-height:1.5'), '手机窄屏应保留原 11px 紧凑排版');
});

test('v1.2.15 one-click-snapshot persona version switching: 同步版本切换指纹、渲染版本徽标、回显收藏态与清草稿', async () => {
  const {
    readExternalPersonaVersion,
    readExternalPersonaTags,
    readLiveNativePersonaSignature,
  } = await import('../adapter.js');

  const ctx = {
    powerUserSettings: {
      personas: { 'liuli.png': '琉璃' },
      persona_descriptions: {
        'liuli.png': { description: '实际年龄：23岁\n副本年龄：17岁', title: '学院副本', position: 0, depth: 2, role: 0 },
      },
      default_persona: 'liuli.png',
    },
    user_avatar: 'liuli.png',
    tags: [
      { id: 't_school', name: '学院副本', color: '#8f6c47' },
      { id: 't_solo', name: '非共妻', color: '#7a5a7f' },
    ],
    extensionSettings: {
      one_click_snapshot: {
        activePersonaVersions: { 'liuli.png': 'ver_school' },
        personaVersions: {
          'liuli.png': [
            { id: 'ver_school', name: '学院副本', avatarPath: '' },
            { id: 'ver_ancient', name: '古风副本', avatarPath: '/User Avatars/liuli-ancient.png' },
          ],
        },
        personaManager: {
          meta: {
            'liuli.png': { favorite: true, tags: ['t_school', 't_solo'] },
          },
        },
      },
    },
  };

  // 1) 非侵入读取一键快照自带的 personaManager 标签与当前激活版本
  const extTags = readExternalPersonaTags(ctx, null);
  assert.deepEqual(
    extTags.byPersonaId['liuli.png'].map(t => t.name),
    ['学院副本', '非共妻'],
    '应无损读取 one_click_snapshot.personaManager.meta 的全局标签引用',
  );
  const v1 = readExternalPersonaVersion('liuli.png', ctx, null);
  assert.equal(v1?.versionId, 'ver_school');
  assert.equal(v1?.name, '学院副本');

  const sigBefore = readLiveNativePersonaSignature(ctx, null);

  // 2) 模拟一键快照切到同头像的另一个版本（setUserAvatar 因头像相同不发事件）
  ctx.powerUserSettings.persona_descriptions['liuli.png'].description = '古风身份：江南世家大小姐';
  ctx.powerUserSettings.persona_descriptions['liuli.png'].title = '古风副本';
  ctx.extensionSettings.one_click_snapshot.activePersonaVersions['liuli.png'] = 'ver_ancient';

  const v2 = readExternalPersonaVersion('liuli.png', ctx, null);
  assert.equal(v2?.versionId, 'ver_ancient');
  assert.equal(v2?.name, '古风副本');
  assert.equal(v2?.avatarPath, '/User Avatars/liuli-ancient.png');

  const sigAfter = readLiveNativePersonaSignature(ctx, null);
  assert.notEqual(sigAfter, sigBefore, '同头像切换版本时实时签名必须立即感知差异');

  // 3) UI 渲染：仅存在外部版本时展示版本徽标与版本头像，清空过期编辑草稿并回调外部触发钩子
  let triggerNotified = 0;
  const app = createApp({
    actions: {
      onExternalToolTriggered() { triggerNotified += 1; },
    },
  });
  app.state = {
    activeTab: 'current',
    personaTags: [],
    externalTags: extTags,
    externalVersion: v2,
    personaMeta: {},
    current: {
      scope: 'none',
      persona: {
        id: 'liuli.png',
        name: '琉璃',
        title: '古风副本',
        description: '古风身份：江南世家大小姐',
        avatarRef: '/User Avatars/liuli.png',
      },
    },
    personas: [{ id: 'liuli.png', name: '琉璃', title: '古风副本', description: '古风身份：江南世家大小姐' }],
    editorDraft: { id: 'liuli.png', name: '琉璃', description: '旧版本草稿' },
  };
  const currentHtml = app.current();
  assert.ok(currentHtml.includes('ytps-ext-version-badge'), '存在生效外部版本时卡片顶栏应展示版本徽标');
  assert.ok(currentHtml.includes('版本 · 古风副本'));
  assert.ok(currentHtml.includes('/User Avatars/liuli-ancient.png'), '版本自带头像路径时应同步显示');

  // 未安装一键快照时零徽标变化
  app.state.externalVersion = null;
  assert.equal(app.current().includes('ytps-ext-version-badge'), false, '无外部版本时零额外元素');

  // 清空指定人设过期编辑草稿
  app.clearEditorDraftForPersona('liuli.png');
  assert.equal(app.state.editorDraft, null, '切版本后应清除该人设的过期编辑草稿');

  // 点击外部工具按钮（含收藏态高亮）触发回调
  const prevDoc = globalThis.document;
  try {
    let favClicks = 0;
    const favBtn = {
      id: 'ocs_persona_favorite',
      tagName: 'DIV',
      className: 'menu_button fa-solid fa-star ocs-persona-fav-on',
      classList: { contains: c => ['menu_button', 'fa-solid', 'fa-star', 'ocs-persona-fav-on'].includes(c) },
      style: {},
      getAttribute: k => (k === 'title' ? '收藏此用户角色' : ''),
      click() { favClicks += 1; },
    };
    const controlsBox = { children: [favBtn] };
    globalThis.document = {
      querySelector: sel => (sel === '#persona-management-block' ? { querySelectorAll: () => [controlsBox] } : null),
      querySelectorAll: sel => (sel.includes('persona_controls_buttons_block') ? [controlsBox] : []),
      getElementById: id => (id === 'ocs_persona_favorite' ? favBtn : null),
    };
    const fakeBtn = {
      dataset: { action: 'trigger-external-tool', extKey: 'ocs_persona_favorite' },
      closest: () => fakeBtn,
    };
    app.host = { querySelectorAll: () => [controlsBox] };
    app.root = { contains: node => node === fakeBtn };
    const tools = app.discoverExternalPersonaTools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0].isActive, true, 'ocs-persona-fav-on 收藏激活态应映射到人设馆按钮');
    await app.onClick({ target: fakeBtn, preventDefault() {}, stopPropagation() {} });
    assert.equal(favClicks, 1);
    assert.equal(triggerNotified, 1, '触发外部人设按钮后应通知主控制器监听弹窗关闭与版本同步');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('v1.2.27 PersonaTweaker passthrough: 仅检测到 .persona-tweaker-widget 时在顶栏显示「设定微调」与实时补丁数并代理点击', async () => {
  const prevDoc = globalThis.document;
  const reports = [];
  let triggerNotified = 0;
  const app = createApp({
    actions: { onExternalToolTriggered: () => { triggerNotified += 1; } },
    report: (msg, type) => reports.push({ msg, type }),
  });

  try {
    let manageClicks = 0;
    const manageInput = {
      id: '',
      tagName: 'INPUT',
      disabled: false,
      getAttribute: () => null,
      click() { manageClicks += 1; },
    };
    const summarySmall = { textContent: '角色补丁: 2条 | 聊天补丁: 1条' };
    const tweakerWidget = {
      querySelector: sel => {
        if (sel.includes('menu_button')) return manageInput;
        if (sel === 'small') return summarySmall;
        return null;
      },
    };
    const hostBlock = {
      querySelectorAll: sel => (sel.includes('persona-tweaker-widget') ? [tweakerWidget] : []),
    };
    globalThis.document = {
      querySelector: sel => (sel === '#persona-management-block' ? hostBlock : null),
      querySelectorAll: sel => (sel.includes('persona-tweaker-widget') ? [tweakerWidget] : []),
      getElementById: () => null,
    };
    const fakeBtn = {
      dataset: { action: 'trigger-external-tool', extKey: 'persona_tweaker_widget' },
      closest: () => fakeBtn,
    };
    app.host = hostBlock;
    app.root = { contains: node => node === fakeBtn };

    // 1) 存在生效补丁时：显示总补丁数、激活高亮，并正常代理点击打开管理弹窗
    const tools = app.discoverExternalPersonaTools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0].key, 'persona_tweaker_widget');
    assert.equal(tools[0].label, '设定微调 · 3');
    assert.equal(tools[0].isActive, true);
    assert.equal(tools[0].disabled, false);
    assert.ok(tools[0].title.includes('角色补丁: 2条'));

    await app.onClick({ target: fakeBtn, preventDefault() {}, stopPropagation() {} });
    assert.equal(manageClicks, 1);
    assert.equal(triggerNotified, 1);

    // 2) 未进入角色卡/群聊（原生按钮 disabled）时：点击弹出友好提示，不静默无反应
    manageInput.disabled = true;
    summarySmall.textContent = '未选择角色或群聊';
    const disabledTools = app.discoverExternalPersonaTools();
    assert.equal(disabledTools[0].label, '设定微调');
    assert.equal(disabledTools[0].isActive, false);
    assert.equal(disabledTools[0].disabled, true);

    await app.onClick({ target: fakeBtn, preventDefault() {}, stopPropagation() {} });
    assert.equal(manageClicks, 1, '按钮 disabled 时不应误点原生控件');
    assert.ok(reports.some(r => r.msg.includes('请先进入任意角色卡或群聊')));
  } finally {
    globalThis.document = prevDoc;
  }
});
