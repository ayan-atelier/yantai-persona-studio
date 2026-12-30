import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASSISTANT_VIBE_CHIPS,
  BUILTIN_PERSONA_TEMPLATES,
  SYSTEM_PROMPT,
  buildAssistantMessages,
  collectActivePresetMessages,
  dataPrompt,
  extractHttpErrorMessage,
  extractJsonPreview,
  extractTagPreview,
  generate,
  generationError,
  inferCandidateName,
  interruptionSuffix,
  normalize,
  normalizeCustomTemplates,
  normalizeVibeChips,
  resolvePersonaTemplate,
  salvageTruncatedJson,
  tryStMateAuxCompletion,
} from '../ai.js';
import { snapshot } from '../adapter.js';

test('assistant normalization keeps common reply field aliases visible', () => {
  const result = normalize({ mode: 'chat', answer: '卡片上下文里仍然可以继续对话。' }, 'chat');
  assert.equal(result.reply, '卡片上下文里仍然可以继续对话。');
  assert.equal(result.summary, '卡片上下文里仍然可以继续对话。');
});

test('assistant normalization preserves structured proposal replies', () => {
  const result = normalize({ reply: '先从一个小入口开始。', candidates: [{ name: '林知微', title: '方向一', persona: '完整人设正文' }] }, 'propose');
  assert.equal(result.reply, '先从一个小入口开始。');
  assert.equal(result.summary, '');
  assert.equal(result.candidates[0].name, '林知微');
  assert.equal(result.candidates[0].persona, '完整人设正文');
});

test('auto mode keeps candidates as revision when follow-up turn produces updated personas', () => {
  const withCandidates = normalize({ reply: '按你说的跳板穷学生重写了两版。', candidates: [{ name: '沈禾', title: '港大跳板兼职生', persona: '【基本信息】沈禾，20岁。' }] }, 'auto');
  assert.equal(withCandidates.mode, 'revision');
  assert.equal(withCandidates.candidates.length, 1);

  const pureChat = normalize({ reply: '麦见海在世界书里确实有这个设定。', candidates: [] }, 'auto');
  assert.equal(pureChat.mode, 'chat');
  assert.equal(pureChat.candidates.length, 0);
});

test('extractJsonPreview decodes half-streamed JSON without leaking raw braces', () => {
  const truncatedReply = '{\n  "mode": "chat",\n  "reply": "这个点子太正了！\\n\\n为了保住全额奖学金熬夜刷题，指';
  const preview1 = extractJsonPreview(truncatedReply, 'auto');
  assert.equal(preview1.isJson, true);
  assert.equal(preview1.complete, false);
  assert.equal(preview1.reply, '这个点子太正了！\n\n为了保住全额奖学金熬夜刷题，指');

  const streamingCandidates = '{\n  "mode": "revision",\n  "reply": "给你两版更写实的跳板生。",\n  "candidates": [\n    {"id":"a1","name":"周予安","title":"西环唐楼兼职王","persona":"【姓名】周予安\\n【生计】一日三份工"},\n    {"id":"a2","name":"陈念","title":"实验室夜班助研","persona":"【姓名】陈念\\n【目标】攒够签证费';
  const preview2 = extractJsonPreview(streamingCandidates, 'auto');
  assert.equal(preview2.complete, false);
  assert.equal(preview2.candidates.length, 2);
  assert.equal(preview2.candidates[0].name, '周予安');
  assert.equal(preview2.candidates[1].persona, '【姓名】陈念\n【目标】攒够签证费');
});

test('salvageTruncatedJson recovers partial reply and marks interruption cleanly', () => {
  const truncated = '{\n  "mode": "chat",\n  "reply": "这个点子太正了！Milo 把第二份草稿抽出来摆到桌心，指';
  const salvaged = salvageTruncatedJson(truncated, 'auto');
  assert.equal(salvaged.truncated, true);
  assert.ok(!salvaged.reply.startsWith('{'));
  assert.ok(salvaged.reply.includes('这个点子太正了！'));
  assert.ok(salvaged.reply.includes('接口返回在此处中断'));
});

test('inferCandidateName extracts clean persona name from explicit field or body headings', () => {
  assert.equal(inferCandidateName({ name: '许听澜', title: '跳板过客', persona: '正文' }, 0), '许听澜');
  assert.equal(inferCandidateName({ title: '跳板过客', persona: '【姓名】陆明昭（21岁）\n【身份】港大交换生' }, 0), '陆明昭');
  assert.equal(inferCandidateName({ title: '半山家教兼职生', persona: '一段没有姓名标签的描述' }, 1), '半山家教兼职生');
});

