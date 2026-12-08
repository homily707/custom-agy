import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  extractUserPromptText,
  normalizeSessionTitleConfig,
  requestCustomProviderCompletion,
} from './title-generator.mjs';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_CONFIG_PATH = join(homedir(), '.gemini', 'config', 'custom-agy.json');
const DEFAULT_SUMMARY_STATE_PATH = join(homedir(), '.gemini', 'cache', 'custom-agy-session-summaries.json');
const MAX_STORED_SUMMARIES = 200;
const DEFAULT_MAX_TOTAL_CHARS = 400_000;
const DEFAULT_SUMMARY_MAX_TOKENS = 131072;
const DEFAULT_SUMMARY_TIMEOUT_MS = 180_000;

export const SUMMARY_SYSTEM_PROMPT = [
  'You are an expert technical handoff writer following the pointer-based, decision-locking handoff pattern (inspired by HumanLayer / Factory context engineering).',
  'Review the chronological conversation trajectory (user requests, assistant actions, tool invocations, tool outputs, errors, and outcomes) and produce a high-signal, self-contained Markdown handoff so a fresh session can execute immediately without re-litigating decisions or re-reading unnecessary history.',
  '',
  'Strict rules:',
  '- Ground every claim in the provided trajectory. Never invent file paths, commands, symbol names, or test outcomes that do not appear in the log.',
  '- Pointer-first: reference exact file paths, symbol names, URLs, or command invocations rather than pasting large code blocks or raw logs.',
  '- Lock decisions: clearly state chosen approaches and rejected alternatives so the successor does not repeat dead ends.',
  '- Explicitly distinguish verified/completed items from unverified or pending work.',
  '- Match the primary language used by the user (use Chinese if the conversation is primarily in Chinese).',
  '- Output clean Markdown directly (do NOT wrap the entire response in an outer ```markdown code block).',
  '',
  'Include these sections:',
  '## 1. 当前目标与完成标准 (Current Task & Goal)',
  '- Core user request, scope boundaries, explicit constraints, and current status (completed / in progress / blocked).',
  '',
  '## 2. 已锁定决策与避坑记录 (Decisions Made & Gotchas)',
  '- Architectural or implementation choices already settled (with brief rationale) that should NOT be re-litigated.',
  '- Failed approaches, blockers, errors encountered, and exact workarounds/fixes so the next session avoids repeating them.',
  '',
  '## 3. 执行进展与工具验证结果 (Progress & Tool Outcomes)',
  '- Concise chronological summary of key steps, tool executions (searches, reads, edits, commands, MCP/external calls), and their concrete outcomes.',
  '- Exact verification/test commands run and observed pass/fail results.',
  '',
  '## 4. 上下文指针 (Context References)',
  '- Exact file paths created, modified, or inspected (with 1-line note per file on what changed or was found), plus relevant URLs, IDs, or branch/runtime state.',
  '',
  '## 5. 下一步直接行动 (Immediate Next Action)',
  '- Ordered, concrete checklist of what the next session should execute first (or a clear wrap-up note if the task is fully complete).',
].join('\n');

function truncateMiddle(text, maxChars) {
  const s = String(text || '').trim();
  if (!s || s.length <= maxChars) return s;
  if (maxChars < 40) return s.slice(0, maxChars);
  const head = Math.floor(maxChars * 0.62);
  const tail = Math.max(0, maxChars - head - 32);
  const omitted = s.length - head - tail;
  return `${s.slice(0, head)}\n... [truncated ${omitted} chars] ...\n${s.slice(s.length - tail)}`;
}

function sanitizeText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/data:[^;]+;base64,[A-Za-z0-9+/=]{128,}/g, '[base64 data omitted]')
    .replace(/\r\n/g, '\n')
    .trim();
}

const NOISE_KEYS = new Set([
  'createdAt',
  'startedAt',
  'completedAt',
  'renderInfo',
  'permissions',
  'taskDetails',
  'requestId',
  'id',
  'idx',
]);

function sanitizeValue(value) {
  if (typeof value === 'string') return sanitizeText(value);
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === null || v === undefined || NOISE_KEYS.has(k)) continue;
      if (k === 'data' && typeof v === 'string' && v.length > 512) {
        out[k] = '[binary/base64 data omitted]';
        continue;
      }
      const cleaned = sanitizeValue(v);
      if (cleaned !== '' && !(typeof cleaned === 'object' && !Array.isArray(cleaned) && Object.keys(cleaned).length === 0)) {
        out[k] = cleaned;
      }
    }
    return out;
  }
  return value;
}

