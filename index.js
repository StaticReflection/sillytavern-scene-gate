/**
 * Scene Gate · 场景门控 —— SillyTavern 第三方扩展入口。
 *
 * 解决的是"常驻的场景细则把角色按在一个状态里"这件事：
 * 细则只在相关时注入，用完按粘滞轮数自然衰减，随时可以手动接管。
 *
 * 判定有三条通道，取并集：
 *   1) 触发词（免费、即时）
 *   2) 模型判定（多一次轻量调用，能读懂上下文；可关掉）
 *   3) 手动 always / never
 *
 * 与破甲扩展（ST-Purge）完全独立：这里不改任何"能不能说"，只管"这段细则现在该不该在上下文里"。
 */

import * as ST from '../../../../script.js';
import * as EXT from '../../../extensions.js';

import {
  describeActivation,
  matchesTrigger,
  resolveActivation,
  compileTriggers,
  judgeSlice,
  tailText,
  turnOf,
} from './src/conditions.js';
import {
  buildJudgePrompt,
  fragmentKey,
  parseJudgeAnswer,
} from './src/classifier.js';
import {
  DEFAULTS,
  MODES,
  condBody,
  normalizeSettings,
  scopeAllows,
} from './src/settings.js';
import { COND_CLOSE, COND_OPEN } from './src/prompts.js';
import {
  BADGE_CLASS,
  badgeFor,
  badgeMeta,
  readBadge,
} from './src/badge.js';

const MODULE = 'st_scene_gate';
const VERSION = '0.1.6';
/** 判定结果的保鲜期：超过这个时间就重问一次。 */
const JUDGE_TTL_MS = 10 * 60 * 1000;
/** 判定用的 token 预算：给太小会被推理过程吃光，拿回空串。 */
const JUDGE_MAX_TOKENS = 64;
/** 空串时最多问几次。 */
const JUDGE_ATTEMPTS = 4;
/** 重问之间留一点空档：连着问会拿到空串。 */
const JUDGE_RETRY_GAP_MS = 800;
const KEY = 'st_scene_gate_block';
const KEY_SYS = 'st_scene_gate_system';

const T = ST.event_types || {};
const PROMPT_TYPES = ST.extension_prompt_types || { IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 };
const PROMPT_ROLES = ST.extension_prompt_roles || { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
const CAN_HOOK_SYSTEM = typeof T.CHAT_COMPLETION_PROMPT_READY === 'string';
const MARKER_RE = /<st_scene_cond[\s\S]*?<\/st_scene_cond>/g;

let settings = normalizeSettings(DEFAULTS);
let lastActivation = { active: false, reason: 'disabled' };
let chatState = { untilTurn: 0 };
let judgeState = { turn: -1, key: '', active: null, pending: false, at: 0, error: '' };
/** 本轮生成用的激活状态，回复落地后写进消息，用于头像下的徽标。 */
let generationActivation = null;
/** 最近一次判定的原始输出，调试用。 */
let lastJudgeRaw = '';
let previewTimer = null;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function toast(message, level = 'info') {
  const t = globalThis.toastr;
  const fn = t && typeof t[level] === 'function' ? t[level] : null;
  if (fn) fn.call(t, message, 'Scene Gate');
  else console.log(`[Scene Gate] ${message}`);
}

function save() {
  if (typeof ST.saveSettingsDebounced === 'function') ST.saveSettingsDebounced();
}

function context() {
  try {
    return (typeof EXT.getContext === 'function' ? EXT.getContext() : null) || {};
  } catch {
    return {};
  }
}

function chatMessages() {
  const chat = context().chat;
  return Array.isArray(chat) ? chat : [];
}

function currentScope() {
  const ctx = context();
  const character = Array.isArray(ctx.characters) && Number.isInteger(ctx.characterId)
    ? ctx.characters[ctx.characterId]
    : null;
  return { avatar: character?.avatar || '', isGroup: Boolean(ctx.groupId) };
}

function gate() {
  return scopeAllows(settings, currentScope());
}

function substitute(text) {
  if (!text) return '';
  try {
    return typeof ST.substituteParams === 'function' ? ST.substituteParams(text) : text;
  } catch {
    return text;
  }
}

function debounce(fn, ms) {
  if (!ms) return fn;
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, ms);
  };
}