test('Milo routes through SillyTavern 伴侣 dedicated aux API channel with streaming preview and skips follow_main', async () => {
  const controlKey = Symbol.for('yantai.control.registry.v1');
  let auxCalls = 0;
  let capturedMessages = null;
  let streamedReplies = [];
  let fallbackCalls = 0;

  const fakeRootAux = {
    [controlKey]: {
      modules: new Map([
        ['st-mate', {
          inspectAuxChannel: () => ({
            available: true,
            channelType: 'aux',
            mode: 'station',
            model: 'gemini-4-hydrogen',
            badgeLabel: '副通道 · gemini-4-hydrogen',
          }),
          requestAuxCompletion: async ({ messages, onProgress }) => {
            auxCalls += 1;
            capturedMessages = messages;
            onProgress?.({ text: '{"mode":"propose","reply":"先给你一版试水' });
            return {
              ok: true,
              cleanText: JSON.stringify({
                mode: 'propose',
                reply: '走副通道生成好了。',
                candidates: [{ id: 'a1', name: '林清晏', title: '副通道人设', persona: '【姓名】林清晏' }],
              }),
            };
          },
        }],
      ]),
    },
  };

  const result = await generate('propose', { request: '根据开场白和世界书生成' }, {
    root: fakeRootAux,
    context: {
      generateRaw: async () => {
        fallbackCalls += 1;
        return '{"mode":"chat","reply":"main"}';
      },
    },
    onStream: preview => {
      if (preview?.reply) streamedReplies.push(preview.reply);
    },
  });

  assert.equal(auxCalls, 1, '配置了独立副通道时应优先调用伴侣 requestAuxCompletion');
  assert.equal(fallbackCalls, 0, '副通道成功时绝不回退主通道');
  assert.equal(result.generator, 'st-mate-aux');
  assert.equal(result.candidates[0].name, '林清晏');
  assert.equal(capturedMessages?.[0]?.role, 'system');
  assert.equal(capturedMessages?.[1]?.role, 'user');
  assert.ok(streamedReplies.some(r => r.includes('先给你一版试水')), '应实时透传流式预览文本');

  // 独立副通道失败时应明确抛错，不得静默退回主 API 造成扣错模型
  const fakeRootAuxFail = {
    [controlKey]: {
      modules: new Map([
        ['st-mate', {
          inspectAuxChannel: () => ({ available: true, channelType: 'aux', mode: 'station', model: 'gemini-4-hydrogen' }),
          requestAuxCompletion: async () => ({ ok: false, message: '副通道测试失败 (HTTP 429)' }),
        }],
      ]),
    },
  };
  await assert.rejects(
    () => tryStMateAuxCompletion({ systemPrompt: 's', userPrompt: 'u', root: fakeRootAuxFail }),
    /副通道测试失败/,
  );

  // 未指定独立副站子（follow_main）时应返回 null，放行原有主通道路径
  const fakeRootMain = {
    [controlKey]: {
      modules: new Map([
        ['st-mate', {
          inspectAuxChannel: () => ({ available: true, channelType: 'main', mode: 'follow_main', model: 'main-model' }),
          requestAuxCompletion: async () => { throw new Error('should not be called'); },
        }],
      ]),
    },
  };
  const skipped = await tryStMateAuxCompletion({ systemPrompt: 's', userPrompt: 'u', root: fakeRootMain });
  assert.equal(skipped, null);
});

test('v1.2.0 anti-cliche Milo prompt, built-in & custom persona templates, and vibe tags', () => {
  // 1) 去八股检验：不再硬编码旧五段公文栏位和奖学金/兼职生计模子
  assert.equal(SYSTEM_PROMPT.includes('【生计与日常】'), false, 'SYSTEM_PROMPT 不得再强绑旧五段式标题');
  assert.equal(SYSTEM_PROMPT.includes('保住奖学金'), false, 'SYSTEM_PROMPT 不得再强绑现实苦情生计举例');
  assert.ok(SYSTEM_PROMPT.includes('反八股准则'));

  // 2) 内置模板精简为 4 套清晰定位（含老 ID 兼容回落）且自定义模板归一化安全
  assert.equal(BUILTIN_PERSONA_TEMPLATES.length, 4);
  assert.equal(ASSISTANT_VIBE_CHIPS.length, 4);
  const customList = normalizeCustomTemplates([
    { id: 'tpl_gufeng', name: '我的古风卡', guide: '克制雅致，不写苦情穷书生', skeleton: '【字号】\n【眉眼身姿】\n【性情】' },
    { id: '', name: '无效缺ID', skeleton: 'x' },
    { id: 'tpl_empty', name: '无效空内容', skeleton: '', guide: '' },
  ]);
  assert.equal(customList.length, 1);
  assert.equal(resolvePersonaTemplate('tpl_gufeng', customList).isCustom, true);
  assert.equal(resolvePersonaTemplate('prose-bio', customList).id, 'prose-bio');
  assert.equal(resolvePersonaTemplate('yaml-structured', customList).id, 'compact-ai');
  assert.equal(resolvePersonaTemplate('non-existent', customList).id, 'auto');

  // 3) dataPrompt 精准注入自定义模板骨架、写法偏好与多选灵感标签
  const promptCustom = dataPrompt('propose', {
    request: '来个松弛一点的对手戏人设',
    templateId: 'tpl_gufeng',
    customTemplates: customList,
    vibeTags: ['relaxed', 'equal-power'],
  });
  assert.ok(promptCustom.includes('我的古风卡（玩家自定义）'));
  assert.ok(promptCustom.includes('克制雅致，不写苦情穷书生'));
  assert.ok(promptCustom.includes('【眉眼身姿】'));
  assert.ok(promptCustom.includes('松弛不苦情'));
  assert.ok(promptCustom.includes('强强对峙'));

  // 4) 内置「叙事小传」模板 + 默认「嬷U」与玩家自定义增删灵感标签注入验证
  assert.ok(ASSISTANT_VIBE_CHIPS.some(v => v.id === 'mo-user' && v.label === '嬷U'));
  const customVibes = normalizeVibeChips([
    { id: 'mo-user', label: '嬷U', hint: '突出令人心动怜爱与被偏爱张力' },
    { id: 'vibe_gong', label: '恶役千金', hint: '' },
  ]);
  assert.equal(customVibes.length, 2);
  const promptProse = dataPrompt('propose', {
    request: '给我两版',
    templateId: 'prose-bio',
    vibeCatalog: customVibes,
    vibeTags: ['mo-user', 'vibe_gong'],
  });
  assert.ok(promptProse.includes('叙事小传'));
  assert.ok(promptProse.includes('自然段落'));
  assert.ok(promptProse.includes('嬷U'));
  assert.ok(promptProse.includes('恶役千金'));
});