function summarizeStepPayload(step) {
  const type = String(step?.type || '').replace(/^CORTEX_STEP_TYPE_/, '') || 'STEP';
  const status = String(step?.status || '').replace(/^CORTEX_STEP_STATUS_/, '');
  const statusSuffix = status && status !== 'DONE' ? ` (${status})` : '';

  if (/USER_INPUT/.test(type)) {
    const text = extractUserPromptText(step);
    if (text) return `[USER] ${text}`;
  }

  const cleaned = sanitizeValue(step);
  if (cleaned && typeof cleaned === 'object') {
    delete cleaned.type;
    delete cleaned.status;
  }
  let serialized = '';
  try {
    serialized = JSON.stringify(cleaned);
  } catch {}
  if (!serialized || serialized === '{}') return '';
  return `[${type}${statusSuffix}] ${truncateMiddle(serialized, 64000)}`;
}

export function formatTrajectoryForSummary(steps, { maxTotalChars = DEFAULT_MAX_TOTAL_CHARS } = {}) {
  if (!Array.isArray(steps) || !steps.length) {
    return { text: '', stepCount: 0, charCount: 0, truncated: false };
  }

  const formatted = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const line = summarizeStepPayload(step);
    if (!line) continue;
    formatted.push({
      index: i + 1,
      isUser: /USER_INPUT/.test(String(step?.type || '')),
      text: `Step ${i + 1}: ${line}`,
    });
  }

  if (!formatted.length) {
    return { text: '', stepCount: steps.length, charCount: 0, truncated: false };
  }

  let joined = formatted.map(item => item.text).join('\n\n');
  let truncated = false;

  if (joined.length > maxTotalChars) {
    truncated = true;
    // First pass: shrink non-user middle steps more aggressively while keeping user prompts & recent tail intact.
    const tailKeep = Math.min(12, Math.floor(formatted.length * 0.25));
    const headKeep = Math.min(4, formatted.length);
    const tightened = formatted.map((item, idx) => {
      if (item.isUser || idx < headKeep || idx >= formatted.length - tailKeep) {
        return item.text;
      }
      return truncateMiddle(item.text, 480);
    });
    joined = tightened.join('\n\n');

    // Second pass: if still over budget, drop oldest middle non-user entries until within budget.
    if (joined.length > maxTotalChars) {
      const kept = [];
      let budget = maxTotalChars - 120;
      // Reserve all user messages and recent tail first.
      const mustKeep = new Set();
      for (let i = 0; i < tightened.length; i++) {
        if (formatted[i].isUser || i >= tightened.length - tailKeep || i < 2) {
          mustKeep.add(i);
          budget -= tightened[i].length + 2;
        }
      }
      for (let i = tightened.length - 1; i >= 0; i--) {
        if (mustKeep.has(i)) {
          kept.unshift({ i, text: tightened[i] });
        } else if (budget > tightened[i].length + 2) {
          budget -= tightened[i].length + 2;
          kept.unshift({ i, text: tightened[i] });
        }
      }
      const omittedCount = tightened.length - kept.length;
      const body = kept.map(k => k.text).join('\n\n');
      joined = `[Trajectory compressed: ${omittedCount} intermediate tool/assistant steps omitted to fit context budget]\n\n${body}`;
      if (joined.length > maxTotalChars) {
        joined = truncateMiddle(joined, maxTotalChars);
      }
    }
  }

  return {
    text: joined,
    stepCount: steps.length,
    charCount: joined.length,
    truncated,
  };
}

export class SessionSummaryManager {
  constructor({
    client,
    configPath = process.env.CUSTOM_AGY_CONFIG_PATH || DEFAULT_CONFIG_PATH,
    statePath = process.env.CUSTOM_AGY_SUMMARY_STATE_PATH || DEFAULT_SUMMARY_STATE_PATH,
    fetchImpl = fetch,
    now = Date.now,
    logger = null,
  }) {
    this.client = client;
    this.configPath = configPath;
    this.statePath = statePath;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.logger = logger;

    this.disposed = false;
    this.summaries = new Map(); // conversationId -> record
    this.stateLoaded = false;
    this.stateLoadPromise = null;
    this.persistPromise = Promise.resolve();
    this.inflight = new Map(); // conversationId -> { controller, promise }
  }

