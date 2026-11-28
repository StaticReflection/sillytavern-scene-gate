import assert from 'node:assert/strict';
import test from 'node:test';

import {
  compileTriggers,
  describeActivation,
  judgeSlice,
  matchesTrigger,
  resolveActivation,
  tailText,
  turnOf,
} from '../src/conditions.js';

const msgs = (...texts) => texts.map((t, i) => ({ is_user: i % 2 === 0, mes: t }));

test('compileTriggers：多行、注释、空行', () => {
  const c = compileTriggers('# 注释\n拔剑|追击\n\n雨中');
  assert.equal(c.count, 2);
  assert.equal(c.errors.length, 0);
  assert.equal(matchesTrigger(c, '他拔剑追了上去'), true);
  assert.equal(matchesTrigger(c, '今天天气不错'), false);
});

test('compileTriggers：非法正则退化成字面匹配并记录错误', () => {
  const c = compileTriggers('a(b\n正常|词');
  assert.equal(c.errors.length, 1);
  assert.equal(c.count, 2);
  assert.equal(matchesTrigger(c, 'x a(b y'), true, '字面回退应命中');
});

test('compileTriggers：没配触发词时不触发', () => {
  const c = compileTriggers('   \n# 只有注释\n');
  assert.equal(c.count, 0);
  assert.equal(matchesTrigger(c, '任何文本'), false);
});

test('tailText：只看窗口内的消息', () => {
  const chat = msgs('一', '二', '三', '四', '五');
  assert.equal(tailText(chat, 2), '四\n五');
  assert.equal(tailText(chat, 99), '一\n二\n三\n四\n五');
  assert.equal(tailText([], 3), '');
});

test('resolveActivation：命中即激活，并按粘滞延长', () => {
  const block = { enabled: true, mode: 'auto', triggers: '拔剑', window: 3, sticky: 2 };
  const hit = resolveActivation(block, { messages: msgs('他拔剑出鞘', '继续'), state: {} });
  assert.equal(hit.active, true);
  assert.equal(hit.reason, 'triggered');
  assert.equal(hit.state.untilTurn, 4); // turn=2 + sticky 2

  // 后面几轮没有触发词，但仍在粘滞期内
  const warm = resolveActivation(block, { messages: msgs('他拔剑出鞘', '继续', 'a', 'b'), state: hit.state });
  assert.equal(warm.active, true);
  assert.equal(warm.reason, 'sticky');

  // 粘滞用尽后自动失效
  const cold = resolveActivation(block, { messages: [...msgs('他拔剑出鞘', '继续', 'a', 'b', 'c', 'd', 'e')], state: hit.state });
  assert.equal(cold.active, false);
  assert.equal(cold.reason, 'idle');
});

test('resolveActivation：sticky=0 时只有命中那一轮生效', () => {
  // window 只覆盖当前一轮，否则上一轮的触发词还在窗口里，会一直命中
  const block = { enabled: true, mode: 'auto', triggers: '拔剑', window: 1, sticky: 0 };
  const hit = resolveActivation(block, { messages: msgs('拔剑'), state: {} });
  assert.equal(hit.active, true);
  const next = resolveActivation(block, { messages: msgs('拔剑', '换了话题'), state: hit.state });
  assert.equal(next.active, false, '粘滞为 0，下一轮就该退出');
});

test('resolveActivation：手动模式覆盖触发词', () => {
  const off = resolveActivation({ enabled: true, mode: 'never', triggers: '拔剑', sticky: 3 },
    { messages: msgs('拔剑'), state: { untilTurn: 99 } });
  assert.equal(off.active, false);
  assert.equal(off.reason, 'manual-off');
  assert.equal(off.state.untilTurn, 0, '强制关闭时清空粘滞');

  const on = resolveActivation({ enabled: true, mode: 'always', triggers: '', sticky: 0 },
    { messages: msgs('无关内容'), state: {} });
  assert.equal(on.active, true);
  assert.equal(on.reason, 'manual-on');
});

test('resolveActivation：总开关关闭时一律不激活', () => {
  const r = resolveActivation({ enabled: false, mode: 'always', triggers: '拔剑' }, { messages: msgs('拔剑'), state: {} });
  assert.equal(r.active, false);
  assert.equal(r.reason, 'disabled');
});

test('resolveActivation：删楼导致 turn 回退时不会卡在激活态', () => {
  const block = { enabled: true, mode: 'auto', triggers: '拔剑', sticky: 2, window: 5 };
  const hit = resolveActivation(block, { messages: msgs('拔剑', 'a', 'b', 'c'), state: {} });
  assert.equal(hit.state.untilTurn, 6);
  const shrunk = resolveActivation(block, { messages: msgs('无关'), state: hit.state });
  assert.equal(shrunk.active, false, '消息被删后 turn 变小，粘滞终点要夹住');
});

test('describeActivation：给面板的中文标签', () => {
  assert.equal(describeActivation({ reason: 'triggered' }), '已触发');
  assert.equal(describeActivation({ reason: 'sticky' }), '粘滞中');
  assert.equal(describeActivation({ reason: 'idle' }), '未触发');
  assert.equal(describeActivation({ reason: 'manual-on' }), '手动开启');
  assert.equal(describeActivation({ reason: 'manual-off' }), '手动关闭');
  assert.equal(describeActivation({ reason: 'disabled' }), '未启用');
});

test('turnOf：用聊天长度当单调时钟', () => {
  assert.equal(turnOf(msgs('a', 'b')), 2);
  assert.equal(turnOf(null), 0);
});

test('judgeSlice 去掉末尾用户消息，让判定跨轮复用', () => {
  const afterReply = [
    { is_user: true, mes: '别过来' },
    { is_user: false, mes: '他把剑横在门框上。' },
  ];
  const atAssembly = [
    { is_user: true, mes: '别过来' },
    { is_user: false, mes: '他把剑横在门框上。' },
    { is_user: true, mes: '我偏要过来' },
  ];
  assert.equal(judgeSlice(afterReply, 4), judgeSlice(atAssembly, 4));
  assert.ok(judgeSlice(atAssembly, 4).includes('剑'));
});

test('judgeSlice 末尾连续多条用户消息也一并裁掉', () => {
  const messages = [
    { is_user: false, mes: 'A' },
    { is_user: true, mes: 'B' },
    { is_user: true, mes: 'C' },
  ];
  assert.equal(judgeSlice(messages, 5), 'A');
});
