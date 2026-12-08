import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_CONFIG_PATH = join(homedir(), '.gemini', 'config', 'custom-agy.json');
const DEFAULT_STATE_PATH = join(homedir(), '.gemini', 'cache', 'custom-agy-session-titles.json');
const MAX_STORED_SESSIONS = 1000;
const CONFIG_CHECK_INTERVAL_MS = 5000;
const RECENT_ACTIVE_WINDOW_MS = 120_000;

const DEFAULT_SYSTEM_PROMPT = [
  'You generate a concise, descriptive session title summarizing the user\'s overall goal across all prompts in the conversation.',
  'Rules:',
  '- Output ONLY the title text, with no quotes, markdown, numbering, or explanation.',
  '- Match the primary language used by the user.',
  '- Keep it short and scannable (roughly 3-10 words in English or 6-18 characters in Chinese).',
  '- When newer prompts shift or refine the task, reflect the latest overall scope.',
].join('\n');

const sha256 = value => createHash('sha256').update(String(value)).digest('hex');

export function maskApiKey(key) {
  const s = typeof key === 'string' ? key.trim() : '';
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

export function normalizeSessionTitleConfig(st = {}) {
  const obj = st && typeof st === 'object' ? st : {};
  return {
    enabled: obj.enabled === true,
    provider: obj.provider === 'anthropic' ? 'anthropic' : 'openai',
    baseUrl: typeof obj.baseUrl === 'string' ? obj.baseUrl.trim() : '',
    apiKey: typeof obj.apiKey === 'string' ? obj.apiKey : '',
    model: typeof obj.model === 'string' ? obj.model.trim() : '',
    headers: obj.headers && typeof obj.headers === 'object' && !Array.isArray(obj.headers) ? obj.headers : {},
    maxTitleBytes: Number.isInteger(obj.maxTitleBytes) && obj.maxTitleBytes > 0 ? obj.maxTitleBytes : 120,
    debounceMs: Number.isInteger(obj.debounceMs) && obj.debounceMs >= 0 ? obj.debounceMs : 1200,
    maxPrompts: Number.isInteger(obj.maxPrompts) && obj.maxPrompts > 0 ? obj.maxPrompts : 16,
    maxPromptChars: Number.isInteger(obj.maxPromptChars) && obj.maxPromptChars > 0 ? obj.maxPromptChars : 400,
    maxTotalPromptChars: Number.isInteger(obj.maxTotalPromptChars) && obj.maxTotalPromptChars > 0 ? obj.maxTotalPromptChars : 4000,
    timeoutMs: Number.isInteger(obj.timeoutMs) && obj.timeoutMs >= 1000 ? obj.timeoutMs : 15000,
    systemPrompt: typeof obj.systemPrompt === 'string' ? obj.systemPrompt : '',
  };
}

export function extractUserPromptText(step) {
  const ui = step?.userInput;
  if (!ui || typeof ui !== 'object') return '';
  let raw = '';
  if (typeof ui.text === 'string' && ui.text.trim()) {
    raw = ui.text;
  } else if (typeof ui.userResponse === 'string' && ui.userResponse.trim()) {
    raw = ui.userResponse;
  } else if (Array.isArray(ui.items)) {
    raw = ui.items
      .map(item => (typeof item?.text === 'string' ? item.text.trim() : ''))
      .filter(Boolean)
      .join(' ');
  }
  return raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function extractAllUserPrompts(steps) {
  if (!Array.isArray(steps)) return [];
  const prompts = [];
  for (const step of steps) {
    if (!/USER_INPUT/.test(String(step?.type || ''))) continue;
    const text = extractUserPromptText(step);
    if (!text) continue;
    const meta = step?.metadata || {};
    const stampRaw = meta.createdAt || meta.startedAt || null;
    const at = typeof stampRaw === 'string' && Number.isFinite(Date.parse(stampRaw)) ? Date.parse(stampRaw) : null;
    prompts.push({ text, at });
  }
  return prompts;
}

export function truncateUtf8Bytes(text, maxBytes) {
  const str = String(text || '');
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let bytes = 0;
  let out = '';
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out.trimEnd();
}

export function normalizeTitle(raw, maxBytes = 120) {
  if (typeof raw !== 'string') return '';
  let s = raw
    // Strip ANSI / CSI escape sequences
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // Strip bidi / zero-width invisible formatters
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    // Strip C0/C1 control chars
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  s = s.replace(/^(?:title|session\s*title|标题)\s*[:：]\s*/i, '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return '';
  return truncateUtf8Bytes(s, maxBytes);
}

export function formatPromptsForTitle(prompts, { maxPrompts = 16, maxPromptChars = 400, maxTotalPromptChars = 4000 } = {}) {
  const list = Array.isArray(prompts) ? prompts.filter(p => p && typeof p.text === 'string' && p.text.trim()) : [];
  if (!list.length) return '';

  let selected = list;
  if (list.length > maxPrompts && maxPrompts >= 2) {
    selected = [list[0], ...list.slice(-(maxPrompts - 1))];
  }

  const lines = [];
  let totalChars = 0;
  for (let i = 0; i < selected.length; i++) {
    let text = selected[i].text.trim();
    if (text.length > maxPromptChars) {
      text = `${text.slice(0, Math.max(1, maxPromptChars - 1))}…`;
    }
    const line = `${i + 1}. ${text}`;
    if (totalChars + line.length > maxTotalPromptChars && lines.length > 0) break;
    lines.push(line);
    totalChars += line.length + 1;
  }
  return lines.join('\n');
}

function buildProviderEndpoint(provider, baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (provider === 'anthropic') {
    return clean.endsWith('/messages') ? clean : `${clean}/messages`;
  }
  return clean.endsWith('/chat/completions') ? clean : `${clean}/chat/completions`;
}

function extractResponseContent(provider, json) {
  if (!json || typeof json !== 'object') return '';
  if (provider === 'anthropic') {
    if (Array.isArray(json.content)) {
      return json.content
        .map(part => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
        .join(' ')
        .trim();
    }
    return '';
  }
  const msg = json.choices?.[0]?.message;
  if (typeof msg?.content === 'string') return msg.content;
  if (Array.isArray(msg?.content)) {
    return msg.content
      .map(part => (typeof part?.text === 'string' ? part.text : ''))
      .join(' ')
      .trim();
  }
  return '';
}

export async function requestCustomProviderCompletion(
  config,
  {
    systemPrompt,
    userMessage,
    maxTokens = 64,
    temperature = 0.2,
    timeoutMs = null,
    timeoutLabel = 'Custom provider timeout',
    fetchImpl = fetch,
    signal = null,
  }
) {
  const provider = config.provider === 'anthropic' ? 'anthropic' : 'openai';
  const endpoint = buildProviderEndpoint(provider, config.baseUrl);
  if (!endpoint) throw new Error('Missing custom provider baseUrl');
  if (!config.model) throw new Error('Missing custom provider model');

  const headers = {
    'Content-Type': 'application/json',
    ...(config.headers && typeof config.headers === 'object' ? config.headers : {}),
  };

  const buildBody = tokLimit => {
    if (provider === 'anthropic') {
      return {
        model: config.model,
        max_tokens: tokLimit,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
      };
    }
    return {
      model: config.model,
      temperature,
      max_tokens: tokLimit,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
    };
  };

  if (provider === 'anthropic') {
    if (config.apiKey) headers['x-api-key'] = config.apiKey;
    headers['anthropic-version'] ||= '2023-06-01';
  } else if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const resolvedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs >= 1000
      ? timeoutMs
      : Number.isFinite(config.timeoutMs) && config.timeoutMs >= 1000
        ? config.timeoutMs
        : 15000;
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error(timeoutLabel)), resolvedTimeoutMs);

  const candidates = [maxTokens];
  if (maxTokens > 8192) {
    for (const fallback of [65536, 32768, 16384, 8192]) {
      if (fallback < maxTokens) candidates.push(fallback);
    }
  }

  try {
    let lastError = null;
    for (let i = 0; i < candidates.length; i++) {
      const tokLimit = candidates[i];
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildBody(tokLimit)),
        signal: controller.signal,
      });
      if (res.ok) {
        const json = await res.json();
        return extractResponseContent(provider, json);
      }
      let errDetail = '';
      try {
        errDetail = typeof res.text === 'function' ? await res.text() : '';
      } catch {}
      const isMaxTokensError =
        res.status === 400 && /max_tokens|max_completion_tokens|output.*token|range of/i.test(errDetail);
      if (isMaxTokensError && i + 1 < candidates.length) {
        continue;
      }
      const shortDetail = errDetail ? `: ${errDetail.slice(0, 180)}` : '';
      lastError = new Error(`Provider HTTP ${res.status}${shortDetail}`);
      break;
    }
    throw lastError || new Error('Custom provider request failed');
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export async function requestCustomProviderTitle(config, promptBody, { fetchImpl = fetch, signal = null } = {}) {
  const systemPrompt = typeof config.systemPrompt === 'string' && config.systemPrompt.trim()
    ? config.systemPrompt.trim()
    : DEFAULT_SYSTEM_PROMPT;
  const userMessage = `User prompts in chronological order:\n${promptBody}\n\nGenerate the concise session title:`;
  const raw = await requestCustomProviderCompletion(config, {
    systemPrompt,
    userMessage,
    maxTokens: 64,
    temperature: 0.2,
    timeoutLabel: 'Title provider timeout',
    fetchImpl,
    signal,
  });
  return normalizeTitle(raw, config.maxTitleBytes);
}

export class SessionTitleManager {
  constructor({
    client,
    configPath = process.env.CUSTOM_AGY_CONFIG_PATH || DEFAULT_CONFIG_PATH,
    statePath = process.env.CUSTOM_AGY_TITLE_STATE_PATH || DEFAULT_STATE_PATH,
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
    this.configCache = { checkedAt: 0, mtimeMs: null, value: null };
    this.states = new Map(); // conversationId -> persisted record
    this.stateLoaded = false;
    this.stateLoadPromise = null;
    this.persistPromise = Promise.resolve();
    this.jobs = new Map(); // conversationId -> { revision, timer, controller }
  }

  async loadConfig() {
    const t = this.now();
    if (t - this.configCache.checkedAt < CONFIG_CHECK_INTERVAL_MS) {
      return this.configCache.value;
    }
    this.configCache.checkedAt = t;
    try {
      const info = await stat(this.configPath);
      if (this.configCache.mtimeMs === info.mtimeMs) {
        return this.configCache.value;
      }
      const raw = JSON.parse(await readFile(this.configPath, 'utf8'));
      const normalized = normalizeSessionTitleConfig(raw?.sessionTitle);
      if (!normalized.enabled || !normalized.baseUrl || !normalized.model) {
        this.configCache = { checkedAt: t, mtimeMs: info.mtimeMs, value: null };
        return null;
      }
      this.configCache = { checkedAt: t, mtimeMs: info.mtimeMs, value: normalized };
      return normalized;
    } catch {
      this.configCache = { checkedAt: t, mtimeMs: null, value: null };
      return null;
    }
  }

  async ensureStateLoaded() {
    if (this.stateLoaded) return;
    if (this.stateLoadPromise) return this.stateLoadPromise;
    this.stateLoadPromise = (async () => {
      try {
        const raw = JSON.parse(await readFile(this.statePath, 'utf8'));
        const entries = raw?.sessions && typeof raw.sessions === 'object' ? Object.entries(raw.sessions) : [];
        for (const [id, rec] of entries.slice(-MAX_STORED_SESSIONS)) {
          if (!GUID.test(id) || !rec || typeof rec !== 'object') continue;
          const lastGeneratedTitle = typeof rec.lastGeneratedTitle === 'string' ? rec.lastGeneratedTitle : '';
          this.states.set(id.toLowerCase(), {
            lastPromptCount: Number.isInteger(rec.lastPromptCount) ? rec.lastPromptCount : 0,
            lastPromptHash: typeof rec.lastPromptHash === 'string' ? rec.lastPromptHash : '',
            lastGeneratedTitle,
            // Recover sessions that were falsely pinned before custom-agy ever generated a title.
            pinned: rec.pinned === true && Boolean(lastGeneratedTitle),
            updatedAt: Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
          });
        }
      } catch {
        // First run or unreadable state file: start clean.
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
        const dir = dirname(this.statePath);
        await mkdir(dir, { recursive: true });
        if (this.states.size > MAX_STORED_SESSIONS) {
          const sorted = [...this.states.entries()].sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
          for (const [oldId] of sorted.slice(0, this.states.size - MAX_STORED_SESSIONS)) {
            this.states.delete(oldId);
          }
        }
        const payload = { version: 1, sessions: Object.fromEntries(this.states) };
        const tmp = `${this.statePath}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(payload), 'utf8');
        await rename(tmp, this.statePath);
      })
      .catch(() => {});
    return this.persistPromise;
  }

  async onTrajectory(conversationId, raw) {
    if (this.disposed || !conversationId || !GUID.test(conversationId)) return;
    const config = await this.loadConfig();
    if (!config || this.disposed) return;

    const prompts = extractAllUserPrompts(raw?.trajectory?.steps);
    if (!prompts.length) return;

    await this.ensureStateLoaded();
    if (this.disposed) return;

    const id = conversationId.toLowerCase();
    const promptHash = sha256(prompts.map(p => p.text).join('\n\0'));
    const existing = this.states.get(id);

    if (existing) {
      if (existing.pinned) return;
      if (prompts.length <= existing.lastPromptCount && promptHash === existing.lastPromptHash) return;
    } else {
      // Avoid backfilling old historical sessions when simply browsing history.
      const lastAt = prompts[prompts.length - 1]?.at;
      const isRecent = Number.isFinite(lastAt) && this.now() - lastAt <= RECENT_ACTIVE_WINDOW_MS;
      if (!isRecent && prompts.length > 1) {
        this.states.set(id, {
          lastPromptCount: prompts.length,
          lastPromptHash: promptHash,
          lastGeneratedTitle: '',
          pinned: false,
          updatedAt: this.now(),
        });
        void this.persistState();
        return;
      }
    }

    let job = this.jobs.get(id);
    if (!job) {
      job = { revision: 0, timer: null, controller: null };
      this.jobs.set(id, job);
    }
    const revision = ++job.revision;
    if (job.timer) clearTimeout(job.timer);
    if (job.controller) {
      try { job.controller.abort(new Error('Superseded by newer prompt')); } catch {}
      job.controller = null;
    }

    job.timer = setTimeout(() => {
      job.timer = null;
      void this.runGeneration(id, revision, prompts, promptHash, config);
    }, config.debounceMs);
    if (typeof job.timer.unref === 'function') job.timer.unref();
  }

  isUserPinnedTitle(currentTitle, record) {
    // Only treat an existing title as user-pinned after custom-agy has generated at least once;
    // otherwise Antigravity's built-in initial title would falsely pin new sessions on first prompt.
    return Boolean(record?.lastGeneratedTitle && currentTitle && currentTitle !== record.lastGeneratedTitle);
  }

  async runGeneration(id, revision, prompts, promptHash, config) {
    const job = this.jobs.get(id);
    if (this.disposed || !job || job.revision !== revision) return;

    const controller = new AbortController();
    job.controller = controller;
    const isStale = () => this.disposed || controller.signal.aborted || this.jobs.get(id)?.revision !== revision;

    try {
      const currentConv = await this.client.callConversation('GetConversation', { conversationId: id });
      if (isStale()) return;

      const existingTitle = typeof currentConv?.annotations?.title === 'string'
        ? currentConv.annotations.title.trim()
        : '';
      const record = this.states.get(id);
      if (this.isUserPinnedTitle(existingTitle, record)) {
        this.states.set(id, {
          lastPromptCount: prompts.length,
          lastPromptHash: promptHash,
          lastGeneratedTitle: record.lastGeneratedTitle,
          pinned: true,
          updatedAt: this.now(),
        });
        await this.persistState();
        return;
      }

      const promptBody = formatPromptsForTitle(prompts, config);
      if (!promptBody) return;

      const generated = await requestCustomProviderTitle(config, promptBody, {
        fetchImpl: this.fetchImpl,
        signal: controller.signal,
      });
      if (isStale() || !generated) return;

      // Re-check before writing in case the user renamed the conversation while the LLM request was in flight.
      const latestConv = await this.client.callConversation('GetConversation', { conversationId: id });
      if (isStale()) return;
      const latestTitle = typeof latestConv?.annotations?.title === 'string'
        ? latestConv.annotations.title.trim()
        : '';
      if (this.isUserPinnedTitle(latestTitle, record)) {
        this.states.set(id, {
          lastPromptCount: prompts.length,
          lastPromptHash: promptHash,
          lastGeneratedTitle: record.lastGeneratedTitle,
          pinned: true,
          updatedAt: this.now(),
        });
        await this.persistState();
        return;
      }

      if (latestTitle !== generated) {
        await this.client.callConversation('UpdateConversation', {
          conversationId: id,
          annotations: { title: generated },
        });
      }

      this.states.set(id, {
        lastPromptCount: prompts.length,
        lastPromptHash: promptHash,
        lastGeneratedTitle: generated,
        pinned: false,
        updatedAt: this.now(),
      });
      await this.persistState();
    } catch (err) {
      if (!controller.signal.aborted) {
        this.logger?.warn?.(`[custom-agy] session title generation failed for ${id}: ${err?.message || err}`);
      }
    } finally {
      if (job.controller === controller) {
        job.controller = null;
      }
    }
  }

  async readRawConfigFile() {
    try {
      const text = await readFile(this.configPath, 'utf8');
      const parsed = JSON.parse(text);
      return { exists: true, root: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {} };
    } catch {
      return { exists: false, root: {} };
    }
  }

  toPublicConfig(exists, st) {
    return {
      exists,
      configPath: this.configPath,
      sessionTitle: {
        enabled: st.enabled,
        provider: st.provider,
        baseUrl: st.baseUrl,
        model: st.model,
        hasApiKey: Boolean(st.apiKey),
        apiKeyMasked: maskApiKey(st.apiKey),
        maxTitleBytes: st.maxTitleBytes,
        debounceMs: st.debounceMs,
        maxPrompts: st.maxPrompts,
        maxPromptChars: st.maxPromptChars,
        maxTotalPromptChars: st.maxTotalPromptChars,
        timeoutMs: st.timeoutMs,
        systemPrompt: st.systemPrompt,
      },
    };
  }

  async getPublicConfig() {
    const { exists, root } = await this.readRawConfigFile();
    return this.toPublicConfig(exists, normalizeSessionTitleConfig(root.sessionTitle));
  }

  async saveConfig(patch = {}) {
    const { root } = await this.readRawConfigFile();
    const prev = normalizeSessionTitleConfig(root.sessionTitle);
    const input = patch && typeof patch === 'object' ? patch : {};

    let nextApiKey = prev.apiKey;
    if (input.clearApiKey === true) {
      nextApiKey = '';
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      nextApiKey = input.apiKey.trim();
    }

    const next = normalizeSessionTitleConfig({
      ...prev,
      ...input,
      apiKey: nextApiKey,
    });
    if (next.enabled && (!next.baseUrl || !next.model)) {
      throw new Error('开启自动标题需要填写 Base URL 和 Model');
    }

    const nextRoot = {
      ...root,
      sessionTitle: {
        ...(root.sessionTitle && typeof root.sessionTitle === 'object' ? root.sessionTitle : {}),
        enabled: next.enabled,
        provider: next.provider,
        baseUrl: next.baseUrl,
        apiKey: next.apiKey,
        model: next.model,
        maxTitleBytes: next.maxTitleBytes,
        debounceMs: next.debounceMs,
        maxPrompts: next.maxPrompts,
        maxPromptChars: next.maxPromptChars,
        maxTotalPromptChars: next.maxTotalPromptChars,
        timeoutMs: next.timeoutMs,
        ...(next.systemPrompt.trim() ? { systemPrompt: next.systemPrompt.trim() } : {}),
      },
    };
    if (!next.systemPrompt.trim() && nextRoot.sessionTitle && 'systemPrompt' in nextRoot.sessionTitle) {
      delete nextRoot.sessionTitle.systemPrompt;
    }

    await mkdir(dirname(this.configPath), { recursive: true });
    const tmp = `${this.configPath}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(nextRoot, null, 2)}\n`, 'utf8');
    await rename(tmp, this.configPath);
    this.configCache = { checkedAt: 0, mtimeMs: null, value: null };
    return this.toPublicConfig(true, next);
  }

  async regenerateTitle(conversationId) {
    if (!conversationId || !GUID.test(conversationId)) {
      throw new Error('当前没有可生成标题的会话');
    }
    const id = conversationId.toLowerCase();
    const { root } = await this.readRawConfigFile();
    const config = normalizeSessionTitleConfig(root.sessionTitle);
    if (!config.baseUrl || !config.model) {
      throw new Error('请先配置 Base URL 和 Model');
    }

    const raw = await this.client.trajectory(id, { force: true });
    const prompts = extractAllUserPrompts(raw?.trajectory?.steps);
    if (!prompts.length) {
      throw new Error('当前会话暂无可用的用户消息');
    }

    await this.ensureStateLoaded();
    const job = this.jobs.get(id);
    if (job) {
      job.revision++;
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      if (job.controller) {
        try { job.controller.abort(new Error('Manual regeneration')); } catch {}
        job.controller = null;
      }
    }

    const promptBody = formatPromptsForTitle(prompts, config);
    const generated = await requestCustomProviderTitle(config, promptBody, {
      fetchImpl: this.fetchImpl,
    });
    if (!generated) {
      throw new Error('模型未返回有效标题');
    }

    await this.client.callConversation('UpdateConversation', {
      conversationId: id,
      annotations: { title: generated },
    });

    this.states.set(id, {
      lastPromptCount: prompts.length,
      lastPromptHash: sha256(prompts.map(p => p.text).join('\n\0')),
      lastGeneratedTitle: generated,
      pinned: false,
      updatedAt: this.now(),
    });
    await this.persistState();
    return { ok: true, title: generated };
  }

  dispose() {
    this.disposed = true;
    for (const job of this.jobs.values()) {
      if (job.timer) clearTimeout(job.timer);
      if (job.controller) {
        try { job.controller.abort(new Error('Disposed')); } catch {}
      }
    }
    this.jobs.clear();
  }
}