test('v1.2.7 mergeSharedState keeps newly selected Milo assistantTemplateId instead of snapping back to server auto', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.ok(
    src.includes('assistantTemplateUpdatedAt'),
    'index.js 必须持久化记录 assistantTemplateUpdatedAt 时间戳',
  );
  assert.ok(
    !src.includes("result.assistantTemplateId = String(local.assistantTemplateId || remote.assistantTemplateId || 'auto')"),
    'mergeSharedState 严禁将旧基准 local.assistantTemplateId 置于新提交 remote.assistantTemplateId 之前导致保存后回弹至自由适配',
  );

  // 直接验证 adapter.normalizeState 保留 assistantTemplateUpdatedAt
  const { createAdapter } = await import('../adapter.js');
  const adapter = createAdapter({
    getContext: () => ({ extensionSettings: {}, characters: [] }),
  });
  const norm = adapter.normalizeState({
    assistantTemplateId: 'full-dossier',
    assistantTemplateUpdatedAt: 1796640800000,
  });
  assert.equal(norm.assistantTemplateId, 'full-dossier');
  assert.equal(norm.assistantTemplateUpdatedAt, 1796640800000);
});

test('v1.2.8 Milo raises base persona, candidate, memory and request budgets to avoid long YAML/dossier truncation', async () => {
  const { dataPrompt } = await import('../ai.js');

  const yamlBase5000 = `name: 沈栖\nappearance: 黑发偏冷白皮\n${'wardrobe_detail: 居家针织衫与素色棉麻长裙。\n'.repeat(185)}home_wear: 晚间常穿旧白衬衫与薄针织开衫\nTAIL_MARKER_5000_INTACT`;
  assert.ok(yamlBase5000.length > 4200 && yamlBase5000.length < 5900);

  // 普通模式（未开“保留当前人设微调”）也要完整读到 5000+ 字母版
  const normalPrompt = dataPrompt('propose', {
    request: '帮我按当前模板润色这个人设',
    refineCurrentPersona: false,
    currentPersona: { id: 'shen.png', name: '沈栖', description: yamlBase5000 },
  }, []);
  assert.ok(normalPrompt.includes('TAIL_MARKER_5000_INTACT'), '普通模式当前人设上限应放宽至 6000 字，不再在 1200 字处截断');

  // 开启“保留当前人设微调”时可完整读到 10000+ 字长母版
  const longBase10000 = `【超长母版开头】\n${'人物成长经历与细节伏笔段落。'.repeat(700)}\nTAIL_MARKER_10000_INTACT`;
  assert.ok(longBase10000.length > 9000 && longBase10000.length < 11800);
  const refinePrompt = dataPrompt('propose', {
    request: '保留底色微调适配当前古风卡',
    refineCurrentPersona: true,
    currentPersona: { id: 'shen.png', name: '沈栖', description: longBase10000 },
    candidates: [{ id: 'a1', name: '沈栖', title: '微调一版', persona: '候选细则。'.repeat(900) + 'CAND_TAIL_4500_OK' }],
  }, [{
    user: '上一轮用户要求。'.repeat(250) + 'USER_MEM_TAIL_OK',
    assistant: '上一轮回复思路。'.repeat(160) + 'ASST_MEM_TAIL_OK',
    proposals: [{ name: '沈栖', title: '一版', persona: '旧候选正文。'.repeat(350) + 'HIST_PROP_TAIL_OK' }],
  }]);
  assert.ok(refinePrompt.includes('TAIL_MARKER_10000_INTACT'), '微调模式当前人设上限应放宽至 12000 字');
  assert.ok(refinePrompt.includes('CAND_TAIL_4500_OK'), '多轮追改的候选人设正文上限应放宽至 6000 字');
  assert.ok(refinePrompt.includes('USER_MEM_TAIL_OK'), '历史用户消息记忆上限应放宽至 2400 字');
  assert.ok(refinePrompt.includes('ASST_MEM_TAIL_OK'), '历史助手回复记忆上限应放宽至 1800 字');
  assert.ok(refinePrompt.includes('HIST_PROP_TAIL_OK'), '历史已交付候选摘录上限应放宽至 2400 字');
});

