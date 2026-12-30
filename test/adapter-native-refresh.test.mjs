import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  updateNativePersona,
  uploadNativeAvatar,
  bustPersonaAvatarCache,
  getPersonaAvatarCacheBust,
  clearPersonaAvatarCacheBustForTest,
  isElementVisible,
  isNativePersonaPanelOpen,
  setNativeTakeover,
  setNativeEditMode,
  listNativePersonas,
  syncNativePersonasFromServer,
  isPlaceholderPersonaName,
  isPlaceholderPersonaBody,
  isPlaceholderPersonaRecord,
  mergeNativePersonasFromPayload,
  markPersonaDeletedLocally,
  markPersonaModifiedLocally,
  isPersonaModifiedLocally,
  hasRecentLocalPersonaMutation,
  clearLocalPersonaModificationsForTest,
  syncActivePersonaRuntimeFields,
  syncActivePersonaUserName,
  deleteNativePersona,
  deleteNativePersonasBatch,
  reconcileMissingAvatarPersonas,
  purgeOrphanNativePersonas,
  isPersonaDeletedLocally,
  selectNativePersona,
  syncCurrentPersonaToChat,
  setNativeBinding,
  withPreservedOpeningSwipe,
} from '../adapter.js';
import { createApp } from '../ui.js';

function contextFor({ current = 'persona-a' } = {}) {
  const events = [];
  let saves = 0;
  const context = {
    powerUserSettings: {
      user_avatar: current,
      persona_description: 'old description',
      personas: { 'persona-a': '清砚' },
      persona_descriptions: { 'persona-a': { description: 'old description', title: '' } },
    },
    saveSettingsDebounced() { saves += 1; },
    eventSource: { emit(type, payload) { events.push({ type, payload }); } },
  };
  return { context, events, get saves() { return saves; } };
}

test('native persona updates repaint the selected editor and avatar list', async () => {
  const state = contextFor();
  const calls = [];
  const api = {
    user_avatar: 'persona-a',
    setPersonaDescription() { calls.push(['setPersonaDescription']); },
    getUserAvatars(...args) { calls.push(['getUserAvatars', ...args]); },
  };

  assert.equal(await updateNativePersona('persona-a', { description: 'new description' }, state.context, api), true);
  assert.equal(state.context.powerUserSettings.persona_descriptions['persona-a'].description, 'new description');
  assert.equal(state.context.powerUserSettings.persona_description, 'new description');
  assert.equal(state.saves, 1);
  assert.deepEqual(calls, [['setPersonaDescription'], ['getUserAvatars', true, 'persona-a']]);
  assert.deepEqual(state.events, [{ type: 'PERSONA_UPDATED', payload: 'persona-a' }]);
});

test('native refresh falls back to the old list signature on incompatible clients', async () => {
  const state = contextFor();
  const calls = [];
  const api = {
    user_avatar: 'persona-a',
    getUserAvatars(...args) {
      calls.push(args);
      if (args[0] === true) throw new Error('legacy signature');
    },
  };

  assert.equal(await updateNativePersona('persona-a', { description: 'new description' }, state.context, api), true);
  assert.deepEqual(calls, [[true, 'persona-a'], [false, 'persona-a']]);
});

test('non-current persona updates do not reselect the active persona', async () => {
  const state = contextFor({ current: 'persona-other' });
  state.context.powerUserSettings.personas['persona-other'] = '另一个人设';
  const calls = [];
  const api = {
    user_avatar: 'persona-other',
    setPersonaDescription() { calls.push('set'); },
    getUserAvatars(...args) { calls.push(args); },
  };

  assert.equal(await updateNativePersona('persona-a', { description: 'new description' }, state.context, api), true);
  assert.deepEqual(calls, [[true, 'persona-a']]);
  assert.equal(state.context.powerUserSettings.persona_description, 'old description');
});