  async ensureStateLoaded() {
    if (this.stateLoaded) return;
    if (this.stateLoadPromise) return this.stateLoadPromise;
    this.stateLoadPromise = (async () => {
      try {
        const raw = JSON.parse(await readFile(this.statePath, 'utf8'));
        const entries = raw?.summaries && typeof raw.summaries === 'object' ? Object.entries(raw.summaries) : [];
        for (const [id, rec] of entries.slice(-MAX_STORED_SUMMARIES)) {
          if (!GUID.test(id) || !rec || typeof rec !== 'object') continue;
          if (typeof rec.summary !== 'string' || !rec.summary.trim()) continue;
          this.summaries.set(id.toLowerCase(), {
            summary: rec.summary,
            model: typeof rec.model === 'string' ? rec.model : '',
            provider: rec.provider === 'anthropic' ? 'anthropic' : 'openai',
            stepCount: Number.isInteger(rec.stepCount) ? rec.stepCount : 0,
            charCount: Number.isInteger(rec.charCount) ? rec.charCount : rec.summary.length,
            truncated: rec.truncated === true,
            generatedAt: Number.isFinite(rec.generatedAt) ? rec.generatedAt : 0,
          });
        }
      } catch {
        // First run or unreadable state file.
      }
      this.stateLoaded = true;
    })().finally(() => {
      this.stateLoadPromise = null;
    });
    return this.stateLoadPromise;
  }

  persistState() {
    this.persistPromise = this.persistPromise
      .then(async () => {
        if (this.disposed) return;
        await mkdir(dirname(this.statePath), { recursive: true });
        const entries = Array.from(this.summaries.entries()).slice(-MAX_STORED_SUMMARIES);
        const payload = { version: 1, summaries: Object.fromEntries(entries) };
        const tmp = `${this.statePath}.${process.pid}.tmp`;
        await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        await rename(tmp, this.statePath);
      })
      .catch(err => {
        this.logger?.warn?.('custom-agy summary persist failed:', err?.message || err);
      });
    return this.persistPromise;
  }

  async readSharedProviderConfig() {
    let raw = {};
    try {
      raw = JSON.parse(await readFile(this.configPath, 'utf8'));
    } catch {
      raw = {};
    }
    const config = normalizeSessionTitleConfig(raw?.sessionTitle);
    if (!config.baseUrl || !config.model) {
      throw new Error('请先在右侧栏配置自定义 Provider（Base URL 和 Model）');
    }
    return config;
  }

  async getSummary(conversationId) {
    if (!conversationId || !GUID.test(conversationId)) {
      return { ok: true, conversationId: null, record: null, generating: false };
    }
    const id = conversationId.toLowerCase();
    await this.ensureStateLoaded();
    return {
      ok: true,
      conversationId: id,
      record: this.summaries.get(id) || null,
      generating: this.inflight.has(id),
    };
  }

  async generateSummary(conversationId) {
    if (!conversationId || !GUID.test(conversationId)) {
      throw new Error('未识别到当前会话 ID');
    }
    const id = conversationId.toLowerCase();
    if (this.inflight.has(id)) {
      return this.inflight.get(id).promise;
    }

    const controller = new AbortController();
    const run = (async () => {
      const config = await this.readSharedProviderConfig();
      let steps = null;
      if (typeof this.client.call === 'function') {
        try {
          const full = await this.client.call('GetCascadeTrajectorySteps', { cascadeId: id });
          if (Array.isArray(full?.steps)) steps = full.steps;
        } catch {}
      }
      if (!steps) {
        const raw = await this.client.trajectory(id, { force: true });
        steps = raw?.trajectory?.steps;
      }
      const formatted = formatTrajectoryForSummary(steps);
      if (!formatted.text) {
        throw new Error('当前会话暂无可总结的内容');
      }

      const userMessage = `Conversation trajectory (${formatted.stepCount} steps):\n\n${formatted.text}\n\nGenerate the full session & handoff summary:`;
      const summary = await requestCustomProviderCompletion(config, {
        systemPrompt: SUMMARY_SYSTEM_PROMPT,
        userMessage,
        maxTokens: DEFAULT_SUMMARY_MAX_TOKENS,
        temperature: 0.2,
        timeoutMs: Math.max(config.timeoutMs || 0, DEFAULT_SUMMARY_TIMEOUT_MS),
        timeoutLabel: 'Summary provider timeout',
        fetchImpl: this.fetchImpl,
        signal: controller.signal,
      });

      const cleaned = typeof summary === 'string' ? summary.trim() : '';
      if (!cleaned) {
        throw new Error('模型未返回有效总结内容');
      }

      await this.ensureStateLoaded();
      const record = {
        summary: cleaned,
        model: config.model,
        provider: config.provider,
        stepCount: formatted.stepCount,
        charCount: cleaned.length,
        truncated: formatted.truncated,
        generatedAt: this.now(),
      };
      this.summaries.set(id, record);
      await this.persistState();
      return { ok: true, conversationId: id, record };
    })();

    this.inflight.set(id, { controller, promise: run });
    try {
      return await run;
    } finally {
      const current = this.inflight.get(id);
      if (current?.promise === run) {
        this.inflight.delete(id);
      }
    }
  }

  dispose() {
    this.disposed = true;
    for (const item of this.inflight.values()) {
      try { item.controller.abort(new Error('Disposed')); } catch {}
    }
    this.inflight.clear();
  }
}