test('v1.2.8 Milo per-turn delete UI button, continuation placeholder, and tombstone persistence wiring', async () => {
  const { readFileSync } = await import('node:fs');
  const { createApp } = await import('../ui.js');

  const indexSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.ok(indexSrc.includes('async deleteAssistantTurn('), 'index.js 必须暴露 deleteAssistantTurn 操作');
  assert.ok(indexSrc.includes('turnsRemoved'), 'index.js 必须在 mergeSharedState 与全局线程合并中处理 turnsRemoved 墓碑防止单删复活');

  const deletedCalls = [];
  const reports = [];
  const turn1 = { turnId: 't_keep', at: 1000, user: '第一轮需求', assistant: '第一轮回复', proposals: [{ id: 'p1', name: '林眠', title: '清冷线', persona: '林眠设定正文' }] };
  const turn2 = { turnId: 't_drop', at: 2000, user: '第二轮微调', assistant: '第二轮不满意的回复', proposals: [{ id: 'p2', name: '林眠', title: '偏题线', persona: '偏题正文' }] };

  const app = createApp({
    actions: {
      deleteAssistantTurn: async payload => {
        deletedCalls.push(payload);
        return {
          ok: true,
          removedId: 't_drop',
          thread: { id: 'global', target: { scope: 'global', cardKey: '*', chatId: '*' }, turns: [turn1], turnsRemoved: { t_drop: 3000 } },
          suggestions: turn1.proposals,
        };
      },
    },
    report: (msg, level) => reports.push({ msg, level }),
  });

  app.state = {
    activeTab: 'assistant',
    target: { cardKey: 'char:demo.png', chatId: 'c1' },
    current: { persona: { id: 'lin.png', name: '林眠', description: '原设定' }, scope: 'global' },
    personas: [{ id: 'lin.png', name: '林眠', description: '原设定' }],
    assistantActiveThreadKey: 'global',
    assistantThreads: {
      global: { id: 'global', target: { scope: 'global', cardKey: '*', chatId: '*' }, turns: [turn1, turn2] },
    },
  };

  const html = app.assistant();
  assert.ok(html.includes('data-action="delete-assistant-turn"'), '每轮对话应渲染「删除本轮」操作按钮');
  assert.ok(html.includes('data-turn-key="t_drop"'), '删除按钮应透传对应轮次的 turnKey');
  assert.ok(html.includes('第 2 轮'), '每轮对话顶部应显示轮次标号');
  assert.ok(html.includes('继续和 Milo 聊'), '已有对话时输入框应明确提示可直接打字继续对话');

  const fakeBtn = {
    dataset: { action: 'delete-assistant-turn', turn: '1', turnKey: 't_drop' },
    closest: () => fakeBtn,
  };
  let rendered = 0;
  app.render = () => { rendered += 1; };
  app.root = { contains: node => node === fakeBtn, querySelector: () => null, querySelectorAll: () => [] };
  await app.onClick({ target: fakeBtn, preventDefault() {}, stopPropagation() {} });
  assert.equal(rendered, 1);
  assert.equal(deletedCalls.length, 1);
  assert.deepEqual(deletedCalls[0], { turnIndex: 1, turnKey: 't_drop' });
  assert.equal(app.state.assistantThreads.global.turns.length, 1);
  assert.equal(app.state.assistantThreads.global.turns[0].turnId, 't_keep');
  assert.equal(app.state.suggestions[0].title, '清冷线');
  assert.ok(reports.some(r => r.msg.includes('已删除该轮对话')));
});

test('v1.2.10 Milo salvages aux rawText/streamed turns on tail failure and surfaces inline error banner', async () => {
  const { createApp } = await import('../ui.js');
  const ST_MATE_KEY = Symbol.for('yantai.control.registry.v1');

  // 1) tryStMateAuxCompletion 在副通道返回 ok:false 但 rawText 已含完整人设 JSON 时应抢救保留
  const fakeRootSalvage = {
    [ST_MATE_KEY]: {
      modules: new Map([
        ['st-mate', {
          inspectAuxChannel: () => ({ available: true, channelType: 'aux', mode: 'station', model: 'claude-4a' }),
          requestAuxCompletion: async () => ({
            ok: false,
            aborted: false,
            rawText: '<think>推演...\n{"mode":"propose","reply":"整理好了","candidates":[{"name":"周叙","persona":"完整档案内容超过二十字"}]}',
            cleanText: '',
            message: '副通道返回了空内容',
          }),
        }],
      ]),
    },
  };
  const rescued = await tryStMateAuxCompletion({ systemPrompt: 's', userPrompt: 'u', root: fakeRootSalvage });
  assert.ok(rescued && rescued.kind === 'st-mate-aux');
  assert.equal(rescued.streamInterrupted, true);
  assert.ok(rescued.text.includes('"周叙"'));

  // 2) ui.js：若流式吐字后尾段仍抛错，优先调用 rescueStreamedTurn 保住已生成内容而不退回空白页
  const rescuedPayloads = [];
  const reports = [];
  const app = createApp({
    actions: {
      createDraft: async ({ onStream }) => {
        onStream?.({
          mode: 'propose',
          reply: '已经流式吐出完整说明与候选人设了',
          candidates: [{ id: 'a1', name: '沈言', title: '冷静版', persona: '沈言完整人设正文内容' }],
        });
        throw new Error('副通道尾部连接异常');
      },
      rescueStreamedTurn: async payload => {
        rescuedPayloads.push(payload);
        return { ok: true, candidates: payload.candidates };
      },
    },
    report: (msg, level) => reports.push({ msg, level }),
  });
  app.state = {
    activeTab: 'assistant',
    aiPrompt: '帮我写一个清冷一点的人设',
    target: { cardKey: 'char:test.png', chatId: 'c1' },
    current: {},
    assistantActiveThreadKey: 'milo-global',
    assistantThreads: { milo_global: { id: 'milo-global', turns: [] } },
  };
  app.render = () => {};
  app.updateStreamingDom = () => {};
  const sendBtn = { dataset: { action: 'assistant-send' }, closest: () => sendBtn };
  app.root = { contains: n => n === sendBtn, querySelector: () => null, querySelectorAll: () => [] };

  await app.onClick({ target: sendBtn, preventDefault() {}, stopPropagation() {} });
  assert.equal(rescuedPayloads.length, 1, '流式已吐出有效内容后若尾段报错，应调用 rescueStreamedTurn 自动抢救');
  assert.equal(rescuedPayloads[0].candidates[0].name, '沈言');
  assert.equal(app.state.aiPrompt, '', '成功抢救后不应把旧需求重新塞回输入框');
  assert.equal(app.state.aiError, '', '成功抢救后不显示红框失败条');

  // 3) 若尚未吐出任何有效内容即失败，应在面板内展示可见错误条并恢复输入
  const failApp = createApp({
    actions: {
      createDraft: async () => { throw new Error('副通道鉴权未通过 (HTTP 401)'); },
    },
    report: () => {},
  });
  failApp.state = {
    activeTab: 'assistant',
    aiPrompt: '测试失败提示',
    target: { cardKey: 'char:test.png', chatId: 'c1' },
    current: {},
    assistantActiveThreadKey: 'milo-global',
    assistantThreads: {},
  };
  failApp.render = () => {};
  const failBtn = { dataset: { action: 'assistant-send' }, closest: () => failBtn };
  failApp.root = { contains: n => n === failBtn, querySelector: () => null, querySelectorAll: () => [] };
  await failApp.onClick({ target: failBtn, preventDefault() {}, stopPropagation() {} });
  assert.equal(failApp.state.aiPrompt, '测试失败提示');
  assert.ok(failApp.state.aiError.includes('401'));
  assert.ok(failApp.assistant().includes('ytps-ai-error-banner'), '失败时必须在 Milo 面板内直接渲染可见错误提示条');
});

