import test from 'node:test';
import assert from 'node:assert/strict';

import { BADGE_OFF, BADGE_ON, badgeFor, badgeMeta, readBadge } from '../src/badge.js';

test('注入时显示门控 ✅', () => {
    const v = badgeFor({ active: true, reason: 'triggered' });
    assert.equal(v.active, true);
    assert.equal(v.text, BADGE_ON);
    assert.match(v.cls, /sg-badge-on/);
});

test('没触发显示门控 ❎', () => {
    const v = badgeFor({ active: false, reason: 'idle' });
    assert.equal(v.active, false);
    assert.equal(v.text, BADGE_OFF);
    assert.match(v.cls, /sg-badge-off/);
});

test('徽标文案不随 reason 变化，只有悬浮提示变', () => {
    const a = badgeFor({ active: true, reason: 'judged' });
    const b = badgeFor({ active: true, reason: 'sticky' });
    assert.equal(a.text, b.text);
    assert.notEqual(a.title, b.title);
});

test('未知或缺失的 reason 也有兜底提示', () => {
    assert.ok(badgeFor({ active: true, reason: 'whatever' }).title.length > 0);
    assert.ok(badgeFor(undefined).title.length > 0);
    assert.equal(badgeFor(null).active, false);
});

test('badgeMeta 只收布尔与字符串，写进消息不夹带别的字段', () => {
    assert.deepEqual(badgeMeta({ active: 1, reason: 'idle', extra: 'x' }), { active: true, reason: 'idle' });
    assert.deepEqual(badgeMeta({}), { active: false, reason: '' });
});

test('readBadge 读不到或格式不对就返回 null', () => {
    assert.equal(readBadge({}), null);
    assert.equal(readBadge({ extra: {} }), null);
    assert.equal(readBadge(null), null);
    assert.equal(readBadge({ extra: { st_scene_gate: 'on' } }), null);
});

test('存进去再读回来，状态不变', () => {
    const meta = badgeMeta({ active: true, reason: 'manual-on' });
    const message = { extra: { st_scene_gate: meta } };
    assert.deepEqual(readBadge(message), { active: true, reason: 'manual-on' });
    assert.match(badgeFor(readBadge(message)).cls, /sg-badge-on/);
});