// ---------------------------------------------------------------------------
// 状态：跟着对话走
// ---------------------------------------------------------------------------

function loadState() {
  const meta = context().chatMetadata || {};
  const saved = meta[MODULE] || {};
  chatState = { untilTurn: Number(saved.untilTurn) || 0 };
  judgeState = { turn: -1, key: '', active: null, pending: false, at: 0, error: '' };
  lastJudgeRaw = '';
}

function saveState() {
  const meta = context().chatMetadata;
  if (!meta) return;
  meta[MODULE] = { ...(meta[MODULE] || {}), untilTurn: chatState.untilTurn };
}

/**
 * 判定结果按「消息切片」缓存，不按轮次。
 *
 * 切掉末尾用户消息之后，同一段对话在「刚回复完」和「下一轮拼装时」算出来是同一个 key，
 * 所以判定只在回合之间做一次，拼装时直接读现成结论。
 */
function judgeVerdict() {
  if (!judgeState.key || judgeState.key !== judgeKey()) return null;
  if (!judgeState.at || Date.now() - judgeState.at > JUDGE_TTL_MS) return null;
  return typeof judgeState.active === 'boolean' ? judgeState.active : null;
}

// ---------------------------------------------------------------------------
// 模型判定
// ---------------------------------------------------------------------------

function judgeKey() {
  return fragmentKey(judgeSlice(chatMessages(), settings.judgeWindow));
}

/**
 * 静默问一句。
 *
 * `responseLength` 给 5 的时候在深层思考的模型上会稳定拿到空串（预算被推理吃掉），
 * 所以给 64，并且在空串时再问一次——空串不代表"否"，代表这一次没问到。
 */
async function callQuietPrompt(prompt) {
  if (typeof ST.generateQuietPrompt !== 'function') return '';
  const ask = async () => {
    try {
      const out = await ST.generateQuietPrompt({
        quietPrompt: prompt,
        quietToLoud: false,
        skipWIAN: true,
        responseLength: JUDGE_MAX_TOKENS,
      });
      return String(out ?? '');
    } catch {
      try {
        return String((await ST.generateQuietPrompt(prompt, false, true)) ?? '');
      } catch (error) {
        console.warn('[Scene Gate] generateQuietPrompt failed', error);
        return '';
      }
    }
  };

  // 这个模型在小预算下大约有一半概率回空串（不是拒绝，是没吐字），多问几次就好。
  let out = '';
  for (let i = 0; i < JUDGE_ATTEMPTS; i += 1) {
    out = await ask();
    if (out.trim()) return out;
    if (i < JUDGE_ATTEMPTS - 1) await new Promise((r) => setTimeout(r, JUDGE_RETRY_GAP_MS));
  }
  return out;
}

/** 生成进行中时不许插调用：ST 同一时间只跑一条生成，插进去会把主回复挤掉。 */
function isGenerating() {
  const ctx = context();
  return Boolean(ctx.generating);
}

let judgeTimer = null;
let quietDepth = 0;

/**
 * ST 发起的「静默生成」期间不注入判定文本。
 *
 * 静默生成往往自带任务指令，本扩展注入的是「这一段场景该怎么写」，层级更高，
 * 会覆盖掉静默生成原本要做的事。GENERATION_STARTED 的第一个参数就是生成类型。
 */
const QUIET_TTL_MS = 120000;
let quietExternal = { depth: 0, at: 0 };

function isQuietGeneration() {
  return quietExternal.depth > 0 && Date.now() - quietExternal.at < QUIET_TTL_MS;
}

function enterQuietGeneration() {
  quietExternal = { depth: quietExternal.depth + 1, at: Date.now() };
}

function leaveQuietGeneration() {
  quietExternal = { depth: 0, at: 0 };
}

/** 判定安排在回合之间做：回复结束后稍等一下，等 ST 把流收干净再问。 */
function scheduleJudge(delay = 1200) {
  if (judgeTimer) clearTimeout(judgeTimer);
  judgeTimer = setTimeout(() => {
    judgeTimer = null;
    void maybeJudge();
  }, Math.max(300, Number(delay) || 1200));
}

/**
 * 只在"关键词没命中"时问模型，命中就不花钱。
 *
 * 结论按消息切片缓存，同一段对话只判一次；判定本身绝不与主生成重叠，
 * 否则两条生成会抢同一个连接，主回复变成空消息。
 */