test('v1.2.16 resilient tag protocol handles unescaped quotes, live streaming, and exact interruption reasons without false truncation', async () => {
  const fullTagged = `<think>先想两版差异</think>
<milo_reply mode="propose">
给你拉开反差：第一版示弱操盘手，第二版松弛直球派。
</milo_reply>
<milo_persona name="林知微" title="示弱型操盘手">
【姓名】林知微
她总喜欢在他皱眉说 "别多管闲事" 的时候，笑着把热茶推过去。
第二段自然换行也完全不炸。
</milo_persona>
<milo_persona title="松弛直球派" name="沈清宴">
【姓名】沈清宴
直白、懒散，带着一点"随便你怎么看"的松弛底气。
</milo_persona>`;

  const preview = extractTagPreview(fullTagged, 'propose');
  assert.ok(preview && preview.isTag === true);
  assert.equal(preview.complete, true);
  assert.equal(preview.candidates.length, 2);
  assert.equal(preview.candidates[0].name, '林知微');
  assert.equal(preview.candidates[0].title, '示弱型操盘手');
  assert.ok(preview.candidates[0].persona.includes('"别多管闲事"'), '英文双引号绝不再引发 JSON 截断假报错');
  assert.equal(preview.candidates[1].name, '沈清宴');

  // Mid-stream partial tag never leaks half closing tag `</milo_`
  const streaming = `<milo_reply mode="propose">这两版各有看点</milo_reply>\n<milo_persona name="林知微" title="操盘手">她笑着递茶</milo_per`;
  const mid = extractJsonPreview(streaming, 'propose');
  assert.equal(mid.complete, false);
  assert.equal(mid.candidates.length, 1);
  assert.equal(mid.candidates[0].persona, '她笑着递茶');

  // Unclosed tag salvaged with exact safety vs network reason
  const safetyRes = await generate('propose', { request: '生成两版' }, {
    generateRaw: async () => `<milo_reply mode="propose">先给一版</milo_reply>\n<milo_persona name="林知微" title="操盘手">写到一半停了`,
  });
  assert.equal(safetyRes.truncated, true);
  assert.ok(safetyRes.candidates[0].persona.includes('⚠️'));
  assert.ok(interruptionSuffix('safety').includes('上游安全策略拦截'));
  assert.ok(interruptionSuffix('network').includes('网络或中转节点中途断流'));
  assert.ok(interruptionSuffix('length').includes('输出长度上限'));
});

test('v1.2.16 collectActivePresetMessages & buildAssistantMessages honor default-OFF and cleanly wrap active preset when enabled', () => {
  const fakeOai = {
    prompts: [
      { identifier: 'main', role: 'system', content: '【砚台预设主提示】保持文学质感与创作语境。', enabled: true },
      { identifier: 'charDescription', marker: true, role: 'system', content: '不应被重复拼入', enabled: true },
      { identifier: 'chatHistory', marker: true, role: 'system', content: '', enabled: true },
      { identifier: 'disabled_item', role: 'system', content: '已关闭条目', enabled: false },
      { identifier: 'prefill_ack', role: 'assistant', content: '好的，我已理解本次虚构创作语境。', enabled: true },
    ],
    prompt_order: [
      {
        character_id: 100001,
        order: [
          { identifier: 'main', enabled: true },
          { identifier: 'charDescription', enabled: true },
          { identifier: 'disabled_item', enabled: false },
          { identifier: 'prefill_ack', enabled: true },
        ],
      },
    ],
  };

  // Default OFF -> clean 2-message [system, user]
  const cleanMsgs = buildAssistantMessages({
    systemPrompt: 'MILO_SYS',
    userPrompt: 'MILO_USER',
    useActivePreset: false,
    oaiSettings: fakeOai,
  });
  assert.equal(cleanMsgs.length, 2);
  assert.equal(cleanMsgs[0].content, 'MILO_SYS');

  // Opt-in ON -> skips markers & disabled items, preserves preset system & ack, ends cleanly on user with OOC switch
  const collected = collectActivePresetMessages(fakeOai);
  assert.equal(collected.length, 2);
  assert.ok(collected[0].content.includes('砚台预设主提示'));
  assert.equal(collected[1].role, 'assistant');

  const presetMsgs = buildAssistantMessages({
    systemPrompt: 'MILO_SYS',
    userPrompt: 'MILO_USER',
    useActivePreset: true,
    oaiSettings: fakeOai,
  });
  assert.equal(presetMsgs[0].role, 'system');
  assert.ok(presetMsgs[0].content.includes('砚台预设主提示'));
  assert.equal(presetMsgs.at(-1).role, 'user', '末条必须为 user 以兼容 Claude/Gemini 思考模型');
  assert.ok(presetMsgs.at(-1).content.includes('场外切换'));
  assert.ok(presetMsgs.at(-1).content.includes('MILO_USER'));
});

