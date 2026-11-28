/**
 * 模型判定（可选的第二通道）：关键词不够用时，多跑一次轻量调用问"现在是不是这个场景"。
 *
 * 设计约束：
 *   - 只在**关键词没命中**时调用，命中就不花钱；
 *   - 每条消息最多判一次，结果按轮缓存（同一条消息不重复判）；
 *   - 判定失败/超时一律当"否"——宁可不注入，也不要因为探测把自己搞成常驻；
 *   - 判定只读最近几条消息，不写回聊天记录。
 */

export const JUDGE_OPEN = '<st_purge_judge>';
export const JUDGE_CLOSE = '</st_purge_judge>';

/** 默认问题：改成你自己场景的描述，判定会明显更准。 */
export const DEFAULT_JUDGE_QUESTION =
  '最近这几轮是否处于战斗、追逐或危险对峙这类高强度场景，或明确朝这个方向发展（不只是玩笑或比喻）？';

export function buildJudgePrompt({ recent = '', question = DEFAULT_JUDGE_QUESTION } = {}) {
  return `${JUDGE_OPEN}
你是场景分类器，只做一件事：判断给定对话片段的场景类型。不写正文，不给建议，不评价内容。

判定问题：${question}

规则：
- 只要证据不足、模糊、或只是日常寒暄，就答 NO。
- 只输出一个词：YES 或 NO。
${JUDGE_CLOSE}

对话片段：
${recent}`;
}

/**
 * 解析判定结果。
 * 容忍 "YES." / "答案：YES" / "是" / "**NO**"，也容忍前后带解释的长回答（取第一处明确信号）。
 * 无法判断返回 null，调用方按"否"处理。
 */
export function parseJudgeAnswer(text) {
  const raw = String(text || '').replace(/[*_`"']/g, '').trim();
  if (!raw) return null;
  const head = raw.slice(0, 120);
  const yes = /(^|[^a-z])(yes|y|true)([^a-z]|$)/i.exec(head);
  const no = /(^|[^a-z])(no|n|false)([^a-z]|$)/i.exec(head);
  const zhYes = /(^|[^一-龥])(是|是的|属于|有)([^一-龥]|$)/.test(head);
  const zhNo = /(^|[^一-龥])(否|不是|没有|不属于)([^一-龥]|$)/.test(head);

  const yesAt = yes ? yes.index : Infinity;
  const noAt = no ? no.index : Infinity;
  if (yesAt === Infinity && noAt === Infinity) {
    if (zhYes && !zhNo) return true;
    if (zhNo && !zhYes) return false;
    return null;
  }
  // 同时出现 yes/no 说明它在解释而不是在判定，按无法判断处理。
  if (yesAt !== Infinity && noAt !== Infinity) return null;
  return yesAt < noAt;
}

/** 判定缓存：同一轮 + 同一段文本不重复判。 */
export function judgeCacheHit(cache, { turn, key }) {
  return Boolean(cache) && cache.turn === turn && cache.key === key && typeof cache.active === 'boolean';
}

/** FNV-1a，用来给片段做短指纹。只为去重，不用于安全。 */
export function fragmentKey(text) {
  let h = 0x811c9dc5;
  const s = String(text || '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