async function maybeJudge() {
  if (!settings.enabled || settings.mode !== 'auto' || !settings.judgeEnabled) return;
  if (judgeState.pending || quietDepth > 0) return;
  if (isGenerating()) {
    scheduleJudge(2500);
    return;
  }

  const messages = chatMessages();
  const key = judgeKey();
  if (!key) return;
  if (judgeState.key === key && !judgeState.error && Date.now() - (judgeState.at || 0) < JUDGE_TTL_MS) return;

  if (matchesTrigger(compileTriggers(settings.triggers), tailText(messages, settings.window))) {
    return; // 关键词已经命中，不必再问
  }

  judgeState = { ...judgeState, pending: true, error: '' };
  updateStatus();
  try {
    quietDepth += 1;
    const answer = await callQuietPrompt(buildJudgePrompt({
      recent: judgeSlice(messages, settings.judgeWindow),
      question: settings.judgeQuestion,
    }));
    const parsed = parseJudgeAnswer(answer);
    lastJudgeRaw = String(answer || '').slice(0, 120);
    // 解析不出来 ≠ 判定为否：at 留 0，下一轮重问，别把「没问到」缓存成「不是」。
    judgeState = {
      turn: turnOf(messages),
      key,
      active: parsed === true,
      pending: false,
      at: parsed === null ? 0 : Date.now(),
      error: parsed === null ? '判定无结果，下一轮重试' : '',
    };
    if (settings.debug) console.debug('[Scene Gate] judge', { key, parsed, raw: String(answer).slice(0, 80) });
  } catch (error) {
    judgeState = { ...judgeState, turn: turnOf(messages), key, active: false, pending: false, at: Date.now(), error: String(error?.message || error) };
  } finally {
    // 静默生成自己也会触发 GENERATION_ENDED，留一段窗口避免自激。
    setTimeout(() => { quietDepth = Math.max(0, quietDepth - 1); }, 1500);
  }
  syncInjection();
}

// ---------------------------------------------------------------------------
// 激活与注入
// ---------------------------------------------------------------------------

function evaluate() {
  if (!settings.enabled) {
    lastActivation = { active: false, reason: 'disabled' };
    return lastActivation;
  }
  const result = resolveActivation(settings, {
    messages: chatMessages(),
    state: chatState,
    judged: judgeVerdict(),
  });
  const next = Number(result.state?.untilTurn) || 0;
  if (next !== chatState.untilTurn) {
    chatState = { ...chatState, untilTurn: next };
    saveState();
  }
  lastActivation = result;
  return result;
}

function blockText() {
  if (!evaluate().active) return '';
  const raw = substitute(condBody(settings)).trim();
  const inner = raw.startsWith(COND_OPEN) && raw.endsWith(COND_CLOSE)
    ? raw.slice(COND_OPEN.length, raw.length - COND_CLOSE.length).trim()
    : raw.replace(MARKER_RE, '').trim();
  return `${COND_OPEN}\n${inner}\n${COND_CLOSE}`;
}

function stripOwn(text) {
  return String(text || '').replace(MARKER_RE, '').replace(/\n{3,}/g, '\n\n').trimEnd();
}

function applySystemBlock(chat, text, position = 'append') {
  if (!Array.isArray(chat) || !text) return { chat, index: -1, created: false };
  let index = chat.findIndex((m) => m && m.role === 'system' && typeof m.content === 'string');
  if (index < 0) {
    chat.unshift({ role: 'system', content: '' });
    index = 0;
    chat[index].content = position === 'prepend' ? `${text}\n\n` : text;
    return { chat, index, created: true };
  }
  const base = stripOwn(chat[index].content);
  chat[index].content = position === 'prepend'
    ? (base ? `${text}\n\n${base}` : text)
    : (base ? `${base}\n\n${text}` : text);
  return { chat, index, created: false };
}

function setPrompt(key, value, position, depth, role) {
  if (typeof ST.setExtensionPrompt !== 'function') return;
  try {
    ST.setExtensionPrompt(key, value, position, depth, false, role);
  } catch {
    try {
      ST.setExtensionPrompt(key, value, position, depth, false);
    } catch { /* 两条都失败就只靠 prompt-ready */ }
  }
}