test('v1.2.16 UI renders default-OFF 沿用当前预设 toggle and per-turn 重新生成 button wiring', async () => {
  const { createApp } = await import('../ui.js');
  const regenCalls = [];
  const presetToggles = [];
  const turn1 = { turnId: 't_1', at: 1000, user: '想要病弱示弱型操盘手', assistant: '给你一版', proposals: [{ id: 'a1', name: '林知微', title: '示弱操盘手', persona: '正文' }] };

  const app = createApp({
    actions: {
      setAssistantUseActivePreset: async val => { presetToggles.push(val); return val; },
      regenerateAssistantTurn: async payload => {
        regenCalls.push(payload);
        return {
          mode: 'propose',
          reply: '重新生成完成',
          candidates: [{ id: 'a1', name: '林知微', title: '新版操盘手', persona: '完整新版正文' }],
          replacedInPlace: true,
          thread: {
            id: 'global',
            target: { scope: 'global', cardKey: '*', chatId: '*' },
            turns: [{ turnId: 't_2', at: 2000, user: turn1.user, assistant: '重新生成完成', proposals: [{ id: 'a1', name: '林知微', title: '新版操盘手', persona: '完整新版正文' }] }],
          },
        };
      },
    },
    report: () => {},
  });

  app.state = {
    ...app.state,
    activeTab: 'assistant',
    target: { cardKey: 'char:demo.png', chatId: 'c1' },
    current: {},
    assistantActiveThreadKey: 'global',
    assistantThreads: { global: { id: 'global', target: { scope: 'global', cardKey: '*', chatId: '*' }, turns: [turn1] } },
  };
  app.render = () => {};
  app.updateStreamingDom = () => {};

  const html = app.assistant();
  assert.ok(html.includes('data-field="assistantUseActivePreset"'), '应渲染「沿用当前预设」开关');
  assert.equal(app.state.assistantUseActivePreset, false, '「沿用当前预设」默认必须关闭');
  assert.ok(html.includes('data-action="regenerate-assistant-turn"'), '每轮对话顶部应渲染「重新生成」按钮');

  // Toggle on -> persists preference
  app.onChange({ target: { type: 'checkbox', checked: true, dataset: { field: 'assistantUseActivePreset' } } });
  assert.equal(app.state.assistantUseActivePreset, true);
  assert.deepEqual(presetToggles, [true]);

  // Click regenerate -> invokes regenerateAssistantTurn with useActivePreset: true and replaces latest turn
  const regenBtn = { dataset: { action: 'regenerate-assistant-turn', turn: '0', turnKey: 't_1' }, closest: () => regenBtn };
  app.root = { contains: n => n === regenBtn, querySelector: () => null, querySelectorAll: () => [] };
  await app.onClick({ target: regenBtn, preventDefault() {}, stopPropagation() {} });
  assert.equal(regenCalls.length, 1);
  assert.equal(regenCalls[0].turnKey, 't_1');
  assert.equal(regenCalls[0].useActivePreset, true);
  assert.equal(app.state.assistantThreads.global.turns[0].turnId, 't_2');
  assert.equal(app.state.suggestions[0].title, '新版操盘手');
});

test('v1.2.17 Milo mobile scroll chaining, compact active layout, live DOM prompt fallback, and stop-time rescue', async () => {
  const fs = await import('node:fs');
  const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  const historyRule = css.match(/\.ytps-ai-history\s*\{[^}]*\}/g)?.join('\n') || '';
  assert.equal(/overscroll-behavior\s*:\s*contain/i.test(historyRule), false, '历史区禁止设置 overscroll-behavior: contain，防止手机端在卡片区滑不到底部输入框');
  assert.match(css, /\.ytps-ai-composer\s*\{[^}]*padding-bottom:/);
  assert.match(css, /@media\s*\(max-width:700px\)[\s\S]*?\.ytps-ai-history\s*\{[^}]*max-height:min\(40dvh,\s*340px\)/);

  const { createApp } = await import('../ui.js');
  const sentPayloads = [];
  const rescuedPayloads = [];
  let cancelled = 0;

  const app = createApp({
    actions: {
      assistantChat: async payload => {
        sentPayloads.push(payload);
        return { mode: 'revision', reply: '已按要求修改', candidates: [{ id: 'a1', name: '封修', title: '微调版', persona: '完整正文' }] };
      },
      cancelAssistantGeneration: async () => { cancelled += 1; },
      rescueStreamedTurn: async payload => {
        rescuedPayloads.push(payload);
        return {
          ok: true,
          candidates: payload.candidates,
          thread: { id: 'global', target: { scope: 'global', cardKey: '*', chatId: '*' }, turns: [{ turnId: 't_rescued', at: 3000, user: payload.request, assistant: payload.reply, proposals: payload.candidates }] },
        };
      },
    },
    report: () => {},
  });
  app.render = () => {};
  app.updateStreamingDom = () => {};

  // 1) 空对话时保留引导语；已有轮次时收起引导语为输入框腾出空间
  app.state = {
    ...app.state,
    activeTab: 'assistant',
    assistantActiveThreadKey: 'global',
    assistantThreads: { global: { id: 'global', target: { scope: 'global', cardKey: '*', chatId: '*' }, turns: [] } },
  };
  assert.ok(app.assistant().includes('ytps-ai-intro'), '空会话时展示简介引导语');

  app.state.assistantThreads.global.turns = [{ turnId: 't_1', at: 1000, user: '初版需求', assistant: '初版回复', proposals: [{ id: 'a1', name: '封修', title: '初版', persona: '正文' }] }];
  assert.equal(app.assistant().includes('ytps-ai-intro'), false, '生成后自动隐藏顶部两行简介以释放首屏给输入框');

  // 2) 发送时兜底读取 textarea 实时值（即便移动端 IME 未触发 input 更新 state.aiPrompt）
  app.state.aiPrompt = '';
  const sendBtn = { dataset: { action: 'assistant-send' }, closest: () => sendBtn };
  const fakeTextarea = { value: '把人设2改得更冷一点' };
  app.root = {
    contains: n => n === sendBtn,
    querySelector: sel => (sel === '[data-field="aiPrompt"]' ? fakeTextarea : null),
    querySelectorAll: () => [],
  };
  await app.onClick({ target: sendBtn, preventDefault() {}, stopPropagation() {} });
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].request, '把人设2改得更冷一点');

  // 3) 手动点击「停止」时若已流式输出有效内容，自动抢救保存而非丢弃
  app.state.aiBusy = true;
  app.state.aiStreaming = {
    user: '继续微调',
    reply: '这是一段已经流式输出了足够长度的回复内容，不应在手动停止后被直接清空',
    candidates: [{ id: 'a1', name: '封修', title: '流式抢救版', persona: '已流出的完整人设正文' }],
    mode: 'revision',
  };
  const stopBtn = { dataset: { action: 'assistant-stop' }, closest: () => stopBtn };
  app.root = { contains: n => n === stopBtn, querySelector: () => null, querySelectorAll: () => [] };
  await app.onClick({ target: stopBtn, preventDefault() {}, stopPropagation() {} });
  assert.equal(cancelled, 1);
  assert.equal(rescuedPayloads.length, 1);
  assert.equal(app.state.aiBusy, false);
  assert.equal(app.state.aiStreaming, null);
  assert.equal(app.state.suggestions[0].title, '流式抢救版');
});

