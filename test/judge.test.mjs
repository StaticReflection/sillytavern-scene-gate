import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveActivation } from '../src/conditions.js';

const msgs = (...texts) => texts.map((t, i) => ({ is_user: i % 2 === 0, mes: t }));

const base = { enabled: true, mode: 'auto', triggers: '拔剑', window: 2, sticky: 2 };

test('judged：关键词没命中、模型说是 → 激活，reason 为 judged', () => {
  const r = resolveActivation(base, { messages: msgs('今天好冷', '她走过来'), state: {}, judged: true });
  assert.equal(r.active, true);
  assert.equal(r.reason, 'judged');
  assert.equal(r.state.untilTurn, 2 + 2);
  assert.equal(r.state.lastJudgeTurn, 2);
});

test('judged：模型说否 → 不激活', () => {
  const r = resolveActivation(base, { messages: msgs('今天好冷', '她走过来'), state: {}, judged: false });
  assert.equal(r.active, false);
  assert.equal(r.reason, 'idle');
});

test('judged：null（判定失败/未判定）当作否，不会意外常驻', () => {
  const r = resolveActivation(base, { messages: msgs('今天好冷'), state: {}, judged: null });
  assert.equal(r.active, false);
  assert.equal(r.reason, 'idle');
  assert.equal(r.state.untilTurn, 0);
});

test('judged：关键词已经命中就不再看模型结论', () => {
  const r = resolveActivation(base, { messages: msgs('他拔剑出鞘'), state: {}, judged: false });
  assert.equal(r.active, true);
  assert.equal(r.reason, 'triggered');
});

test('judged：模型命中同样进入粘滞，下一轮仍然生效', () => {
  const first = resolveActivation(base, { messages: msgs('a', 'b'), state: {}, judged: true });
  const second = resolveActivation(base, {
    messages: msgs('a', 'b', 'c'),
    state: first.state,
    judged: false,
  });
  assert.equal(second.active, true);
  assert.equal(second.reason, 'sticky');
});

test('judged 不影响手动模式', () => {
  const off = resolveActivation({ ...base, mode: 'never' }, { messages: msgs('拔剑'), state: {}, judged: true });
  assert.equal(off.active, false);
  assert.equal(off.reason, 'manual-off');
  const on = resolveActivation({ ...base, mode: 'always' }, { messages: msgs('无关'), state: {}, judged: false });
  assert.equal(on.active, true);
  assert.equal(on.reason, 'manual-on');
});
