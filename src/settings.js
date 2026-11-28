/**
 * 设置模型：默认值 + 归一化。纯逻辑，可 Node 测试。
 */

import { DEFAULT_JUDGE_QUESTION } from './classifier.js';
import { DEFAULT_COND_TEXT } from './prompts.js';

export const MODES = Object.freeze(['auto', 'always', 'never']);
export const POSITIONS = Object.freeze(['system', 'in_chat', 'both']);

export const DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'auto',
  triggers: '',
  window: 3,
  sticky: 2,
  text: '',
  // 模型判定：关键词没命中时多跑一次轻量调用
  judgeEnabled: false,
  judgeQuestion: DEFAULT_JUDGE_QUESTION,
  judgeWindow: 8,
  // 注入
  position: 'system',
  depth: 1,
  // 作用域
  excludeAvatars: '',
  disableInGroups: false,
  previewOnly: false,
  // 头像下的小徽标：这一楼有没有注入细则
  badgeEnabled: true,
  debug: false,
});

function str(value) {
  return typeof value === 'string' ? value : '';
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: src.enabled === true,
    mode: MODES.includes(src.mode) ? src.mode : DEFAULTS.mode,
    triggers: str(src.triggers),
    window: clampInt(src.window, 1, 20, DEFAULTS.window),
    sticky: clampInt(src.sticky, 0, 20, DEFAULTS.sticky),
    text: str(src.text),
    judgeEnabled: src.judgeEnabled === true,
    judgeQuestion: str(src.judgeQuestion).trim() || DEFAULT_JUDGE_QUESTION,
    judgeWindow: clampInt(src.judgeWindow, 2, 20, DEFAULTS.judgeWindow),
    position: POSITIONS.includes(src.position) ? src.position : DEFAULTS.position,
    depth: clampInt(src.depth, 0, 10, DEFAULTS.depth),
    excludeAvatars: str(src.excludeAvatars),
    disableInGroups: src.disableInGroups === true,
    previewOnly: src.previewOnly === true,
    debug: src.debug === true,
  };
}

/** 从一段文本里剥掉自己留下的块，防止重复注入。 */
export function stripOwnBlock(text) {
  const s = String(text || '');
  return s
    .replace(/<st_scene_cond[\s\S]*?<\/st_scene_cond>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 条件块正文：自定义优先，空则内置。 */
export function condBody(settings) {
  const s = normalizeSettings(settings);
  return stripOwnBlock(s.text) || DEFAULT_COND_TEXT;
}

/** 目录里排除的角色（avatar 文件名，逗号分隔）。 */
export function excludedAvatarList(settings) {
  return normalizeSettings(settings).excludeAvatars
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
}

export function scopeAllows(settings, { avatar = '', isGroup = false } = {}) {
  const s = normalizeSettings(settings);
  if (!s.enabled) return { allowed: false, reason: 'disabled' };
  if (s.disableInGroups && isGroup) return { allowed: false, reason: 'group' };
  const list = excludedAvatarList(s);
  if (avatar && list.includes(String(avatar).toLowerCase())) return { allowed: false, reason: 'excluded-character' };
  return { allowed: true, reason: 'ok' };
}
