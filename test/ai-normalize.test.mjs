import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASSISTANT_VIBE_CHIPS,
  BUILTIN_PERSONA_TEMPLATES,
  SYSTEM_PROMPT,
  dataPrompt,
  extractJsonPreview,
  generate,
  inferCandidateName,
  normalize,
  normalizeCustomTemplates,
  normalizeVibeChips,
  resolvePersonaTemplate,
  salvageTruncatedJson,
  tryStMateAuxCompletion,
} from '../ai.js';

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