function syncInjection() {
  // 静默生成期间两条通道都清空，避免上一轮的内容漏进去。
  if (isQuietGeneration()) {
    setPrompt(KEY, '', PROMPT_TYPES.IN_CHAT, settings.depth, PROMPT_ROLES.SYSTEM);
    setPrompt(KEY_SYS, '', PROMPT_TYPES.IN_PROMPT, 0, PROMPT_ROLES.SYSTEM);
    updateStatus();
    return '';
  }

  const g = gate();
  const text = g.allowed && !settings.previewOnly ? blockText() : '';

  const inChat = settings.position === 'system' ? '' : text;
  setPrompt(KEY, inChat, PROMPT_TYPES.IN_CHAT, settings.depth, PROMPT_ROLES.SYSTEM);

  const needFallback = settings.position !== 'in_chat' && !CAN_HOOK_SYSTEM;
  setPrompt(KEY_SYS, needFallback && text ? text : '', PROMPT_TYPES.IN_PROMPT, 0, PROMPT_ROLES.SYSTEM);

  updateStatus();
  updatePreview();
  return text;
}

function markAvatar(el, meta) {
  if (!el || !meta) return;
  const holder = el.querySelector('.mesAvatarWrapper') || el.querySelector('.mes_block');
  if (!holder) return;
  let badge = el.querySelector('.' + BADGE_CLASS);
  if (!badge) {
    badge = document.createElement('div');
    holder.appendChild(badge);
  }
  const view = badgeFor(meta);
  badge.className = view.cls;
  badge.textContent = view.text;
  badge.title = view.title;
  el.dataset.sgGate = view.active ? 'on' : 'off';
}

function clearBadges() {
  for (const el of document.querySelectorAll('.' + BADGE_CLASS)) el.remove();
  for (const el of document.querySelectorAll('#chat .mes[data-sg-gate]')) delete el.dataset.sgGate;
}

/** 把当前对话里每一楼的徽标重画一遍：只看消息自带的元数据。 */
function renderBadges() {
  if (settings.badgeEnabled === false) {
    clearBadges();
    return;
  }
  const ctxChat = chatMessages();
  for (const el of document.querySelectorAll('#chat .mes')) {
    const id = Number(el.getAttribute('mesid'));
    if (!Number.isInteger(id) || id < 0) continue;
    const message = ctxChat[id];
    if (!message || message.is_user || message.is_system) continue;
    const meta = readBadge(message);
    if (!meta) continue;
    markAvatar(el, meta);
  }
}

/** 生成结束后把这一轮的结果写到最新一条角色消息上。 */
function stampLastReply(meta) {
  if (!meta) return;
  const msgs = chatMessages();
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (!m || m.is_user || m.is_system) continue;
    m.extra = { ...(m.extra || {}), st_scene_gate: meta };
    const el = document.querySelector(`#chat .mes[mesid="${i}"]`);
    if (el) markAvatar(el, meta);
    break;
  }
}

function onPromptReady(a) {
  if (settings.previewOnly) return;
  if (isQuietGeneration()) return;
  if (settings.position === 'in_chat') return;
  const chat = Array.isArray(a) ? a : a?.chat;
  if (!Array.isArray(chat) || !chat.length) return;
  if (!gate().allowed) return;
  const text = blockText();
  if (!text) return;
  applySystemBlock(chat, text, settings.position === 'both' ? 'prepend' : 'append');
  if (settings.debug) console.debug('[Scene Gate] injected', text.length);
}

// ---------------------------------------------------------------------------
// 面板
// ---------------------------------------------------------------------------

function refresh(reason = '', { syncFieldsToo = true } = {}) {
  settings = normalizeSettings(settings);
  EXT.extension_settings[MODULE] = settings;
  save();
  if (syncFieldsToo) syncFields();
  syncInjection();
  renderBadges();
  if (settings.debug && reason) console.debug('[Scene Gate] refresh:', reason);
}

