/**
 * 楼层徽标：在角色头像下面标出这一楼有没有注入场景细则。
 *
 * 纯逻辑，可 Node 测试。DOM 部分在 index.js，这里只管「该显示什么」。
 */

export const BADGE_CLASS = 'sg-badge';
export const BADGE_KEY = 'st_scene_gate';

export const BADGE_ON = '门控 ✅';
export const BADGE_OFF = '门控 ❎';

const REASON_TEXT = Object.freeze({
  triggered: '本轮命中触发词，细则已注入',
  judged: '本轮模型判定为是，细则已注入',
  sticky: '命中后的粘滞轮，细则仍在使用',
  'manual-on': '手动开启，细则已注入',
  'manual-off': '手动关闭，本轮不注入',
  idle: '本轮未触发，细则没有进上下文',
  disabled: '扩展未启用，本轮不注入',
});

/**
 * @param {{active?: boolean, reason?: string}|null|undefined} activation
 * @returns {{active: boolean, text: string, title: string, cls: string}}
 */
export function badgeFor(activation) {
    const active = Boolean(activation?.active);
    const reason = typeof activation?.reason === 'string' ? activation.reason : '';
    const fallback = active ? '本轮注入了场景细则' : '本轮没有注入场景细则';
    return {
        active,
        text: active ? BADGE_ON : BADGE_OFF,
        title: REASON_TEXT[reason] || fallback,
        cls: `${BADGE_CLASS} ${active ? 'sg-badge-on' : 'sg-badge-off'}`,
    };
}

/**
 * 消息上要存的元数据；写进 message.extra，重开对话还在。
 * @param {{active?: boolean, reason?: string}|null|undefined} activation
 */
export function badgeMeta(activation) {
    return {
        active: Boolean(activation?.active),
        reason: typeof activation?.reason === 'string' ? activation.reason : '',
    };
}

/**
 * 从消息对象里读回徽标状态，读不到返回 null（这一楼不是本扩展生成的）。
 * @param {{extra?: Record<string, unknown}}|null|undefined} message
 */
export function readBadge(message) {
    const raw = message?.extra?.[BADGE_KEY];
    if (!raw || typeof raw !== 'object') return null;
    return badgeMeta(raw);
}
