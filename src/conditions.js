/**
 * 条件块（"类 skill"）：只在相关时才注入，不常驻。
 *
 * 常驻的代价是状态污染——一段"写得更细"的要求一旦长期挂在上下文里，
 * 模型会把它读成"现在正处于这个状态"，于是角色一直停在那个人格里。
 * 所以这里给的是**触发 → 持续 → 衰减 → 手动覆盖**的状态机，纯逻辑可测。
 *
 * 三种手动模式：
 *   auto  —— 按触发词与粘滞轮数自动开关（默认）
 *   always —— 强制注入（调试或整场都在一个场景里时用）
 *   never —— 强制关闭（想立刻退出时用，不受触发词影响）
 *
 * auto 模式下有两个判定通道，取并集：
 *   1. 触发词：免费、即时，但只能命中你写过的词
 *   2. 模型判定：多一次轻量调用，能读懂上下文；由调用方异步算好后经 judged 传入
 */

export const COND_MODES = Object.freeze(['auto', 'always', 'never']);

/** 解析多行触发词：每行一条正则，`#` 开头当注释。非法正则退化成字面匹配并记录错误。 */
export function compileTriggers(raw) {
  const patterns = [];
  const literals = [];
  const errors = [];
  for (const line of String(raw || '').split('\n')) {
    const src = line.trim();
    if (!src || src.startsWith('#')) continue;
    try {
      patterns.push(new RegExp(src, 'i'));
    } catch (error) {
      literals.push(src.toLowerCase());
      errors.push(`${src}: ${error.message}`);
    }
  }
  return { patterns, literals, errors, count: patterns.length + literals.length };
}

/** 触发词是否命中给定文本。没配触发词时视为不触发（宁可不开，也不要常驻）。 */
export function matchesTrigger(compiled, text = '') {
  if (!compiled || (!compiled.patterns.length && !compiled.literals.length)) return false;
  const haystack = String(text || '');
  if (!haystack.trim()) return false;
  const lower = haystack.toLowerCase();
  return compiled.patterns.some((re) => re.test(haystack))
    || compiled.literals.some((needle) => lower.includes(needle));
}

/**
 * 只取最近 window 条消息的文本。
 * 窗口太小会漏掉"场景其实已经开始了"，太大等于常驻。
 */
export function tailText(messages, window = 3) {
  if (!Array.isArray(messages) || !messages.length) return '';
  const n = Math.max(1, Math.min(50, Math.trunc(Number(window) || 3)));
  return messages
    .slice(-n)
    .map((m) => (m && typeof m.mes === 'string' ? m.mes : m && typeof m.content === 'string' ? m.content : ''))
    .filter(Boolean)
    .join('\n');
}

/** 第几轮：用聊天长度当单调时钟，删楼会回退，所以粘滞终点也要夹一下。 */
export function turnOf(messages) {
  return Array.isArray(messages) ? messages.length : 0;
}

/**
 * 计算是否激活。
 * block: { enabled, mode, triggers, window, sticky }
 * state: { untilTurn } —— 由调用方持久化（建议存 chatMetadata，跟着对话走）
 * 返回新状态，不改入参。
 */
export function resolveActivation(block, { messages = [], state = {}, now = Date.now(), judged = null } = {}) {
  const b = block && typeof block === 'object' ? block : {};
  const turn = turnOf(messages);
  let prevUntil = Math.max(0, Number(state.untilTurn) || 0);
  const sticky = Math.max(0, Math.min(20, Math.trunc(Number(b.sticky) || 0)));
  // 状态比"当前轮 + 粘滞"还远，说明是删楼或换了对话留下的陈旧值，直接丢掉。
  if (prevUntil > turn + sticky) prevUntil = 0;
  const base = { untilTurn: prevUntil, turn, now };

  if (b.enabled === false) return { active: false, reason: 'disabled', state: base };
  if (b.mode === 'never') return { active: false, reason: 'manual-off', state: { ...base, untilTurn: 0 } };
  if (b.mode === 'always') return { active: true, reason: 'manual-on', state: base };

  const compiled = compileTriggers(b.triggers);
  const hit = matchesTrigger(compiled, tailText(messages, b.window));
  // 关键词命中就不必再问模型：省钱，也避免两条通道互相打架。
  const modelYes = !hit && judged === true;
  const fired = hit || modelYes;
  const stickyLeft = turn <= base.untilTurn;
  const untilTurn = fired ? Math.max(base.untilTurn, turn + sticky) : base.untilTurn;

  return {
    active: fired || stickyLeft,
    reason: hit ? 'triggered' : modelYes ? 'judged' : stickyLeft ? 'sticky' : 'idle',
    state: {
      ...base,
      untilTurn,
      lastHitTurn: hit ? turn : Number(state.lastHitTurn) || 0,
      lastJudgeTurn: modelYes ? turn : Number(state.lastJudgeTurn) || 0,
    },
    compiled,
  };
}

/** 面板用的一行状态。 */
export function describeActivation(result) {
  const map = {
    triggered: '已触发',
    sticky: '粘滞中',
    judged: '模型判定',
    idle: '未触发',
    'manual-on': '手动开启',
    'manual-off': '手动关闭',
    disabled: '未启用',
  };
  return map[result?.reason] || result?.reason || '未知';
}

/**
 * 判定用的消息切片：去掉末尾的用户消息。
 *
 * 为什么去掉：判定只能在"没有生成在跑"的时候做，也就是一轮回复结束之后。
 * 那一轮的尾巴是「用户 → 角色」，下一轮拼装时尾巴会变成「角色 → 用户」；
 * 两边都裁掉末尾用户消息，得到同一段文本，判定结果才能跨轮复用，
 * 不会因为用户刚发了一句话就失效、逼着系统在生成中途再插一次调用。
 */
export function judgeSlice(messages, window = 3) {
  const list = Array.isArray(messages) ? messages : [];
  let end = list.length;
  while (end > 0 && list[end - 1] && list[end - 1].is_user) end -= 1;
  return tailText(list.slice(0, end), window);
}