test('isNativePersonaPanelOpen detects position:fixed drawers in TauriTavern and pinned layouts where offsetParent is null', () => {
  const prevDoc = globalThis.document;
  const prevStyle = globalThis.getComputedStyle;
  try {
    const fixedDrawer = {
      hidden: false,
      offsetParent: null,
      classList: { contains: name => name === 'openDrawer' },
      getBoundingClientRect: () => ({ width: 390, height: 680 }),
    };
    globalThis.getComputedStyle = () => ({ position: 'fixed', display: 'block', visibility: 'visible' });
    globalThis.document = {
      querySelectorAll: selector => (selector.includes('#PersonaManagement') ? [fixedDrawer] : []),
      querySelector: () => null,
    };
    assert.equal(isElementVisible(fixedDrawer), true);
    assert.equal(isNativePersonaPanelOpen(), true);

    const closedFixedDrawer = {
      hidden: false,
      offsetParent: null,
      classList: { contains: name => name === 'closedDrawer' },
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
    };
    globalThis.getComputedStyle = () => ({ position: 'fixed', display: 'none', visibility: 'visible' });
    globalThis.document = {
      querySelectorAll: selector => (selector.includes('#PersonaManagement') ? [closedFixedDrawer] : []),
      querySelector: () => null,
    };
    assert.equal(isElementVisible(closedFixedDrawer), false);
    assert.equal(isNativePersonaPanelOpen(), false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevStyle;
  }
});

test('mergeNativePersonasFromPayload preserves cross-device personas and heals [Unnamed Persona] placeholders without downgrading real records', () => {
  assert.equal(isPlaceholderPersonaRecord('[Unnamed Persona]', { description: '', title: '' }), true);
  assert.equal(isPlaceholderPersonaRecord('清砚', { description: '', title: '' }), false);
  assert.equal(isPlaceholderPersonaRecord('[Unnamed Persona]', { description: '有描述正文', title: '' }), false);

  const context = {
    powerUserSettings: {
      user_avatar: '1793732147110-persona.png',
      persona_description: '',
      personas: {
        'persona-existing.png': '清砚',
        '1793732147110-persona.png': '[Unnamed Persona]',
      },
      persona_descriptions: {
        'persona-existing.png': { description: '原本的人设描述', title: '原本备注', depth: 4 },
        '1793732147110-persona.png': { description: '', title: '', depth: 4 },
      },
    },
  };

  const serverPayload = {
    power_user: {
      personas: {
        'persona-existing.png': '[Unnamed Persona]',
        '1793732147110-persona.png': '清砚',
        'persona-phone-new.png': '手机新建人设',
        'persona-deleted.png': '已删除人设',
      },
      persona_descriptions: {
        'persona-existing.png': { description: '', title: '' },
        '1793732147110-persona.png': {
          description: '少数民族的祭品少女，只能听懂部分普通话，常年不出屋导致皮肤很白，一双鹿眼十分有神。',
          title: '',
          position: 0,
          depth: 2,
          role: 0,
          lorebook: '',
        },
        'persona-phone-new.png': { description: '手机端刚写好的设定', title: '手机测试' },
        'persona-deleted.png': { description: '不应被恢复', title: '' },
      },
    },
  };

  markPersonaDeletedLocally('persona-deleted.png');
  const result = mergeNativePersonasFromPayload(serverPayload, { context, preferServer: true });
  assert.equal(result.changed, true);
  assert.deepEqual(result.added, ['persona-phone-new.png']);
  assert.deepEqual(result.updated, ['1793732147110-persona.png']);
  // Real local persona was NOT downgraded by server placeholder
  assert.equal(context.powerUserSettings.personas['persona-existing.png'], '清砚');
  assert.equal(context.powerUserSettings.persona_descriptions['persona-existing.png'].description, '原本的人设描述');
  // Local placeholder WAS healed by server record
  assert.equal(context.powerUserSettings.personas['1793732147110-persona.png'], '清砚');
  assert.equal(
    context.powerUserSettings.persona_descriptions['1793732147110-persona.png'].description,
    '少数民族的祭品少女，只能听懂部分普通话，常年不出屋导致皮肤很白，一双鹿眼十分有神。',
  );
  assert.equal(
    context.powerUserSettings.persona_description,
    '少数民族的祭品少女，只能听懂部分普通话，常年不出屋导致皮肤很白，一双鹿眼十分有神。',
  );
  // Missing phone persona WAS added
  assert.equal(context.powerUserSettings.personas['persona-phone-new.png'], '手机新建人设');
  // Explicitly deleted persona was NOT resurrected
  assert.equal('persona-deleted.png' in context.powerUserSettings.personas, false);
});

test('mergeNativePersonasFromPayload heals partial corruption when description returned but name is still [Unnamed Persona]', () => {
  assert.equal(isPlaceholderPersonaName('[Unnamed Persona]'), true);
  assert.equal(isPlaceholderPersonaName('清砚'), false);
  assert.equal(isPlaceholderPersonaBody({ description: '已有描述', title: '' }), false);

  const context = {
    powerUserSettings: {
      user_avatar: '1793732147110-persona.png',
      personas: {
        '1793732147110-persona.png': '[Unnamed Persona]',
      },
      persona_descriptions: {
        '1793732147110-persona.png': {
          description: '少数民族的祭品成年女子，只能听懂部分普通话，常年不出屋导致皮肤很白，黑色长发，一双鹿眼十分有神。',
          title: '',
        },
      },
    },
  };
  const serverPayload = {
    power_user: {
      personas: {
        '1793732147110-persona.png': '清砚',
      },
      persona_descriptions: {
        '1793732147110-persona.png': {
          description: '少数民族的祭品成年女子，只能听懂部分普通话，常年不出屋导致皮肤很白，黑色长发，一双鹿眼十分有神。',
          title: '',
        },
      },
    },
  };
  const result = mergeNativePersonasFromPayload(serverPayload, { context, preferServer: false });
  assert.equal(result.changed, true);
  assert.deepEqual(result.updated, ['1793732147110-persona.png']);
  assert.equal(context.powerUserSettings.personas['1793732147110-persona.png'], '清砚');
});

test('updateNativePersona and syncActivePersonaUserName sync name1 via setUserName and heal [Unnamed Persona] user chat messages', async () => {
  let activeUserName = '[Unnamed Persona]';
  let chatSaves = 0;
  const context = {
    name1: '[Unnamed Persona]',
    chat: [
      { name: '宋仲庭', is_user: false, mes: '你好' },
      { name: '[Unnamed Persona]', is_user: true, mes: '二哥，你也是祭司吗？' },
    ],
    powerUserSettings: {
      personas: { '1793732147110-persona.png': '清砚' },
      persona_descriptions: { '1793732147110-persona.png': { description: '旧描述', title: '' } },
    },
    setUserName(val) {
      activeUserName = val;
      context.name1 = val;
    },
    saveSettingsDebounced() {},
    saveChatDebounced() { chatSaves += 1; },
    eventSource: { emit() {} },
  };
  const api = {
    user_avatar: '1793732147110-persona.png',
    setPersonaDescription() {},
    getUserAvatars() {},
  };

  assert.equal(await syncActivePersonaUserName(context, api), true);
  assert.equal(activeUserName, '清砚');
  assert.equal(context.name1, '清砚');
  assert.equal(context.chat[1].name, '清砚');
  assert.equal(chatSaves, 1);

  assert.equal(await updateNativePersona('1793732147110-persona.png', { name: '沈清砚', description: '新描述' }, context, api), true);
  assert.equal(activeUserName, '沈清砚');
  assert.equal(context.name1, '沈清砚');
});

test('mergeNativePersonasFromPayload syncs cross-device edits & tombstoned deletions without touching excludeId or unsaved local personas', () => {
  const context = {
    powerUserSettings: {
      user_avatar: 'persona-active.png',
      persona_description: '当前生效人设描述',
      personas: {
        'persona-active.png': '林知夏',
        'persona-editing.png': '苏砚（电脑正在编辑）',
        'persona-phone-edited.png': '旧名字',
        'persona-deleted-on-phone.png': '手机已删人设',
        'persona-local-unsaved.png': '电脑刚新建尚未落盘的人设',
      },
      persona_descriptions: {
        'persona-active.png': { description: '当前生效人设描述', title: '' },
        'persona-editing.png': { description: '电脑刚写了一半的新设定', title: '编辑中' },
        'persona-phone-edited.png': { description: '电脑缓存里的旧描述', title: '旧备注' },
        'persona-deleted-on-phone.png': { description: '不该诈尸回写', title: '' },
        'persona-local-unsaved.png': { description: '刚建好还没存到服务端', title: '' },
      },
    },
  };

  const serverPayload = {
    power_user: {
      personas: {
        'persona-active.png': '林知夏',
        'persona-editing.png': '苏砚（服务器旧名）',
        'persona-phone-edited.png': '手机改后的新名字',
      },
      persona_descriptions: {
        'persona-active.png': { description: '当前生效人设描述', title: '' },
        'persona-editing.png': { description: '服务器上的旧设定', title: '' },
        'persona-phone-edited.png': { description: '手机端刚改完的新描述', title: '新备注' },
      },
    },
    extension_settings: {
      'yantai-persona-studio': {
        personaMeta: {
          'persona-deleted-on-phone.png': { deletedAt: 1794430000000 },
        },
      },
    },
  };

  const result = mergeNativePersonasFromPayload(serverPayload, {
    context,
    preferServer: true,
    excludeId: 'persona-editing.png',
  });

  assert.equal(result.changed, true);
  assert.deepEqual(result.updated, ['persona-phone-edited.png']);
  assert.deepEqual(result.removed, ['persona-deleted-on-phone.png']);
  // Currently edited persona on PC is strictly protected by excludeId
  assert.equal(context.powerUserSettings.personas['persona-editing.png'], '苏砚（电脑正在编辑）');
  assert.equal(context.powerUserSettings.persona_descriptions['persona-editing.png'].description, '电脑刚写了一半的新设定');
  // Other persona edited on phone is updated to latest server version
  assert.equal(context.powerUserSettings.personas['persona-phone-edited.png'], '手机改后的新名字');
  assert.equal(context.powerUserSettings.persona_descriptions['persona-phone-edited.png'].description, '手机端刚改完的新描述');
  // Tombstoned persona deleted on phone is removed from local memory so PC won't resurrect it
  assert.equal('persona-deleted-on-phone.png' in context.powerUserSettings.personas, false);
  // Brand-new local persona without tombstone is NEVER deleted
  assert.equal(context.powerUserSettings.personas['persona-local-unsaved.png'], '电脑刚新建尚未落盘的人设');
});

test('TauriTavern takeover syncs .ytps-drawer-takeover, encodes special avatar filenames, and bounds stalled /api/settings/get fetches', async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  try {
    const makeClassList = () => {
      const set = new Set();
      return {
        toggle(name, force) {
          const active = force === undefined ? !set.has(name) : Boolean(force);
          if (active) set.add(name); else set.delete(name);
          return active;
        },
        contains(name) { return set.has(name); },
      };
    };
    const drawer = { classList: makeClassList() };
    const block = {
      classList: makeClassList(),
      closest: selector => (selector === '#PersonaManagement' ? drawer : null),
    };
    globalThis.document = {
      querySelectorAll: selector => (selector === '#persona-management-block' ? [block] : []),
      querySelector: () => null,
    };

    assert.equal(setNativeTakeover(true), true);
    assert.equal(block.classList.contains('ytps-takeover'), true);
    assert.equal(drawer.classList.contains('ytps-drawer-takeover'), true);

    assert.equal(setNativeEditMode(true), true);
    assert.equal(block.classList.contains('ytps-takeover'), false);
    assert.equal(block.classList.contains('ytps-native-edit'), true);
    assert.equal(drawer.classList.contains('ytps-drawer-takeover'), false);

    const personas = listNativePersonas(
      {
        powerUserSettings: {
          user_avatar: '清砚 #1?.png',
          personas: { '清砚 #1?.png': '清砚' },
          persona_descriptions: {},
        },
      },
      { getUserAvatar: id => `User Avatars/${id}` },
    );
    assert.equal(personas.length, 1);
    assert.equal(personas[0].avatarRef, '/User Avatars/' + encodeURIComponent('清砚 #1?.png'));

    globalThis.fetch = () => new Promise(() => {});
    const timedOut = await syncNativePersonasFromServer({ timeoutMs: 25 });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.changed, false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test('local persona edits are never reverted by un-flushed stale /api/settings/get reads during SillyTavern 1s debounce window', async () => {
  const prevFetch = globalThis.fetch;
  clearLocalPersonaModificationsForTest();
  try {
    // Server still holds the OLD persona because saveSettingsDebounced() delays 1000ms before writing disk.
    const staleServerSettings = {
      user_avatar: 'persona-user.png',
      power_user: {
        personas: {
          'persona-user.png': '修改前的旧名字',
          'persona-other.png': '旁观人设（远端新版）',
        },
        persona_descriptions: {
          'persona-user.png': { description: '修改前的旧人设内容', title: '旧备注', depth: 4 },
          'persona-other.png': { description: '另一台设备已落盘的新描述', title: '' },
        },
      },
    };
    globalThis.fetch = async url => {
      if (String(url).includes('/api/settings/get')) {
        return {
          ok: true,
          json: async () => ({ settings: JSON.stringify(staleServerSettings) }),
        };
      }
      throw new Error(`unexpected url: ${url}`);
    };

    const context = {
      powerUserSettings: {
        user_avatar: 'persona-user.png',
        persona_description: '修改前的旧人设内容',
        personas: {
          'persona-user.png': '修改前的旧名字',
          'persona-other.png': '旁观人设（本地旧版）',
        },
        persona_descriptions: {
          'persona-user.png': { description: '修改前的旧人设内容', title: '旧备注', depth: 4 },
          'persona-other.png': { description: '本地缓存旧描述', title: '' },
        },
      },
      saveSettingsDebounced() {
        // Simulates SillyTavern's 1000ms debounced save: does NOT update staleServerSettings yet!
      },
      eventSource: { emit() {} },
    };
    const api = {
      user_avatar: 'persona-user.png',
      setPersonaDescription() {},
      getUserAvatars() {},
    };

    const updated = await updateNativePersona(
      'persona-user.png',
      { name: '修改后的新名字', description: '修改后的全新人设设定正文', title: '新备注' },
      context,
      api,
    );
    assert.equal(updated, true);
    assert.equal(isPersonaModifiedLocally('persona-user.png'), true);
    assert.equal(hasRecentLocalPersonaMutation(), true);

    // Immediately afterwards (5ms later), even if a sync runs with preferServer: true against stale disk settings:
    const syncResult = await syncNativePersonasFromServer({ context, api, preferServer: true });
    assert.equal(syncResult.ok, true);
    // Locally edited persona MUST NOT be reverted to stale server values!
    assert.equal(context.powerUserSettings.personas['persona-user.png'], '修改后的新名字');
    assert.equal(context.powerUserSettings.persona_descriptions['persona-user.png'].description, '修改后的全新人设设定正文');
    assert.equal(context.powerUserSettings.persona_descriptions['persona-user.png'].title, '新备注');
    assert.equal(context.powerUserSettings.persona_description, '修改后的全新人设设定正文');
    // Unedited persona can still receive genuine cross-device updates when preferServer: true
    assert.equal(context.powerUserSettings.personas['persona-other.png'], '旁观人设（远端新版）');

    // Also simulate editing directly in SillyTavern's native #persona_description textarea:
    const now = Date.now();
    markPersonaModifiedLocally('persona-native-edit.png', now);
    context.powerUserSettings.personas['persona-native-edit.png'] = '原生面板刚改的名字';
    context.powerUserSettings.persona_descriptions['persona-native-edit.png'] = { description: '原生面板刚敲入的新设定', title: '' };
    mergeNativePersonasFromPayload({
      power_user: {
        personas: { 'persona-native-edit.png': '磁盘旧名字' },
        persona_descriptions: { 'persona-native-edit.png': { description: '磁盘未落盘旧设定', title: '' } },
      },
    }, { context, preferServer: true });
    assert.equal(context.powerUserSettings.personas['persona-native-edit.png'], '原生面板刚改的名字');
    assert.equal(context.powerUserSettings.persona_descriptions['persona-native-edit.png'].description, '原生面板刚敲入的新设定');

    // Once the 15s local edit guard expires, genuine cross-device edits from another device merge normally:
    markPersonaModifiedLocally('persona-native-edit.png', now - 20000);
    assert.equal(isPersonaModifiedLocally('persona-native-edit.png', now), false);
    mergeNativePersonasFromPayload({
      power_user: {
        personas: { 'persona-native-edit.png': '手机端20秒后改的新名字' },
        persona_descriptions: { 'persona-native-edit.png': { description: '手机端20秒后改的新设定', title: '' } },
      },
    }, { context, preferServer: true });
    assert.equal(context.powerUserSettings.personas['persona-native-edit.png'], '手机端20秒后改的新名字');
    assert.equal(context.powerUserSettings.persona_descriptions['persona-native-edit.png'].description, '手机端20秒后改的新设定');
  } finally {
    clearLocalPersonaModificationsForTest();
    globalThis.fetch = prevFetch;
  }
});

test('overwriting an existing persona avatar busts WebView image cache and updates chat/drawer DOM thumbnails', async () => {
  const prevFetch = globalThis.fetch;
  const prevDoc = globalThis.document;
  clearPersonaAvatarCacheBustForTest();
  clearLocalPersonaModificationsForTest();
  try {
    const uploadedForms = [];
    const drawerImg = { src: '/thumbnail?type=persona&file=persona-a.png' };
    const chatUserImg = { src: '/thumbnail?type=persona&file=persona-a.png' };
    globalThis.document = {
      querySelectorAll(selector) {
        if (selector === '#user_avatar_block .avatar-container') {
          return [{
            getAttribute: name => (name === 'data-avatar-id' ? 'persona-a.png' : null),
            querySelector: tag => (tag === 'img' ? drawerImg : null),
          }];
        }
        if (selector === '.mes[is_user="true"]:not([force_avatar="true"]) .avatar img') {
          return [chatUserImg];
        }
        return [];
      },
      querySelector: () => null,
    };
    globalThis.fetch = async (url, options = {}) => {
      if (String(url).startsWith('/api/avatars/upload')) {
        uploadedForms.push({ url, body: options.body });
        return {
          ok: true,
          json: async () => ({ path: 'persona-a.png' }),
        };
      }
      return { ok: true, json: async () => ({}) };
    };

    const events = [];
    const context = {
      user_avatar: 'persona-a.png',
      powerUserSettings: {
        user_avatar: 'persona-a.png',
        personas: {
          'persona-a.png': '清砚',
          'persona-b.png': '未换头像的人设',
        },
        persona_descriptions: {
          'persona-a.png': { description: '描述A', title: '' },
          'persona-b.png': { description: '描述B', title: '' },
        },
      },
      eventSource: { emit(type, payload) { events.push({ type, payload }); } },
    };

    const beforeList = listNativePersonas(context, { getUserAvatar: id => `User Avatars/${id}` });
    assert.equal(beforeList.find(p => p.id === 'persona-a.png')?.avatarRef, '/User Avatars/persona-a.png');

    const fakeBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    const res = await uploadNativeAvatar(fakeBlob, {
      resizePrompt: false,
      overwriteName: 'persona-a.png',
      createPersona: false,
      context,
    });

    assert.equal(res.avatarId, 'persona-a.png');
    assert.equal(res.created, false);
    assert.ok(res.bust > 0);
    assert.equal(getPersonaAvatarCacheBust('persona-a.png'), res.bust);

    const afterList = listNativePersonas(context, { getUserAvatar: id => `User Avatars/${id}` });
    assert.equal(afterList.find(p => p.id === 'persona-a.png')?.avatarRef, `/User Avatars/persona-a.png?v=${res.bust}`);
    assert.equal(afterList.find(p => p.id === 'persona-b.png')?.avatarRef, '/User Avatars/persona-b.png');
    assert.equal(drawerImg.src, `/thumbnail?type=persona&file=persona-a.png&v=${res.bust}`);
    assert.equal(chatUserImg.src, `/thumbnail?type=persona&file=persona-a.png&v=${res.bust}`);
    assert.deepEqual(events, [{ type: 'PERSONA_UPDATED', payload: 'persona-a.png' }]);

    // Monotonic bump if user replaces avatar twice within the same millisecond:
    const secondBust = bustPersonaAvatarCache('persona-a.png', res.bust);
    assert.ok(secondBust > res.bust);
  } finally {
    clearPersonaAvatarCacheBustForTest();
    clearLocalPersonaModificationsForTest();
    globalThis.fetch = prevFetch;
    globalThis.document = prevDoc;
  }
});

test('gallery view resolves active editor persona even when entered from top Editor tab without explicit editingPersonaId', () => {
  const ui = createApp({});
  ui.setLocalUi({ tab: 'gallery', gallerySheet: 'avatars', selectedAssetId: 'asset-1', editingPersonaId: '' });
  ui.update({
    personas: [{ id: 'persona-cur.png', name: '清砚', description: '当前人设', avatarRef: '/User Avatars/persona-cur.png?v=123' }],
    current: { scope: 'global', persona: { id: 'persona-cur.png', name: '清砚', description: '当前人设', avatarRef: '/User Avatars/persona-cur.png?v=123' } },
    state: {
      gallery: [{ id: 'asset-1', name: '新头像.png', kind: 'avatar', remoteUrl: '/user/images/ytps-asset-1.png' }],
    },
  });

  assert.equal(ui.galleryTargetPersona()?.id, 'persona-cur.png');
  const html = ui.gallery();
  assert.match(html, /data-action="upload-gallery-avatar"/);
  assert.match(html, /设为头像/);
  assert.match(html, /取消并返回编辑/);
});

test('missing avatar thumbnails: auto-prunes empty [Unnamed Persona] ghosts and cleanly deletes or batch-purges orphan personas without 404 deadlock', async () => {
  const prevFetch = globalThis.fetch;
  clearLocalPersonaModificationsForTest();
  try {
    // Only 'keep.png' still exists in User Avatars/ on disk; 'ghost-empty.png', 'orphan-1.png', 'orphan-2.png' were deleted on disk!
    const filesOnDisk = ['keep.png'];
    globalThis.fetch = async url => {
      if (String(url).includes('/api/avatars/get')) {
        return { ok: true, json: async () => [...filesOnDisk] };
      }
      if (String(url).includes('/api/avatars/delete')) {
        return { ok: false, status: 404, statusText: 'Not Found' };
      }
      return { ok: true, json: async () => ({}) };
    };

    const events = [];
    let saves = 0;
    let metaSaves = 0;
    let selectedAvatar = 'orphan-1.png';
    const context = {
      user_avatar: 'orphan-1.png',
      chatMetadata: { persona: 'orphan-1.png' },
      powerUserSettings: {
        user_avatar: 'orphan-1.png',
        default_persona: 'orphan-1.png',
        personas: {
          'keep.png': '正常人设',
          'ghost-empty.png': '[Unnamed Persona]',
          'orphan-1.png': '原图已删的旧人设1',
          'orphan-2.png': '原图已删的旧人设2',
        },
        persona_descriptions: {
          'keep.png': { description: '还在用的正常设定', title: '' },
          'ghost-empty.png': { description: '', title: '' },
          'orphan-1.png': { description: '旧设定1', title: '' },
          'orphan-2.png': { description: '旧设定2', title: '' },
        },
      },
      Popup: {
        show: {
          confirm: async () => confirmAnswer,
        },
      },
      executeSlashCommands: async cmd => {
        if (String(cmd).includes('/persona-delete')) {
          // Simulates SillyTavern's native /persona-delete returning 'false' either when cancelled or when /api/avatars/delete 404s
          return 'false';
        }
        return '';
      },
      saveSettingsDebounced() { saves += 1; },
      saveMetadata() { metaSaves += 1; },
      eventSource: { emit(type, payload) { events.push({ type, payload }); } },
    };
    const api = {
      get user_avatar() { return selectedAvatar; },
      setUserAvatar(id) {
        selectedAvatar = id;
        context.user_avatar = id;
        context.powerUserSettings.user_avatar = id;
      },
      getUserAvatars() {},
    };
    let confirmAnswer = true;

    // 1. Reconcile on startup/open: empty [Unnamed Persona] without image file is silently pruned; real-named orphans remain with avatarMissing: true
    const rec = await reconcileMissingAvatarPersonas({ context, api });
    assert.equal(rec.ok, true);
    assert.deepEqual(rec.removedPlaceholders, ['ghost-empty.png']);
    assert.deepEqual(rec.orphanIds, ['orphan-1.png', 'orphan-2.png']);
    assert.equal('ghost-empty.png' in context.powerUserSettings.personas, false);
    assert.equal(isPersonaDeletedLocally('ghost-empty.png'), true);

    const listed = listNativePersonas(context, api);
    assert.equal(listed.find(p => p.id === 'keep.png')?.avatarMissing, false);
    assert.equal(listed.find(p => p.id === 'orphan-1.png')?.avatarMissing, true);
    assert.equal(listed.find(p => p.id === 'orphan-2.png')?.avatarMissing, true);

    // UI Archive view renders the orphan cleanup banner and warning badge without broken <img> tags
    const ui = createApp({});
    ui.setLocalUi({ tab: 'library' });
    ui.update({ personas: listed, state: {} });
    const libHtml = ui.library();
    assert.match(libHtml, /data-action="purge-orphan-personas"/);
    assert.match(libHtml, /无原图/);

    // 2. Cancelling deletion of an orphan persona returns 'cancelled' and preserves data
    confirmAnswer = false;
    const cancelOrphan = await deleteNativePersona('orphan-1.png', context, api);
    assert.equal(cancelOrphan, 'cancelled');
    assert.equal(context.powerUserSettings.personas['orphan-1.png'], '原图已删的旧人设1');

    // Cancelling native /persona-delete on an existing-file persona also returns 'cancelled' without error
    const cancelKeep = await deleteNativePersona('keep.png', context, api);
    assert.equal(cancelKeep, 'cancelled');
    assert.equal(context.powerUserSettings.personas['keep.png'], '正常人设');

    // 3. Confirming single deletion on orphan-1.png succeeds directly (bypassing ST's 404 trap), cleans locks, and switches active persona to keep.png
    confirmAnswer = true;
    const deletedSingle = await deleteNativePersona('orphan-1.png', context, api);
    assert.equal(deletedSingle, true);
    assert.equal('orphan-1.png' in context.powerUserSettings.personas, false);
    assert.equal('orphan-1.png' in context.powerUserSettings.persona_descriptions, false);
    assert.equal(context.powerUserSettings.default_persona, null);
    assert.equal('persona' in context.chatMetadata, false);
    assert.equal(selectedAvatar, 'keep.png');
    assert.ok(saves >= 2);
    assert.ok(metaSaves >= 1);

    // 4. One-click batch purge cleans all remaining orphan personas while untouched valid personas remain safe
    const batch = await purgeOrphanNativePersonas(null, { context, api });
    assert.equal(batch.ok, true);
    assert.deepEqual(batch.removed, ['orphan-2.png']);
    assert.deepEqual(Object.keys(context.powerUserSettings.personas), ['keep.png']);
  } finally {
    clearLocalPersonaModificationsForTest();
    globalThis.fetch = prevFetch;
  }
});

test('binding persona to current chat on opening floor preserves non-zero swipe_id and updates {{user}} macro', async () => {
  const swipedEvents = [];
  let chatSaved = 0;

  const context = {
    characterId: 0,
    groupId: null,
    chatId: 'song-chat-au',
    name1: '旧名字',
    name2: '宋仲庭',
    characters: [{ avatar: '宋仲庭.png', name: '宋仲庭' }],
    chatMetadata: {},
    powerUserSettings: {
      default_persona: 'default-p.png',
      personas: {
        'default-p.png': '默认路人',
        'au-palace.png': '沈昭宁',
      },
      persona_descriptions: {
        'default-p.png': { description: '默认' },
        'au-palace.png': { description: '大雍长公主' },
      },
    },
    chat: [
      {
        name: '宋仲庭',
        is_user: false,
        is_system: false,
        swipe_id: 2,
        mes: '大雍东宫夜雪，旧名字立于廊下。',
        swipes: [
          '现代主线开场，{{user}}你好。',
          '边防开场，{{user}}来了。',
          '大雍东宫夜雪，{{user}}立于廊下。',
        ],
        swipe_info: [{ send_date: 't0' }, { send_date: 't1' }, { send_date: 't2', extra: { au: 'palace' } }],
      },
    ],
    eventTypes: { MESSAGE_SWIPED: 'message_swiped', PERSONA_UPDATED: 'persona_updated' },
    eventSource: {
      async emit(type, payload) {
        if (type === 'message_swiped') swipedEvents.push(payload);
      },
    },
    substituteParams(str, u) {
      return String(str).replace(/\{\{user\}\}/gi, u || context.name1);
    },
    async saveChatConditional() {
      chatSaved += 1;
    },
  };

  const mockNativeApi = {
    user_avatar: 'default-p.png',
    async setUserAvatar(id) {
      this.user_avatar = id;
      context.name1 = context.powerUserSettings.personas[id] || context.name1;
      // Simulate SillyTavern's retriggerFirstMessageOnEmptyChat() -> createOrEditCharacter() resetting swipe_id to 0!
      context.chat[0] = {
        name: '宋仲庭',
        is_user: false,
        is_system: false,
        swipe_id: 0,
        mes: `现代主线开场，${context.name1}你好。`,
        swipes: [
          `现代主线开场，${context.name1}你好。`,
          '边防开场，{{user}}来了。',
          '大雍东宫夜雪，{{user}}立于廊下。',
        ],
        swipe_info: [{ send_date: 't0' }, { send_date: 't1' }, { send_date: 't2' }],
      };
    },
    async setPersonaLockState(state, type) {
      if (type === 'default' && !state) delete context.powerUserSettings.default_persona;
      if (type === 'chat' && state) context.chatMetadata.persona = this.user_avatar;
    },
  };

  // Simulate setBinding('chat', 'bind', 'au-palace.png') clearing 'global' first, then locking 'chat'
  await withPreservedOpeningSwipe(async () => {
    await setNativeBinding('global', null, context, mockNativeApi);
    await setNativeBinding('chat', 'au-palace.png', context, mockNativeApi);
  }, context);

  assert.equal(context.chatMetadata.persona, 'au-palace.png');
  assert.equal(context.chat[0].swipe_id, 2, '开场白页码必须保持在原本选好的第 3 个，绝不跳回第 1 个');
  assert.equal(context.chat[0].mes, '大雍东宫夜雪，沈昭宁立于廊下。', '当前开场白内的 {{user}} 已同步更新为新人设名');
  assert.deepEqual(context.chat[0].swipe_info[2]?.extra, { au: 'palace' }, '保留原 swipe_info 扩展字段');
  assert.deepEqual(swipedEvents, [0], '触发 MESSAGE_SWIPED 保持角色卡开场白联动脚本同步');
  assert.equal(chatSaved, 1);
});

test('v1.2.9 syncCurrentPersonaToChat: 开场白第0楼刷新{{user}}保住当前分支 + 已有用户发言走原生同步 + UI按钮渲染', async () => {
  // 1. UI 渲染检查：「当前」页签绑定栏右侧存在「同步到本对话」按钮
  const ui = createApp({});
  ui.setLocalUi({ tab: 'current' });
  ui.update({
    current: {
      scope: 'chat',
      persona: { id: 'p-new.png', name: '沈昭宁', description: '新人设描述' },
    },
  });
  const html = ui.current();
  assert.match(html, /data-action="sync-chat-persona"/);
  assert.match(html, /同步到本对话/);

  // 2. 空对话友好提示
  const emptyRes = await syncCurrentPersonaToChat({ chat: [] });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.reason, 'no_chat');

  // 3. 刚开卡停在第 0 楼（选了第 2 条开场白 swipe_id = 1）：确认后刷新 {{user}} 且保住 swipe_id = 1
  let savedCount = 0;
  let updatedFloor = -1;
  const openingCtx = {
    characterId: 0,
    groupId: null,
    name1: '沈昭宁',
    name2: '宋仲庭',
    user_avatar: 'p-new.png',
    powerUserSettings: {
      user_avatar: 'p-new.png',
      personas: { 'p-new.png': '沈昭宁' },
      persona_descriptions: { 'p-new.png': { description: '新人设', title: '' } },
    },
    characters: [
      {
        name: '宋仲庭',
        first_mes: '初见，{{user}}。',
        data: {
          alternate_greetings: ['长廊夜雪，{{user}}撑伞而来。', '番外，{{user}}回眸一笑。'],
        },
      },
    ],
    chat: [
      {
        name: '宋仲庭',
        is_user: false,
        is_system: false,
        swipe_id: 1,
        mes: '长廊夜雪，旧名字撑伞而来。',
        swipes: ['初见，旧名字。', '长廊夜雪，旧名字撑伞而来。', '番外，旧名字回眸一笑。'],
        extra: { display_text: '旧缓存' },
      },
    ],
    substituteParams(tpl, u, c) {
      return String(tpl).replace(/\{\{user\}\}/gi, u || '').replace(/\{\{char\}\}/gi, c || '');
    },
    updateMessageBlock(idx) {
      updatedFloor = idx;
    },
    async saveChatConditional() {
      savedCount += 1;
    },
  };

  // 用户点取消时保持原样不动
  const cancelledRes = await syncCurrentPersonaToChat(openingCtx, null, {
    confirmDialog: async () => false,
  });
  assert.equal(cancelledRes.cancelled, true);
  assert.equal(openingCtx.chat[0].mes, '长廊夜雪，旧名字撑伞而来。');

  // 用户点确认后刷新当前开场白与各分支，并保住 swipe_id = 1
  const openingRes = await syncCurrentPersonaToChat(openingCtx, null, {
    confirmDialog: async () => true,
  });
  assert.equal(openingRes.ok, true);
  assert.equal(openingRes.mode, 'opening');
  assert.equal(openingCtx.chat[0].swipe_id, 1);
  assert.equal(openingCtx.chat[0].mes, '长廊夜雪，沈昭宁撑伞而来。');
  assert.deepEqual(openingCtx.chat[0].swipes, [
    '初见，沈昭宁。',
    '长廊夜雪，沈昭宁撑伞而来。',
    '番外，沈昭宁回眸一笑。',
  ]);
  assert.equal('display_text' in openingCtx.chat[0].extra, false);
  assert.equal(updatedFloor, 0);
  assert.equal(savedCount, 1);

  // 4. 已有用户发言时优先点击原生 #sync_name_button，否则兜底执行 /persona-sync quiet=false
  const prevDoc = globalThis.document;
  try {
    let nativeBtnClicked = 0;
    globalThis.document = {
      getElementById(id) {
        if (id === 'sync_name_button') {
          return { click() { nativeBtnClicked += 1; } };
        }
        return null;
      },
    };
    const midChatCtx = {
      name1: '沈昭宁',
      user_avatar: 'p-new.png',
      powerUserSettings: { user_avatar: 'p-new.png', personas: { 'p-new.png': '沈昭宁' } },
      chat: [
        { name: '宋仲庭', is_user: false, mes: '你好。' },
        { name: '旧名字', is_user: true, mes: '我来了。' },
      ],
    };
    const btnRes = await syncCurrentPersonaToChat(midChatCtx);
    assert.equal(btnRes.ok, true);
    assert.equal(btnRes.mode, 'messages');
    assert.equal(btnRes.via, 'native_button');
    assert.equal(nativeBtnClicked, 1);

    // 无 DOM 按钮时回退 /persona-sync quiet=false
    globalThis.document = { getElementById: () => null };
    const ranCmds = [];
    midChatCtx.executeSlashCommands = async cmd => {
      ranCmds.push(cmd);
      return '';
    };
    const cmdRes = await syncCurrentPersonaToChat(midChatCtx);
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.via, 'slash_command');
    assert.deepEqual(ranCmds, ['/persona-sync quiet=false']);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('v1.2.11 syncCurrentPersonaToChat: 角色卡绑定新人设但底层 user_avatar 仍滞留旧人设时先对齐底层与 name1 再刷开场白与正则状态栏', async () => {
  const emitted = [];
  let selectedAvatar = '';
  let renderedStatusBarName = '';
  let promptShown = '';

  const driftedCtx = {
    characterId: 0,
    groupId: null,
    name1: '清砚',
    name2: '裴度',
    user_avatar: 'old-qingyan.png',
    powerUserSettings: {
      user_avatar: 'old-qingyan.png',
      personas: {
        'old-qingyan.png': '清砚',
        'new-peizhimiao.png': '裴知妙',
      },
      persona_descriptions: {
        'old-qingyan.png': { description: '旧人设', title: '', connections: [] },
        'new-peizhimiao.png': {
          description: '新人设',
          title: '娇气亲妹',
          connections: [{ type: 'character', id: '裴度.png' }],
        },
      },
    },
    characters: [
      {
        name: '裴度',
        avatar: '裴度.png',
        first_mes: '导览页',
        data: {
          alternate_greetings: ['人物：裴度、{{user}}（分支二）', '人物：裴度、{{user}}（分支三）'],
        },
      },
    ],
    chat: [
      {
        name: '裴度',
        is_user: false,
        is_system: false,
        swipe_id: 2,
        mes: '人物：裴度、清砚（分支三）',
        swipes: ['导览页', '人物：裴度、清砚（分支二）', '人物：裴度、清砚（分支三）'],
        extra: {},
      },
    ],
    setUserAvatar(id) {
      selectedAvatar = id;
      this.user_avatar = id;
      this.powerUserSettings.user_avatar = id;
      this.name1 = this.powerUserSettings.personas[id];
    },
    setUserName(val) {
      this.name1 = val;
    },
    substituteParams(tpl, u, c) {
      return String(tpl).replace(/\{\{user\}\}/gi, u || this.name1).replace(/\{\{char\}\}/gi, c || this.name2);
    },
    updateMessageBlock(_idx, msg) {
      // 模拟卡片正则 05A 在渲染期间读取酒馆实时 name1
      renderedStatusBarName = this.substituteParams('PERSPECTIVE // 02 | {{user}}', undefined, msg.name);
    },
    eventTypes: {
      MESSAGE_UPDATED: 'message_updated',
      CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    },
    eventSource: {
      async emit(ev, payload) {
        emitted.push([ev, payload]);
      },
    },
    async saveChatConditional() {},
  };

  // 即使不显式传 personaId，也应优先识别角色卡绑定的「裴知妙」，而不是滞留在底层的「清砚」
  const res = await syncCurrentPersonaToChat(driftedCtx, null, {
    confirmDialog: async (_title, _html, plain) => {
      promptShown = plain;
      return true;
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.name, '裴知妙');
  assert.match(promptShown, /裴知妙/, '确认弹窗必须展示当前生效绑定人设名「裴知妙」而非旧的「清砚」');
  assert.equal(selectedAvatar, 'new-peizhimiao.png', '确认后必须先把酒馆底层 user_avatar 切到绑定人设');
  assert.equal(driftedCtx.name1, '裴知妙', '确认后酒馆实时 name1 必须同步为「裴知妙」');
  assert.equal(driftedCtx.chat[0].swipe_id, 2, '必须保住当前选中的开场白分支');
  assert.equal(driftedCtx.chat[0].mes, '人物：裴度、裴知妙（分支三）');
  assert.equal(renderedStatusBarName, 'PERSPECTIVE // 02 | 裴知妙', '卡片状态栏正则必须以新人设名重绘');
  assert.deepEqual(emitted, [
    ['message_updated', 0],
    ['character_message_rendered', 0],
  ]);
});

test('uploadNativeAvatar v1.2.13: materializes IndexedDB-like Blob into fresh File, strips Content-Type header, and surfaces server error detail', async () => {
  const prevFetch = globalThis.fetch;
  const prevDoc = globalThis.document;
  try {
    const captured = [];
    globalThis.document = { querySelectorAll: () => [], querySelector: () => null };
    globalThis.fetch = async (url, options = {}) => {
      if (String(url).startsWith('/api/avatars/upload')) {
        captured.push({ url, headers: options.headers, body: options.body });
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ path: 'persona-ios.png' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    // 1) 模拟 iOS IndexedDB 返回的无类型 JPEG 句柄 + 旧版忽略 omitContentType 的 getRequestHeaders
    const jpegMagic = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const idbLikeBlob = {
      type: '',
      async arrayBuffer() {
        return jpegMagic.buffer.slice(0);
      },
    };
    const context = {
      user_avatar: 'persona-ios.png',
      powerUserSettings: {
        user_avatar: 'persona-ios.png',
        personas: { 'persona-ios.png': '测试主控' },
        persona_descriptions: { 'persona-ios.png': { description: '测试' } },
      },
      // 模拟旧版酒馆忽略 omitContentType 仍返回 Content-Type: application/json
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok-123' }),
      eventSource: { emit() {} },
    };

    const res = await uploadNativeAvatar(idbLikeBlob, {
      resizePrompt: false,
      overwriteName: 'persona-ios.png',
      createPersona: false,
      context,
    });
    assert.equal(res.avatarId, 'persona-ios.png');
    assert.equal(captured.length, 1);
    assert.equal('Content-Type' in captured[0].headers, false, '必须强行剥离 Content-Type 让浏览器自动生成 multipart boundary');
    assert.equal(captured[0].headers['X-CSRF-Token'], 'tok-123');
    const sentAvatar = captured[0].body.get('avatar');
    assert.equal(sentAvatar.name, 'avatar.jpg', '按 JPEG 魔数应封为干净 ASCII 文件名 avatar.jpg');
    assert.equal(sentAvatar.type, 'image/jpeg');

    // 2) 空字节损坏的 IndexedDB Blob 应立即报错提示重新导入，不得发空请求
    await assert.rejects(
      () => uploadNativeAvatar({ arrayBuffer: async () => new ArrayBuffer(0) }, { resizePrompt: false, overwriteName: 'persona-ios.png', createPersona: false, context }),
      /图片内容为空/,
    );

    // 3) 后端报错时应带出 HTTP 状态码与服务端正文详情
    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => '<html><body><pre>MulterError: Unexpected end of form</pre></body></html>',
    });
    await assert.rejects(
      () => uploadNativeAvatar(idbLikeBlob, { resizePrompt: false, overwriteName: 'persona-ios.png', createPersona: false, context }),
      /HTTP 500 Internal Server Error.*Unexpected end of form/,
    );
  } finally {
    clearPersonaAvatarCacheBustForTest();
    clearLocalPersonaModificationsForTest();
    globalThis.fetch = prevFetch;
    globalThis.document = prevDoc;
  }
});

test('gallery view v1.2.14: renders rename pencil button, inline rename form, and selected-bar rename action', () => {
  const ui = createApp({});
  ui.setLocalUi({ tab: 'gallery', gallerySheet: 'avatars', selectedAssetId: 'asset-long', editingPersonaId: 'p1.png' });
  ui.update({
    personas: [{ id: 'p1.png', name: '林以青', description: '主角', avatarRef: '/User Avatars/p1.png' }],
    current: { scope: 'global', persona: { id: 'p1.png', name: '林以青', description: '主角', avatarRef: '/User Avatars/p1.png' } },
    state: {
      gallery: [
        { id: 'asset-long', name: 'com.xingin.xhs_202611116002305.jpg', kind: 'avatar', remoteUrl: '/user/images/ytps-xhs.jpg' },
      ],
      nativeGallery: [],
    },
  });
  const html = ui.gallery();
  assert.match(html, /data-action="start-rename-asset"/, '图库卡片和顶部已选条应提供给图片改名入口');
  assert.match(html, /ytps-asset-name-row/, '图片标题应放在可裁剪省略的标题行容器内');

  ui.state.renamingAssetId = 'asset-long';
  ui.state.renamingAssetDraft = '林以青古风白衣';
  const editingHtml = ui.gallery();
  assert.match(editingHtml, /ytps-asset-rename-input/, '进入改名状态后应渲染内联改名输入框');
  assert.match(editingHtml, /data-action="save-rename-asset"/, '应提供保存改名按钮');
});

test('v1.2.18 deleteNativePersona & deleteNativePersonasBatch bypass /persona-delete slash command and delete cleanly', async () => {
  const prevFetch = globalThis.fetch;
  clearLocalPersonaModificationsForTest();
  const deleteApiCalls = [];
  let slashCalls = 0;
  let confirmCalls = 0;
  let confirmAnswer = true;
  let selectedAvatar = 'a.png';
  let saves = 0;

  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/api/avatars/get')) {
      return { ok: true, json: async () => ['a.png', 'b.png', 'c.png'] };
    }
    if (String(url).includes('/api/avatars/delete')) {
      const payload = JSON.parse(init?.body || '{}');
      deleteApiCalls.push(payload.avatar);
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  try {
    const context = {
      user_avatar: selectedAvatar,
      chatMetadata: {},
      getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok' }),
      powerUserSettings: {
        default_persona: 'b.png',
        personas: {
          'a.png': '陈令仪',
          'b.png': '霍令仪',
          'c.png': '裴知妙',
          'd-orphan.png': '残留无图人设',
        },
        persona_descriptions: {
          'a.png': { description: 'A简介', title: '' },
          'b.png': { description: 'B简介', title: '' },
          'c.png': { description: 'C简介', title: '' },
          'd-orphan.png': { description: 'D简介', title: '' },
        },
      },
      Popup: {
        show: {
          confirm: async () => {
            confirmCalls += 1;
            return confirmAnswer;
          },
        },
      },
      executeSlashCommands: async () => {
        slashCalls += 1;
        throw new Error('SlashCommandParserError: Unknown command "/persona-delete"');
      },
      saveSettingsDebounced() { saves += 1; },
      saveMetadata() {},
      eventSource: { emit() {} },
    };
    const api = {
      get user_avatar() { return selectedAvatar; },
      setUserAvatar(id) {
        selectedAvatar = id;
        context.user_avatar = id;
      },
      getUserAvatars() {},
    };

    // 1) 单删：绝不调用 /persona-delete 斜杠命令，直接走 /api/avatars/delete + 记录清理
    const okSingle = await deleteNativePersona('b.png', context, api);
    assert.equal(okSingle, true);
    assert.equal(slashCalls, 0, '严禁调用可能不存在的 /persona-delete 斜杠命令');
    assert.deepEqual(deleteApiCalls, ['b.png']);
    assert.equal('b.png' in context.powerUserSettings.personas, false);
    assert.equal(context.powerUserSettings.default_persona, null);
    assert.equal(selectedAvatar, 'a.png', '删除非当前人设不得切换当前使用中的人设');

    // 2) 批量多选删除：只弹一次确认、同时清理正常图与无原图残留，删到当前人设自动安全切回剩余人设 c.png
    const prevConfirmCount = confirmCalls;
    const batchRes = await deleteNativePersonasBatch(['a.png', 'd-orphan.png'], { context, api });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.cancelled, false);
    assert.equal(confirmCalls, prevConfirmCount + 1, '批量删除应仅弹一次汇总确认');
    assert.equal(slashCalls, 0);
    assert.deepEqual(deleteApiCalls, ['b.png', 'a.png'], '无原图残留项不重复发无意义的删除图片请求');
    assert.deepEqual(Object.keys(context.powerUserSettings.personas), ['c.png']);
    assert.equal(selectedAvatar, 'c.png', '批量删除包含当前人设时应无缝切换至剩余人设');
    assert.ok(saves >= 2);
  } finally {
    clearLocalPersonaModificationsForTest();
    globalThis.fetch = prevFetch;
  }
});

test('v1.2.18 library toolbar polish, batch delete/move-group UI, and mobile gallery selection height fix', () => {
  const ui = createApp({});
  ui.setLocalUi({ tab: 'library' });
  ui.update({
    personas: [
      { id: 'p1.png', name: '裴知妙', title: '女主', description: '简介1', isCurrent: true },
      { id: 'p2.png', name: '陈令仪', title: '配角', description: '简介2', isCurrent: false },
    ],
    state: {
      personaGroups: [{ id: 'grp_ancient', name: '古风' }],
      personaMeta: {},
    },
  });

  const normalHtml = ui.library();
  assert.match(normalHtml, /placeholder="搜索"/, '搜索框占位精简为「搜索」');
  assert.match(normalHtml, /data-action="toggle-library-batch"[^>]*>.*批量<\/button>/, '工具栏提供简洁「批量」按钮');
  assert.doesNotMatch(normalHtml, /ytps-batch-bar/, '未开启批量模式时不占视线渲染批量条');

  ui.state.libraryBatchMode = true;
  ui.state.librarySelectedIds = ['p2.png'];
  const batchHtml = ui.library();
  assert.match(batchHtml, /ytps-batch-bar/, '开启批量模式后渲染批量操作条');
  assert.match(batchHtml, /已选 1 项/);
  assert.match(batchHtml, /data-field="batchMoveGroup"/, '批量条包含批量移入分组下拉框');
  assert.match(batchHtml, /data-action="batch-delete-personas"[^>]*>.*删除 \(1\)<\/button>/, '批量条包含带数量的一键删除按钮');
  assert.match(batchHtml, /ytps-batch-check is-checked/, '已勾选人设卡渲染选中态勾选框');

  const cssPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../style.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.match(
    css,
    /\.ytps-gallery-selection\s*\{\s*flex-direction:column;\s*align-items:stretch;\s*\}\s*\r?\n\s*\.ytps-gallery-selection-head\s*\{\s*flex:0 0 auto;\s*width:100%;\s*\}/,
    '手机端必须重置 .ytps-gallery-selection-head 的 flex-basis，防止纵排时撑出 180px 空壳高度',
  );
});

test('v1.2.29 selectNativePersona and syncActivePersonaUserName always keep persona_description_lorebook synced', async () => {
  const context = {
    name1: '阿砚',
    user_avatar: 'p-lore.png',
    powerUserSettings: {
      user_avatar: 'p-lore.png',
      persona_description: '',
      persona_description_lorebook: '',
      persona_description_position: 0,
      persona_description_depth: 4,
      persona_description_role: 0,
      personas: {
        'p-lore.png': '阿砚',
        'p-plain.png': '路人',
      },
      persona_descriptions: {
        'p-lore.png': {
          description: '写在世界书里的主角',
          lorebook: '我的U人设设定书',
          position: 2,
          depth: 3,
          role: 1,
        },
        'p-plain.png': {
          description: '普通人设',
          lorebook: '',
          position: 0,
          depth: 4,
          role: 0,
        },
      },
    },
    setUserName(next) {
      this.name1 = next;
    },
  };

  // 1) 同头像切人设时原生 setUserAvatar 会提前 return 不跑 selectCurrentPersona：人设馆必须主动把 persona_description_lorebook 同步到位
  const api = {
    user_avatar: 'p-lore.png',
    setUserAvatar(nextId) {
      if (this.user_avatar === nextId) return;
      this.user_avatar = nextId;
      context.user_avatar = nextId;
      context.powerUserSettings.user_avatar = nextId;
    },
  };
  await selectNativePersona('p-lore.png', context, api);
  assert.equal(context.powerUserSettings.persona_description_lorebook, '我的U人设设定书');
  assert.equal(context.powerUserSettings.persona_description, '写在世界书里的主角');
  assert.equal(context.powerUserSettings.persona_description_position, 2);
  assert.equal(context.powerUserSettings.persona_description_depth, 3);
  assert.equal(context.powerUserSettings.persona_description_role, 1);

  // 2) 切到未绑定世界书的人设时，必须清空旧的 persona_description_lorebook，绝不串书
  await selectNativePersona('p-plain.png', context, api);
  assert.equal(context.powerUserSettings.persona_description_lorebook, '');
  assert.equal(context.powerUserSettings.persona_description, '普通人设');

  // 3) 切回带世界书的人设，即使外部把 persona_description_lorebook 漂移清空，syncActivePersonaUserName 也能即时自愈
  api.user_avatar = 'p-lore.png';
  context.user_avatar = 'p-lore.png';
  context.powerUserSettings.user_avatar = 'p-lore.png';
  context.powerUserSettings.persona_description_lorebook = '';
  const synced = await syncActivePersonaUserName(context, api);
  assert.equal(synced, true);
  assert.equal(context.powerUserSettings.persona_description_lorebook, '我的U人设设定书');
  assert.equal(syncActivePersonaRuntimeFields(context, api, 'p-lore.png'), false, '已同步一致时应幂等返回 false');
});