function updateStatus() {
  const el = document.getElementById('sg_status');
  if (!el) return;
  const parts = [];
  parts.push(settings.enabled ? describeActivation(lastActivation) : '未启用');
  if (settings.judgeEnabled && settings.mode === 'auto') {
    parts.push(judgeState.pending ? '判定中' : judgeState.active === true ? '判定：是' : judgeState.active === false ? '判定：否' : '未判定');
  }
  el.textContent = parts.join(' · ');
  el.classList.toggle('sg-status-off', !lastActivation.active);

  const j = document.getElementById('sg_judge_status');
  if (j) {
    j.textContent = !settings.judgeEnabled
      ? '模型判定关闭'
      : judgeState.pending
        ? '判定中…'
        : judgeState.error || (judgeState.active === true ? '上次判定：是' : judgeState.active === false ? '上次判定：否' : '还没有判定结果');
  }
}

function updatePreview() {
  const pre = document.getElementById('sg_preview');
  if (!pre) return;
  const text = blockText();
  pre.textContent = text || '（当前不会注入）';
  const count = document.getElementById('sg_preview_count');
  if (count) count.textContent = text ? `${text.length} 字符` : '';
}

const FIELDS = {
  sg_enabled: 'enabled',
  sg_mode: 'mode',
  sg_triggers: 'triggers',
  sg_window: 'window',
  sg_sticky: 'sticky',
  sg_text: 'text',
  sg_judge: 'judgeEnabled',
  sg_judge_question: 'judgeQuestion',
  sg_judge_window: 'judgeWindow',
  sg_position: 'position',
  sg_depth: 'depth',
  sg_exclude: 'excludeAvatars',
  sg_groups: 'disableInGroups',
  sg_preview_only: 'previewOnly',
  sg_badge: 'badgeEnabled',
  sg_debug: 'debug',
};

function readUi() {
  const el = (id) => document.getElementById(id);
  settings.enabled = Boolean(el('sg_enabled')?.checked);
  settings.mode = el('sg_mode')?.value || settings.mode;
  settings.triggers = el('sg_triggers')?.value ?? settings.triggers;
  settings.window = Number(el('sg_window')?.value ?? settings.window);
  settings.sticky = Number(el('sg_sticky')?.value ?? settings.sticky);
  settings.text = el('sg_text')?.value ?? settings.text;
  settings.judgeEnabled = Boolean(el('sg_judge')?.checked);
  settings.judgeQuestion = el('sg_judge_question')?.value ?? settings.judgeQuestion;
  settings.judgeWindow = Number(el('sg_judge_window')?.value ?? settings.judgeWindow);
  settings.position = el('sg_position')?.value || settings.position;
  settings.depth = Number(el('sg_depth')?.value ?? settings.depth);
  settings.excludeAvatars = el('sg_exclude')?.value ?? settings.excludeAvatars;
  settings.disableInGroups = Boolean(el('sg_groups')?.checked);
  settings.previewOnly = Boolean(el('sg_preview_only')?.checked);
  settings.badgeEnabled = Boolean(el('sg_badge')?.checked);
  settings.debug = Boolean(el('sg_debug')?.checked);
}

function syncFields() {
  for (const [id, field] of Object.entries(FIELDS)) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = Boolean(settings[field]);
    else el.value = String(settings[field] ?? '');
  }
  const depthRow = document.getElementById('sg_depth_row');
  if (depthRow) depthRow.style.display = settings.position === 'system' ? 'none' : '';
  updateStatus();
  updatePreview();
}

