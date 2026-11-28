import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULTS,
  condBody,
  excludedAvatarList,
  normalizeSettings,
  scopeAllows,
  stripOwnBlock,
} from '../src/settings.js';
import { DEFAULT_COND_TEXT } from '../src/prompts.js';

test('normalizeSettings：空输入回到默认值', () => {
  const s = normalizeSettings(undefined);
  assert.equal(s.enabled, false);
  assert.equal(s.mode, 'auto');
  assert.equal(s.window, 3);
  assert.equal(s.sticky, 2);
  assert.equal(s.judgeEnabled, false);
  assert.equal(s.judgeQuestion.length > 0, true);
});

test('normalizeSettings：越界与非法枚举被夹住', () => {
  const s = normalizeSettings({ window: 999, sticky: -5, mode: 'whatever', position: 'nope', depth: 42 });
  assert.equal(s.window, 20);
  assert.equal(s.sticky, 0);
  assert.equal(s.mode, DEFAULTS.mode);
  assert.equal(s.position, DEFAULTS.position);
  assert.equal(s.depth, 10);
});

test('normalizeSettings：judgeQuestion 空白回退到默认问题', () => {
  assert.equal(
    normalizeSettings({ judgeQuestion: '   ' }).judgeQuestion,
    normalizeSettings({}).judgeQuestion,
  );
});

test('stripOwnBlock：剥掉自己的块，别的内容保留', () => {
  const text = `前面\n<st_scene_cond>\n细则\n</st_scene_cond>\n后面`;
  assert.equal(stripOwnBlock(text), '前面\n\n后面');
});

test('condBody：自定义优先，空白回退内置', () => {
  assert.equal(condBody({ text: '' }), DEFAULT_COND_TEXT);
  assert.equal(condBody({ text: '  ' }), DEFAULT_COND_TEXT);
  assert.equal(condBody({ text: '自定义细则' }), '自定义细则');
});

test('condBody：内置文本自带开闭标记且写明退出条件', () => {
  assert.match(DEFAULT_COND_TEXT, /^<st_scene_cond/);
  assert.match(DEFAULT_COND_TEXT, /<\/st_scene_cond>$/);
  assert.match(DEFAULT_COND_TEXT, /不设定 \{\{char\}\} 的战意/);
  assert.match(DEFAULT_COND_TEXT, /退出条件/);
});

test('excludedAvatarList / scopeAllows：排除与群聊', () => {
  const s = normalizeSettings({ enabled: true, excludeAvatars: ' A.png, b.png ,, ' });
  assert.deepEqual(excludedAvatarList(s), ['a.png', 'b.png']);
  assert.equal(scopeAllows(s, { avatar: 'A.png' }).allowed, false);
  assert.equal(scopeAllows(s, { avatar: 'c.png' }).allowed, true);
  assert.equal(scopeAllows(normalizeSettings({ enabled: false }), {}).reason, 'disabled');
  assert.equal(scopeAllows(normalizeSettings({ enabled: true, disableInGroups: true }), { isGroup: true }).reason, 'group');
});