test('v1.2.28 Milo skips empty SSE keep-alive frames, preserves upstream errors, and retries transient empty reply with FULL original context (never minimalInput)', async () => {
  const fs = await import('node:fs');
  const aiSrc = fs.readFileSync(new URL('../ai.js', import.meta.url), 'utf8');

  // 1) 源码回归校验：彻底移除 minimalInput 与会吐 [object Object] 的 tryParseStreamingError，且空 SSE data 帧必须 continue
  assert.equal(aiSrc.includes('minimalInput'), false, '严禁再存在静默清空角色卡/人设上下文的 minimalInput 兜底');
  assert.equal(aiSrc.includes('tryParseStreamingError'), false, '不再调用会把 JSON 报错吞成 [object Object] 的宿主 tryParseStreamingError');
  assert.match(aiSrc, /if\s*\(\s*!rawData\s*\)\s*continue;\s*\r?\n\s*if\s*\(\s*rawData\s*===\s*'\[DONE\]'\s*\)\s*break;/);

  // 2) HTTP JSON 错误体提取完整保留状态码与真实上游信息，绝不输出 [object Object]
  assert.equal(
    extractHttpErrorMessage(429, JSON.stringify({ error: { message: 'Quota exceeded for gemini-4-neon' } })),
    '[HTTP 429] Quota exceeded for gemini-4-neon',
  );
  assert.equal(
    extractHttpErrorMessage(400, JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT' } })),
    '[HTTP 400] {"code":400,"status":"INVALID_ARGUMENT"}',
  );

  // 3) generationError 保留真实上游详情，方便一眼判断封堵/参数错误
  const blocked = generationError(new Error('[HTTP 400] PROHIBITED_CONTENT: blocked by Gemini safety'));
  assert.equal(blocked.code, 'CONTENT_BLOCKED');
  assert.ok(blocked.message.includes('PROHIBITED_CONTENT'));
  const badReq = generationError(new Error('[HTTP 400] Bad Request: invalid thinking budget'));
  assert.equal(badReq.code, 'BAD_REQUEST');
  assert.ok(badReq.message.includes('invalid thinking budget'));

  const fullContextInput = {
    request: '把这个十几岁版人设改成27岁前女友版',
    includeCard: true,
    includeWorld: true,
    includeChat: true,
    refineCurrentPersona: true,
    character: { name: '裴知礼', description: '27岁，商界冷面总裁，旧日纠葛' },
    currentPersona: { id: 'pzl.png', name: '清砚', description: '19岁在读大学生，爱用乳霜纸，娇气敏锐。' },
    worldbook: '【设定集】沪海豪门认回与27岁HR终面重逢',
    chat: [{ is_user: false, name: '裴知礼', mes: '裴知礼抬眼看着面试桌对面的清砚。' }],
  };

  // 4) 偶发空回时：自动带【完整原资料】重试 1 次，绝不丢弃角色卡/母版人设/世界书
  const seenPrompts = [];
  let emptyAttempt = 0;
  const retriedRes = await generate('propose', fullContextInput, {
    generateRaw: async ({ prompt }) => {
      seenPrompts.push(prompt);
      emptyAttempt += 1;
      if (emptyAttempt === 1) return '';
      return '<milo_reply mode="propose">按27岁重逢终面把清砚调好了。</milo_reply><milo_persona name="清砚" title="27岁前女友版">【姓名】清砚，27岁，仍保留乳霜纸小习惯。</milo_persona>';
    },
  });
  assert.equal(seenPrompts.length, 2, '首次空回后应自动重试 1 次');
  assert.ok(seenPrompts[1].includes('裴知礼'), '重试请求必须完整保留角色卡');
  assert.ok(seenPrompts[1].includes('清砚') && seenPrompts[1].includes('乳霜纸'), '重试请求必须完整保留母版人设');
  assert.ok(seenPrompts[1].includes('27岁HR终面重逢'), '重试请求必须完整保留世界书');
  assert.equal(retriedRes.candidates[0].name, '清砚');

  // 5) 重试后仍为空：直接报错，绝不静默扒光资料盲写
  let stillEmptyCalls = 0;
  await assert.rejects(
    () => generate('propose', fullContextInput, {
      generateRaw: async () => {
        stillEmptyCalls += 1;
        return '   ';
      },
    }),
    /已带完整资料自动重试 1 次仍无正文/,
  );
  assert.equal(stillEmptyCalls, 2);

  // 6) 上游明确返回 400 / PROHIBITED_CONTENT：立即透出真实错误，调用次数仅为 1（绝不清空资料偷跑第 2 次）
  let blockedCalls = 0;
  await assert.rejects(
    () => generate('propose', fullContextInput, {
      generateRaw: async () => {
        blockedCalls += 1;
        throw new Error('[HTTP 400] PROHIBITED_CONTENT from upstream');
      },
    }),
    err => err?.code === 'CONTENT_BLOCKED' && err.message.includes('PROHIBITED_CONTENT from upstream'),
  );
  assert.equal(blockedCalls, 1, '上游明确拒答/报错时应直接向用户展示原始错误，严禁偷偷清空资料重发');
});

test('v1.2.30 Milo reads User persona stored in persona-bound worldbook even when includeWorld is off or global/char worldbooks exceed 18k chars', async () => {
  const hugeGlobalBook = {
    entries: {
      '0': { comment: '超大全局百科', key: ['百科'], content: '长'.repeat(22000), disable: false },
    },
  };
  const personaBook = {
    entries: {
      '0': {
        comment: 'User本体设定',
        key: ['林知夏'],
        content: '林知夏，24岁文物修复师，左腕有旧疤，说话温声但骨子里极倔。',
        constant: true,
        disable: false,
      },
      '1': {
        comment: '已关闭草稿',
        key: ['草稿'],
        content: '这条是关闭的草稿',
        disable: true,
      },
    },
  };
  const ctx = {
    characterId: 0,
    characters: [{ name: '顾临舟', avatar: 'gu.png', data: { name: '顾临舟', description: '古董鉴定师' } }],
    user_avatar: 'u-summer.png',
    powerUserSettings: {
      user_avatar: 'u-summer.png',
      persona_description: '',
      persona_description_lorebook: '',
      personas: { 'u-summer.png': '林知夏' },
      persona_descriptions: {
        'u-summer.png': {
          description: '',
          title: '正文写在世界书里',
          lorebook: '林知夏人设世界书',
        },
      },
    },
  };
  const mockWorldApi = {
    world_names: ['超大全局书', '林知夏人设世界书'],
    selected_world_info: ['超大全局书'],
    world_info: { charLore: [] },
    async loadWorldInfo(name) {
      if (name === '超大全局书') return hugeGlobalBook;
      if (name === '林知夏人设世界书') return personaBook;
      return null;
    },
  };

  // 1) 即使 includeWorld=false（默认不开「相关世界书」），snapshot 仍自动把人设绑定世界书装入 currentPersona.lorebookData
  const snapNoWorld = await snapshot(ctx, { includeWorld: false, worldApi: mockWorldApi });
  assert.equal(snapNoWorld.currentPersona.lorebook, '林知夏人设世界书');
  assert.equal(snapNoWorld.currentPersona.lorebookData?.entries?.length, 2);
  const promptNoWorld = dataPrompt('propose', {
    request: '帮我基于现在的人设微调一版',
    includeCard: true,
    includeWorld: false,
    refineCurrentPersona: true,
    character: snapNoWorld.character,
    currentPersona: snapNoWorld.currentPersona,
    worldbook: '',
  });
  assert.ok(promptNoWorld.includes('林知夏，24岁文物修复师，左腕有旧疤'), '未开相关世界书时 Milo 仍必须完整收到人设绑定世界书条目');
  assert.ok(promptNoWorld.includes('当前 User 人设绑定世界书'), '应向 Milo 明确说明人设正文在 personaSummary.lorebookEntries 中');
  assert.ok(!promptNoWorld.includes('这条是关闭的草稿'), '停用条目不得混入有效正文');

  // 2) 开启 includeWorld=true 且全局书高达 22000 字时：人设书排在首位且放进 personaSummary.lorebookEntries 独享预算，绝不被挤空成 entries: []
  const snapWithWorld = await snapshot(ctx, { includeWorld: true, worldApi: mockWorldApi });
  assert.equal(snapWithWorld.worldbook.selected[0], '林知夏人设世界书', '相关世界书排序应将人设绑定世界书置顶');
  const promptWithWorld = dataPrompt('propose', {
    request: '结合世界观和我的当前人设微调',
    includeCard: true,
    includeWorld: true,
    refineCurrentPersona: true,
    character: snapWithWorld.character,
    currentPersona: snapWithWorld.currentPersona,
    worldbook: snapWithWorld.worldbook,
  });
  assert.ok(promptWithWorld.includes('林知夏，24岁文物修复师，左腕有旧疤'), '大世界书共存时人设绑定世界书绝不能被 18k 预算挤空');
  assert.ok(promptWithWorld.includes('完整内容已在 personaSummary.lorebookEntries 中提供'), 'worldbookExcerpt 中去重人设书，避免浪费大世界书预算');

  // 3) 兜底 /api/worldinfo/get：即使 worldApi.loadWorldInfo 不可用也能通过接口读到人设绑定世界书
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/api/worldinfo/get')) {
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.name === '林知夏人设世界书') {
        return { ok: true, status: 200, json: async () => personaBook };
      }
    }
    return { ok: false, status: 404, json: async () => null };
  };
  try {
    const snapFallback = await snapshot(ctx, { includeWorld: false, worldApi: {} });
    assert.equal(snapFallback.currentPersona.lorebookData?.unavailable, false);
    assert.equal(snapFallback.currentPersona.lorebookData?.entries?.[0]?.comment, 'User本体设定');
  } finally {
    globalThis.fetch = prevFetch;
  }
});