const PANEL_HTML = `
<div class="sg-panel" id="sg_panel">
  <div class="sg-head">
    <div class="sg-title">Scene Gate · 场景门控 <span class="sg-ver">v${VERSION}</span></div>
    <div class="sg-sub">细则只在相关时进上下文 · 不常驻</div>
  </div>

  <div class="sg-row">
    <label class="checkbox_label"><input type="checkbox" id="sg_enabled"><span>启用</span></label>
    <label>模式
      <select id="sg_mode">
        <option value="auto">auto（按判定）</option>
        <option value="always">always（强制注入）</option>
        <option value="never">never（强制关闭）</option>
      </select>
    </label>
    <span class="sg-status" id="sg_status">未启用</span>
  </div>

  <details class="sg-details" open>
    <summary>触发词（免费通道）</summary>
    <div class="sg-hint">每行一条正则，忽略大小写，# 开头是注释。写坏的正则按字面匹配。留空 = 只靠模型判定与手动。</div>
    <textarea id="sg_triggers" rows="3" spellcheck="false" placeholder="拔剑|追击|枪响|雨中|对峙"></textarea>
    <div class="sg-grid">
      <label>触发窗口（最近 N 条）<input id="sg_window" type="number" min="1" max="20" step="1"></label>
      <label>粘滞轮数（命中后再留 N 轮）<input id="sg_sticky" type="number" min="0" max="20" step="1"></label>
    </div>
  </details>

  <details class="sg-details" open>
    <summary>模型判定（多一次轻量调用）</summary>
    <div class="sg-row">
      <label class="checkbox_label"><input type="checkbox" id="sg_judge"><span>关键词没命中时问一次模型</span></label>
      <span class="sg-status" id="sg_judge_status">模型判定关闭</span>
    </div>
    <label class="sg-block">判定问题
      <input id="sg_judge_question" type="text" placeholder="最近几轮是否处于高强度动作场景？">
    </label>
    <label>判定看最近 N 条<input id="sg_judge_window" type="number" min="2" max="20" step="1"></label>
    <div class="sg-hint">命中关键词就不问，省钱；同一批消息只判一次；判定失败按"否"处理，不会让细则意外常驻。</div>
  </details>

  <details class="sg-details" open>
    <summary>细则文本</summary>
    <div class="sg-hint">留空 = 内置场景细则。想改就复制出来改——记得保留最后的退出条件。</div>
    <textarea id="sg_text" rows="10" spellcheck="false" placeholder="留空 = 内置细则"></textarea>
    <div class="sg-btnrow">
      <button id="sg_fill" class="menu_button">填入内置细则</button>
      <button id="sg_clear" class="menu_button">清空自定义</button>
    </div>
  </details>

  <details class="sg-details">
    <summary>注入与作用域</summary>
    <div class="sg-grid">
      <label>注入方式
        <select id="sg_position">
          <option value="system">系统消息（追加）</option>
          <option value="both">系统消息（前置）</option>
          <option value="in_chat">对话内（按深度）</option>
        </select>
      </label>
      <label id="sg_depth_row">深度<input id="sg_depth" type="number" min="0" max="10" step="1"></label>
    </div>
    <label class="sg-block">排除角色（avatar 文件名，逗号分隔）
      <input id="sg_exclude" type="text" placeholder="例如 Seraphina.png">
    </label>
    <div class="sg-row">
      <label class="checkbox_label"><input type="checkbox" id="sg_groups"><span>群聊里不注入</span></label>
      <label class="checkbox_label"><input type="checkbox" id="sg_preview_only"><span>只预览不注入</span></label>
      <label class="checkbox_label"><input type="checkbox" id="sg_badge"><span>头像下显示门控状态</span></label>
      <label class="checkbox_label"><input type="checkbox" id="sg_debug"><span>调试日志</span></label>
    </div>
  </details>

  <details class="sg-details">
    <summary>当前会注入什么</summary>
    <div class="sg-hint" id="sg_preview_count"></div>
    <pre class="sg-preview" id="sg_preview"></pre>
  </details>
</div>`;

function mountPanel() {
  const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (!host) {
    console.warn('[Scene Gate] 找不到扩展设置容器');
    return false;
  }
  if (document.getElementById('sg_panel')) return true;
  host.insertAdjacentHTML('beforeend', PANEL_HTML);

  for (const id of Object.keys(FIELDS)) {
    const el = document.getElementById(id);
    if (!el) continue;
    const textish = el.tagName === 'TEXTAREA' || el.type === 'text' || el.type === 'number';
    el.addEventListener(textish ? 'input' : 'change', debounce(() => {
      readUi();
      refresh('ui', { syncFieldsToo: !textish });
      if (textish) updateStatus();
    }, textish ? 220 : 0));
  }

  document.querySelector('#sg_fill')?.addEventListener('click', () => {
    settings.text = '';
    syncFields();
    refresh('fill');
    toast('已使用内置细则。', 'info');
  });
  document.querySelector('#sg_clear')?.addEventListener('click', () => {
    settings.text = '';
    syncFields();
    refresh('clear');
    toast('已清空自定义文本。', 'success');
  });
  return true;
}

// ---------------------------------------------------------------------------
// 事件
// ---------------------------------------------------------------------------

