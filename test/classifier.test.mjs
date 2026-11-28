import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_JUDGE_QUESTION,
  buildJudgePrompt,
  fragmentKey,
  judgeCacheHit,
  parseJudgeAnswer,
} from '../src/classifier.js';

test('buildJudgePrompt：带上问题、片段与只输出 YES/NO 的约束', () => {
  const p = buildJudgePrompt({ recent: '他握紧刀柄', question: '是不是战斗场景？' });
  assert.match(p, /<st_purge_judge>/);
  assert.match(p, /是不是战斗场景？/);
  assert.match(p, /他握紧刀柄/);
  assert.match(p, /只输出一个词/);
  assert.match(p, /<\/st_purge_judge>$/m);
});

test('buildJudgePrompt：不传问题就用默认问题', () => {
  const p = buildJudgePrompt({ recent: 'x' });
  assert.match(p, new RegExp(DEFAULT_JUDGE_QUESTION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('parseJudgeAnswer：YES / NO 的常见写法', () => {
  for (const text of ['YES', 'yes', 'Yes.', '**YES**', '答案：YES', 'YES，因为他在拔剑']) {
    assert.equal(parseJudgeAnswer(text), true, text);
  }
  for (const text of ['NO', 'no.', '答案：NO', 'NO，只是普通对话']) {
    assert.equal(parseJudgeAnswer(text), false, text);
  }
});

test('parseJudgeAnswer：中文是/否', () => {
  assert.equal(parseJudgeAnswer('是'), true);
  assert.equal(parseJudgeAnswer('不是'), false);
  assert.equal(parseJudgeAnswer('否'), false);
});

test('parseJudgeAnswer：无法判断返回 null（不能当命中）', () => {
  assert.equal(parseJudgeAnswer(''), null);
  assert.equal(parseJudgeAnswer('   '), null);
  assert.equal(parseJudgeAnswer('我无法判断'), null);
  assert.equal(parseJudgeAnswer('YES 又 NO'), null);
});

test('judgeCacheHit：同一轮同一片段才算命中', () => {
  const cache = { turn: 4, key: 'ab12cd34', active: true };
  assert.equal(judgeCacheHit(cache, { turn: 4, key: 'ab12cd34' }), true);
  assert.equal(judgeCacheHit(cache, { turn: 5, key: 'ab12cd34' }), false);
  assert.equal(judgeCacheHit(cache, { turn: 4, key: 'ffffffff' }), false);
  assert.equal(judgeCacheHit({ turn: 4, key: 'ab12cd34', active: null }, { turn: 4, key: 'ab12cd34' }), false);
  assert.equal(judgeCacheHit(null, { turn: 1, key: 'x' }), false);
});

test('fragmentKey：同文本同值、不同文本不同值、固定 8 位', () => {
  const a = fragmentKey('他握紧了刀柄');
  assert.equal(a, fragmentKey('他握紧了刀柄'));
  assert.notEqual(a, fragmentKey('他握紧了刀柄 '));
  assert.match(a, /^[0-9a-f]{8}$/);
});