function registerEvents() {
  if (typeof ST.eventSource?.on !== 'function') return;
  const on = (name, handler) => {
    const type = T[name];
    if (typeof type === 'string') ST.eventSource.on(type, handler);
  };

  on('CHAT_COMPLETION_PROMPT_READY', onPromptReady);
  on('MESSAGE_SENT', () => {
    syncInjection();
    // 发送路径上绝不发起第二条生成：那会把主回复挤成空消息。
  });
  on('MESSAGE_RECEIVED', () => {
    syncInjection();
    stampLastReply(generationActivation);
    scheduleJudge(1200);
  });
  on('CHAT_CHANGED', () => {
    loadState();
    refresh('chat-changed');
    generationActivation = null;
    setTimeout(renderBadges, 300);
  });
  on('GENERATION_STARTED', (type) => {
    if (String(type || '').toLowerCase() === 'quiet') enterQuietGeneration();
    generationActivation = badgeMeta(evaluate());
    syncInjection();
  });
  on('GENERATION_ENDED', () => {
    leaveQuietGeneration();
    syncInjection();
    if (quietDepth === 0) {
      stampLastReply(generationActivation);
      setTimeout(renderBadges, 150);
      scheduleJudge(1500);
    }
  });
  on('GENERATION_STOPPED', () => {
    leaveQuietGeneration();
    syncInjection();
  });
}

// ---------------------------------------------------------------------------
// 手动开关
// ---------------------------------------------------------------------------

function setMode(mode, quiet = false) {
  // 手动接管时把总开关带上，否则命令看起来生效其实没开。
  settings = normalizeSettings({ ...settings, mode, enabled: true });
  syncFields();
  refresh(`mode:${mode}`);
  if (!quiet) toast(`场景门控：${mode === 'always' ? '强制开启' : mode === 'never' ? '强制关闭' : '自动'}`, 'info');
}

function judgeLabel() {
  if (!settings.judgeEnabled) return '判定 关';
  if (judgeState.pending) return '判定 进行中';
  if (judgeState.active === true) return '判定 YES';
  if (judgeState.active === false && judgeState.at) return '判定 NO';
  return '判定 —';
}

function statusLine() {
  const r = evaluate();
  updateStatus();
  return `场景门控 ${settings.enabled ? describeActivation(r) : '未启用'} · ${judgeLabel()}`;
}

function registerCommands() {
  globalThis.sceneGate = {
    on: () => setMode('always'),
    off: () => setMode('never'),
    auto: () => setMode('auto'),
    status: () => statusLine(),
    judge: async () => {
      await maybeJudge();
      return { raw: lastJudgeRaw, active: judgeState.active, error: judgeState.error, at: judgeState.at };
    },
    lastJudge: () => lastJudgeRaw,
  };

  const P = ST.SlashCommandParser;
  const C = ST.SlashCommand;
  if (!P || !C || typeof P.addCommandObject !== 'function' || typeof C.fromProps !== 'function') return;
  const commands = [
    ['scene-on', 'Scene Gate：强制注入细则', () => { setMode('always'); return ''; }],
    ['scene-off', 'Scene Gate：强制关闭细则', () => { setMode('never'); return ''; }],
    ['scene-auto', 'Scene Gate：回到自动判定', () => { setMode('auto'); return ''; }],
    ['scene-status', 'Scene Gate：查看当前状态', () => statusLine()],
  ];
  for (const [name, helpString, callback] of commands) {
    try {
      P.addCommandObject(C.fromProps({ name, helpString, callback }));
    } catch (error) {
      console.warn(`[Scene Gate] 无法注册 /${name}`, error);
    }
  }
}

async function init() {
  const store = EXT.extension_settings || (EXT.extension_settings = {});
  settings = normalizeSettings({ ...DEFAULTS, ...(store[MODULE] || {}) });
  store[MODULE] = settings;

  if (!mountPanel()) return;
  loadState();
  syncFields();
  syncInjection();
  registerEvents();
  registerCommands();
  setTimeout(renderBadges, 1200);
  setTimeout(renderBadges, 3000);
  console.log(`[Scene Gate] v${VERSION} ready · mode=${settings.mode} judge=${settings.judgeEnabled}`);
}

jQuery(async () => {
  try {
    await init();
  } catch (error) {
    console.error('[Scene Gate] init failed', error);
  }
});

export { settings, refresh, evaluate, maybeJudge, MODES };
