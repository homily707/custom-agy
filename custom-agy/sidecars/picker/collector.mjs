import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { AntigravityClient } from './vendor/client.mjs';
import { quotaMetrics, requestCacheMetrics, tokenCount, trajectoryMetrics } from './vendor/metrics.mjs';
import { QuotaEstimator } from './vendor/quota-estimator.mjs';
import { buildConversationStats, buildConversationSummary, dateKey, sumUsageRowsCostUsd } from './stats.mjs';
import { SessionTitleManager } from './title-generator.mjs';
import { SessionSummaryManager } from './summary-generator.mjs';

const require = createRequire(import.meta.url);
const pricing = require('./vendor/pricing.cjs')();

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WINDOW_CACHE_FILE = 'quota-window-cache-v1.json';
const WINDOW_CACHE_VERSION = 1;
const WINDOW_RESET_TOLERANCE_MIN = 2;
const WINDOW_CACHE_MAX_ACCOUNTS = 16;
const WINDOW_CACHE_MAX_REQUESTS = 20000;
const sha256 = value => createHash('sha256').update(String(value)).digest('hex');
const cleanModel = value => String(value || 'Unknown').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120);
const parseStamp = value =>
  typeof value === 'string' && /^20\d\d-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value))
    ? Date.parse(value)
    : null;

export function quotaModelFamily(value) {
  const s = String(value || '');
  if (/(?:^|[^a-z])argon(?:$|[^a-z])/i.test(s)) return 'gemini-argon';
  if (/gemini|hydrogen|helium|carbon|neon|orchestrator/i.test(s)) return 'gemini';
  if (
    /claude|sonnet|opus|haiku|anthropic|gpt|openai/i.test(s) ||
    /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/i.test(s) ||
    /^3p(?:$|[-_])/i.test(s)
  ) {
    return '3p';
  }
  return null;
}

export function classifyQuotaGroupId(groups, model) {
  const list = Array.isArray(groups) ? groups.filter(g => g && typeof g.id === 'string') : [];
  if (!list.length) return null;
  const kind = quotaModelFamily(model);
  const specific = kind && list.find(g => quotaModelFamily(`${g.id} ${g.name || ''}`) === kind);
  if (specific) return specific.id;
  if (kind === 'gemini-argon') {
    const shared = list.find(g => g.id === 'gemini' && quotaModelFamily(`${g.id} ${g.name || ''}`) === 'gemini');
    if (shared) return shared.id;
  }
  return kind ? null : list[0].id;
}

function buildQuotaWindowSpecs(groups) {
  const specs = [];
  for (const g of Array.isArray(groups) ? groups : []) {
    if (!g || typeof g.id !== 'string') continue;
    for (const win of ['5h', 'weekly']) {
      const b = g.windows?.[win];
      if (!b?.available || b.disabled === true) continue;
      const endAt = typeof b.resetAt === 'string' ? Date.parse(b.resetAt) : NaN;
      if (!Number.isFinite(endAt)) continue;
      const dur = win === '5h' ? 18000000 : 604800000;
      const remaining =
        typeof b.remaining === 'number' && Number.isFinite(b.remaining) && b.remaining >= 0 && b.remaining <= 1
          ? b.remaining
          : null;
      const idle = remaining !== null && remaining >= 1;
      specs.push({
        id: `${g.id}:${win}`,
        groupId: g.id,
        window: win,
        startAt: endAt - dur,
        endAt,
        resetMinute: Math.round(endAt / 60000),
        remaining,
        idle,
      });
    }
  }
  return specs;
}

function extractUsageRows(raw, conversationId) {
  const trajectory = raw?.trajectory || {};
  const steps = trajectory.steps || [];
  const rows = new Map();
  for (const [index, g] of (trajectory.generatorMetadata || []).entries()) {
    const chat = g?.chatModel;
    const u = chat?.usage;
    if (!u) continue;
    const output = tokenCount(u.outputTokens) ?? 0;
    const cache = requestCacheMetrics(u);
    const uncached = cache?.uncachedTokens ?? tokenCount(u.inputTokens) ?? 0;
    const cacheRead = tokenCount(u.cacheReadTokens) ?? 0;
    const cacheWrite = tokenCount(u.cacheWriteTokens) ?? 0;
    const total = uncached + cacheRead + cacheWrite + output;
    if (total <= 0) continue;

    const planners = (g.stepIndices || [])
      .map(i => (Number.isInteger(i) && i >= 0 ? steps[i] : null))
      .filter(s => /PLANNER_RESPONSE/.test(String(s?.type || '')));
    const times = planners.map(s => parseStamp(s.metadata?.createdAt)).filter(t => t !== null);
    const at = parseStamp(chat.chatStartMetadata?.createdAt) ?? (times.length ? Math.min(...times) : null);

    const identity = u.responseId
      ? `response:${u.apiProvider || ''}:${u.responseId}`
      : u.messageId
        ? `message:${u.apiProvider || ''}:${u.messageId}`
        : `fallback:${conversationId}:${JSON.stringify(g.stepIndices || [index])}:${at ?? 'undated'}`;
    const id = sha256(identity);
    const row = {
      id,
      at,
      model: cleanModel(chat.modelDisplayName || chat.responseModel || u.model || chat.model),
      responseModel: chat.responseModel ? cleanModel(chat.responseModel) : '',
      uncached,
      cacheRead,
      cacheWrite,
      output,
      total,
    };
    const old = rows.get(id);
    if (!old || row.total > old.total) {
      rows.set(id, row);
    }
  }
  return [...rows.values()];
}

function defaultDataDir() {
  return (
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'custom-agy', 'picker', 'data')
  );
}

function legacyPickerDataDirs() {
  return [
    join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'custom-agy', 'data'),
    join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'hover-model-picker', 'data'),
  ];
}

export class QuotaWindowCache {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.loaded = false;
    this.dirty = false;
    this.saveTimer = null;
    this.saving = null;
    this.state = { version: WINDOW_CACHE_VERSION, accounts: {} };
  }

  filePath() {
    return this.dataDir ? join(this.dataDir, WINDOW_CACHE_FILE) : null;
  }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    const path = this.filePath();
    if (!path) return;
    try {
      const text = await readFile(path, 'utf8');
      const parsed = JSON.parse(text);
      if (parsed && parsed.version === WINDOW_CACHE_VERSION && parsed.accounts && typeof parsed.accounts === 'object') {
        const cleanAccounts = {};
        for (const [identity, windows] of Object.entries(parsed.accounts)) {
          if (!identity || !windows || typeof windows !== 'object') continue;
          const cleanWindows = {};
          for (const [winId, bucket] of Object.entries(windows)) {
            if (!bucket || typeof bucket !== 'object' || !Number.isFinite(bucket.resetMinute)) continue;
            const cleanReqs = {};
            if (bucket.requests && typeof bucket.requests === 'object') {
              for (const [reqId, r] of Object.entries(bucket.requests)) {
                if (!r || typeof r !== 'object') continue;
                if (!Number.isFinite(r.at) || !Number.isFinite(r.total) || r.total <= 0) continue;
                const costUsd = typeof r.costUsd === 'number' && Number.isFinite(r.costUsd) && r.costUsd >= 0 ? r.costUsd : null;
                cleanReqs[reqId] = { at: r.at, total: r.total, costUsd };
              }
            }
            cleanWindows[winId] = { resetMinute: Math.round(bucket.resetMinute), requests: cleanReqs };
          }
          cleanAccounts[identity] = cleanWindows;
        }
        this.state = { version: WINDOW_CACHE_VERSION, accounts: cleanAccounts };
      }
    } catch {
      // Missing or corrupted cache starts fresh.
    }
  }

  ensureBucket(identity, spec) {
    const key = identity || '_default';
    let account = this.state.accounts[key];
    if (!account) {
      account = {};
      this.state.accounts[key] = account;
      const keys = Object.keys(this.state.accounts);
      while (keys.length > WINDOW_CACHE_MAX_ACCOUNTS) {
        const oldest = keys.shift();
        if (oldest && oldest !== key) delete this.state.accounts[oldest];
      }
      this.dirty = true;
    }

    let bucket = account[spec.id];
    if (!bucket) {
      bucket = { resetMinute: spec.resetMinute, requests: {} };
      account[spec.id] = bucket;
      this.dirty = true;
      return bucket;
    }

    if (Math.abs(bucket.resetMinute - spec.resetMinute) > WINDOW_RESET_TOLERANCE_MIN) {
      // Cycle rolled over: drop stale requests outside the new window range.
      const kept = {};
      for (const [reqId, r] of Object.entries(bucket.requests)) {
        if (r.at >= spec.startAt && r.at <= spec.endAt) {
          kept[reqId] = r;
        }
      }
      bucket.resetMinute = spec.resetMinute;
      bucket.requests = kept;
      this.dirty = true;
    }
    return bucket;
  }

  upsert(identity, spec, reqId, { at, total, costUsd }) {
    if (!reqId || !Number.isFinite(at) || !Number.isFinite(total) || total <= 0) return;
    if (at < spec.startAt || at > spec.endAt) return;
    const bucket = this.ensureBucket(identity, spec);
    const normalizedCost = typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 ? Number(costUsd.toFixed(6)) : null;
    const prev = bucket.requests[reqId];
    if (!prev || total > prev.total || (prev.costUsd === null && normalizedCost !== null)) {
      bucket.requests[reqId] = { at, total, costUsd: normalizedCost };
      const reqKeys = Object.keys(bucket.requests);
      if (reqKeys.length > WINDOW_CACHE_MAX_REQUESTS) {
        reqKeys
          .sort((a, b) => (bucket.requests[a]?.at || 0) - (bucket.requests[b]?.at || 0))
          .slice(0, reqKeys.length - WINDOW_CACHE_MAX_REQUESTS)
          .forEach(k => delete bucket.requests[k]);
      }
      this.dirty = true;
    }
  }

  summarize(identity, spec) {
    const bucket = this.ensureBucket(identity, spec);
    const acc = { observedTokens: 0, observedCostUsd: 0, pricedTokens: 0, requests: 0 };
    let pruned = false;
    for (const [reqId, r] of Object.entries(bucket.requests)) {
      if (r.at < spec.startAt || r.at > spec.endAt) {
        delete bucket.requests[reqId];
        pruned = true;
        continue;
      }
      acc.observedTokens += r.total;
      if (typeof r.costUsd === 'number' && Number.isFinite(r.costUsd)) {
        acc.observedCostUsd += r.costUsd;
        acc.pricedTokens += r.total;
      }
      acc.requests++;
    }
    if (pruned) this.dirty = true;
    return acc;
  }

  scheduleSave() {
    if (!this.dirty || !this.filePath() || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, 1500);
    this.saveTimer.unref?.();
  }

  async flush() {
    if (!this.dirty) return;
    const path = this.filePath();
    if (!path) return;
    if (this.saving) return this.saving;
    this.dirty = false;
    const payload = JSON.stringify(this.state);
    this.saving = (async () => {
      try {
        await mkdir(this.dataDir, { recursive: true });
        const tmp = `${path}.tmp.${randomUUID()}`;
        await writeFile(tmp, payload, 'utf8');
        await rename(tmp, path);
      } catch {
        this.dirty = true;
      }
    })().finally(() => {
      this.saving = null;
    });
    return this.saving;
  }

  async getTitleConfig() {
    return this.titleManager.getPublicConfig();
  }

  async saveTitleConfig(patch) {
    return this.titleManager.saveConfig(patch);
  }

  async regenerateSessionTitle(conversationId) {
    return this.titleManager.regenerateTitle(conversationId);
  }

  dispose() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    void this.flush();
  }
}

function pulseCalibrationPath() {
  return join(
    homedir(),
    '.gemini',
    'antigravity',
    'sidecar_data',
    'antigravity-pulse',
    'panel',
    'data',
    'usage-v1',
    'quota-calibration-v1.json',
  );
}

export class PickerMetricsCollector {
  constructor({ dataDir = defaultDataDir(), timeZone = 'Asia/Shanghai' } = {}) {
    this.dataDir = dataDir;
    this.timeZone = timeZone;
    this.client = new AntigravityClient();
    this.estimator = new QuotaEstimator(dataDir);
    this.windowCache = new QuotaWindowCache(dataDir);
    this.titleManager = new SessionTitleManager({
      client: this.client,
      statePath: process.env.CUSTOM_AGY_TITLE_STATE_PATH || join(dataDir, 'session-titles-v1.json'),
    });
    this.summaryManager = new SessionSummaryManager({
      client: this.client,
      statePath: process.env.CUSTOM_AGY_SUMMARY_STATE_PATH || join(dataDir, 'session-summaries-v1.json'),
    });
    this.estimatorSeeded = false;

    this.serverPid = null;
    this.identity = null;
    this.identityAt = 0;
    this.identityPending = null;

    this.quota = null;
    this.quotaAt = 0;
    this.quotaPending = null;

    this.contextCache = new Map(); // conversationId -> { context, updatedAt, pending }
    this.records = new Map(); // requestId -> row
    this.recordsVersion = 0;
    this.quotaWindowsCache = { key: null, value: {} };
    this.scannedFingerprints = new Map(); // conversationId -> fingerprint
    this.windowSyncPending = null;
    this.lastWindowSyncAt = 0;
    this.disposed = false;
  }

  async ensureEstimatorLoaded() {
    if (this.estimator.loaded) return;
    if (!this.estimatorSeeded) {
      this.estimatorSeeded = true;
      const seedIfMissing = async (target, candidates) => {
        if (!target) return;
        const exists = await stat(target).then(s => s.isFile()).catch(() => false);
        if (exists) return;
        for (const seed of candidates) {
          if (!seed || seed === target) continue;
          const hasSeed = await stat(seed).then(s => s.isFile()).catch(() => false);
          if (!hasSeed) continue;
          try {
            await mkdir(this.dataDir, { recursive: true });
            await copyFile(seed, target);
            return;
          } catch {}
        }
      };
      const legacyDirs = legacyPickerDataDirs();
      await seedIfMissing(this.estimator.filePath(), [
        ...legacyDirs.map(d => join(d, 'quota-calibration-v1.json')),
        pulseCalibrationPath(),
      ]);
      await seedIfMissing(
        this.windowCache.filePath(),
        legacyDirs.map(d => join(d, WINDOW_CACHE_FILE))
      );
    }
    await Promise.all([this.estimator.load(), this.windowCache.load()]);
  }

  resetForIdentity(nextIdentity) {
    this.identityAt = Date.now();
    if (nextIdentity === this.identity) return false;
    this.identity = nextIdentity;
    this.quota = null;
    this.quotaAt = 0;
    this.contextCache.clear();
    this.records.clear();
    this.recordsVersion++;
    this.quotaWindowsCache = { key: null, value: {} };
    this.scannedFingerprints.clear();
    this.lastWindowSyncAt = 0;
    this.client.resetTrajectories?.();
    return true;
  }

  async refreshIdentity(force = false) {
    if (!force && this.identityAt > 0 && Date.now() - this.identityAt < 60000) return false;
    if (this.identityPending) return this.identityPending;
    this.identityPending = (async () => {
      const user = await this.client.call('GetUserStatus');
      const email = user?.userStatus?.email;
      const next = email ? sha256(email) : null;
      return this.resetForIdentity(next);
    })().finally(() => {
      this.identityPending = null;
    });
    return this.identityPending;
  }

  async refreshQuota(force = false) {
    let checked = false;
    if (!force && this.quota && Date.now() - this.quotaAt < 180000) {
      if (this.quotaPending) return this.quotaPending;
      const changed = await this.refreshIdentity(false);
      if (!changed && this.quota) return;
      checked = true;
    }
    if (this.quotaPending) return this.quotaPending;
    if (!checked) await this.refreshIdentity(true);
    if (this.quotaPending) return this.quotaPending;
    this.quotaPending = (async () => {
      const res = await this.client.call('RetrieveUserQuotaSummary', force ? { forceRefresh: true } : {});
      this.quota = quotaMetrics(res);
      this.quotaAt = Date.now();
    })().finally(() => {
      this.quotaPending = null;
    });
    return this.quotaPending;
  }

  mergeRows(rows) {
    if (!Array.isArray(rows) || !rows.length) return;
    const cutoff = Date.now() - 8 * 86400 * 1000;
    let changed = false;
    for (const row of rows) {
      if (row.at !== null && row.at < cutoff) continue;
      const prev = this.records.get(row.id);
      if (!prev || row.total > prev.total) {
        this.records.set(row.id, row);
        changed = true;
      }
    }
    if (this.records.size > 20000) {
      for (const [id, row] of this.records) {
        if (this.records.size <= 16000) break;
        if (row.at !== null && row.at < cutoff) {
          this.records.delete(id);
          changed = true;
        }
      }
    }
    if (changed) this.recordsVersion++;
  }

  async readContext(conversationId, force = false) {
    if (!conversationId || !GUID.test(conversationId)) return { context: null, summary: null };
    const id = conversationId.toLowerCase();
    let entry = this.contextCache.get(id);
    if (entry?.pending) return entry.pending;
    if (!force && entry && Date.now() - entry.updatedAt < 8000) {
      return { context: entry.context, summary: entry.summary };
    }
    entry ||= { context: null, summary: null, updatedAt: 0, pending: null };
    this.contextCache.set(id, entry);
    if (this.contextCache.size > 24) {
      const oldestKey = this.contextCache.keys().next().value;
      if (oldestKey && oldestKey !== id) this.contextCache.delete(oldestKey);
    }

    entry.pending = (async () => {
      const raw = await this.client.trajectory(id, { force });
      void this.titleManager?.onTrajectory(id, raw).catch(() => {});
      const metrics = trajectoryMetrics(raw);
      const rows = extractUsageRows(raw, id);
      this.mergeRows(rows);
      const costUsd = sumUsageRowsCostUsd(rows, {
        timeZone: this.timeZone,
        aliases: this.getModelAliases(rows),
      });
      entry.context = metrics.context || null;
      entry.summary = buildConversationSummary(metrics, { costUsd });
      entry.updatedAt = Date.now();
      return { context: entry.context, summary: entry.summary };
    })()
      .catch(() => ({ context: entry.context, summary: entry.summary }))
      .finally(() => {
        entry.pending = null;
      });
    return entry.pending;
  }

  async getConversationDetails({ conversationId = null, force = false } = {}) {
    if (!conversationId || !GUID.test(conversationId)) {
      return { conversationId: null, summary: null, turns: [], error: '当前会话尚无统计数据' };
    }
    const id = conversationId.toLowerCase();
    try {
      await this.client.discover();
      const raw = await this.client.trajectory(id, { force });
      const stats = buildConversationStats(raw, {
        timeZone: this.timeZone,
        aliases: this.getModelAliases(),
      });
      const entry = this.contextCache.get(id);
      if (entry) {
        entry.summary = stats.summary;
        entry.updatedAt = Date.now();
      }
      return {
        conversationId: id,
        summary: stats.summary,
        turns: stats.turns,
        error: null,
      };
    } catch (e) {
      return {
        conversationId: id,
        summary: this.contextCache.get(id)?.summary || null,
        turns: [],
        error: e?.message || '无法获取会话详情',
      };
    }
  }

  triggerWindowSync(force = false) {
    if (this.disposed || this.windowSyncPending) return;
    if (!force && Date.now() - this.lastWindowSyncAt < 300000) return;
    const startIdentity = this.identity;
    this.windowSyncPending = (async () => {
      try {
        const res = await this.client.call('GetAllCascadeTrajectories', { excludeSubtrajectories: false });
        if (this.disposed || this.identity !== startIdentity) return;
        const summaries = res?.trajectorySummaries || {};
        this.client.reader?.ingestSummaries?.(summaries);

        const cutoff = Date.now() - 8 * 86400 * 1000;
        const merged = new Map();
        for (const [id, s] of Object.entries(summaries)) {
          const lower = id.toLowerCase();
          const modifiedMs = Date.parse(s?.lastModifiedTime || '') || 0;
          if (GUID.test(lower) && modifiedMs >= cutoff) {
            merged.set(lower, { id: lower, summary: s, modifiedMs });
          }
        }
        try {
          const convDir = join(homedir(), '.gemini', 'antigravity', 'conversations');
          const files = await readdir(convDir);
          for (const file of files) {
            const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|pb)$/i.exec(file);
            if (!match) continue;
            const lower = match[1].toLowerCase();
            if (merged.has(lower)) continue;
            try {
              const st = await stat(join(convDir, file));
              if (st.mtimeMs >= cutoff) {
                merged.set(lower, {
                  id: lower,
                  summary: {
                    lastModifiedTime: new Date(st.mtimeMs).toISOString(),
                    status: 'CASCADE_RUN_STATUS_IDLE',
                  },
                  modifiedMs: st.mtimeMs,
                });
              }
            } catch {}
          }
        } catch {}
        const recent = [...merged.values()]
          .sort((a, b) => b.modifiedMs - a.modifiedMs)
          .slice(0, 80);

        for (const item of recent) {
          if (this.disposed || this.identity !== startIdentity) return;
          const s = item.summary || {};
          const fp = JSON.stringify([s.stepCount, s.lastModifiedTime, s.status, s.lastUserInputStepIndex]);
          const settled = /IDLE|DONE|COMPLETED|CANCELLED|CANCELED|STOPPED|FAILED|ERROR/.test(String(s.status || ''));
          if (settled && this.scannedFingerprints.get(item.id) === fp) continue;
          try {
            const raw = await this.client.trajectory(item.id, {
              summary: s,
              usageOnly: true,
              isCurrent: () => !this.disposed && this.identity === startIdentity,
            });
            if (this.disposed || this.identity !== startIdentity) return;
            this.mergeRows(extractUsageRows(raw, item.id));
            this.scannedFingerprints.set(item.id, fp);
          } catch {
            // Skip unreadable/oversized historical conversations gracefully.
          }
          await new Promise(r => setTimeout(r, 30));
        }
        this.lastWindowSyncAt = Date.now();
        if (this.quota?.length) {
          this.computeQuotaWindows(this.quota);
        }
      } catch {
        // Retry on next cycle.
      }
    })().finally(() => {
      this.windowSyncPending = null;
    });
  }

  getModelAliases(extraRows = []) {
    const models = [];
    for (const r of this.records.values()) models.push(r.model);
    for (const r of extraRows) {
      if (r?.model) models.push(r.model);
    }
    return pricing.buildShortAliases(models);
  }

  computeQuotaWindows(groups) {
    if (!Array.isArray(groups) || !groups.length) return {};
    const cacheKey = `${this.identity || ''}|${this.recordsVersion}|${this.quotaAt}`;
    if (this.quotaWindowsCache.key === cacheKey) {
      return this.quotaWindowsCache.value;
    }
    const specs = buildQuotaWindowSpecs(groups);
    if (!specs.length) return {};

    const aliases = this.getModelAliases();

    for (const spec of specs) {
      this.windowCache.ensureBucket(this.identity, spec);
    }

    for (const row of this.records.values()) {
      if (row.at === null) continue;
      const gid = classifyQuotaGroupId(groups, row.model);
      if (!gid) continue;
      const day = dateKey(row.at, this.timeZone);
      const cost = pricing.requestCostUsd(row, day, aliases);
      for (const spec of specs) {
        if (spec.groupId !== gid) continue;
        if (row.at < spec.startAt || row.at > spec.endAt) continue;
        this.windowCache.upsert(this.identity, spec, row.id, {
          at: row.at,
          total: row.total,
          costUsd: cost,
        });
      }
    }

    const out = {};
    for (const spec of specs) {
      const c = this.windowCache.summarize(this.identity, spec);
      if (!c || !c.requests) continue;
      const est = this.estimator.estimate(this.identity, spec, c, { allowUpdate: true });
      const usedFraction = typeof est.usedFraction === 'number' ? est.usedFraction : null;
      const observedCostUsd =
        typeof est.observedCostUsd === 'number' && Number.isFinite(est.observedCostUsd)
          ? est.observedCostUsd
          : c.observedCostUsd > 0
            ? Number(c.observedCostUsd.toFixed(6))
            : null;
      let estimatedFullUsd =
        typeof est.estimatedFullUsd === 'number' && Number.isFinite(est.estimatedFullUsd)
          ? est.estimatedFullUsd
          : null;
      if (estimatedFullUsd === null && observedCostUsd !== null && observedCostUsd > 0 && usedFraction !== null && usedFraction >= 0.05) {
        estimatedFullUsd = Number((observedCostUsd / usedFraction).toFixed(6));
      }
      out[spec.id] = {
        observedTokens: est.observedTokens,
        observedCostUsd,
        estimatedFullUsd,
        estimatedFullTokens: est.estimatedFullTokens,
        requests: est.requests,
        usedFraction,
      };
    }
    this.windowCache.scheduleSave();
    this.quotaWindowsCache = { key: cacheKey, value: out };
    return out;
  }

  async getSnapshot({ conversationId = null, force = false, quotaRefresh = false } = {}) {
    await this.ensureEstimatorLoaded();
    let connection = 'live';
    let error = null;
    let context = null;
    let summary = null;

    try {
      const server = await this.client.discover();
      if (server.pid !== this.serverPid) {
        this.serverPid = server.pid;
        this.quota = null;
        this.quotaAt = 0;
        this.identity = null;
        this.identityAt = 0;
        this.contextCache.clear();
        this.records.clear();
        this.recordsVersion++;
        this.quotaWindowsCache = { key: null, value: {} };
        this.scannedFingerprints.clear();
        this.lastWindowSyncAt = 0;
      }

      if (this.identity === null) {
        await this.refreshIdentity(true).catch(() => {});
      }

      const quotaTask = this.refreshQuota(force || quotaRefresh).catch(e => {
        connection = this.quota ? 'stale' : 'offline';
        error = e?.message || 'Quota unavailable';
      });
      const convTask =
        conversationId && GUID.test(conversationId)
          ? this.readContext(conversationId, force)
          : Promise.resolve({ context: null, summary: null });

      const [, conv] = await Promise.all([quotaTask, convTask]);
      context = conv?.context || null;
      summary = conv?.summary || null;

      this.triggerWindowSync(force);
    } catch (e) {
      connection = this.quota ? 'stale' : 'offline';
      error = e?.message || 'Antigravity local API unavailable';
    }

    const groups = this.quota || [];
    const quotaWindows = this.computeQuotaWindows(groups);

    return {
      connection,
      error,
      context,
      summary,
      groups,
      quotaWindows,
      quotaUpdatedAt: this.quotaAt ? new Date(this.quotaAt).toISOString() : null,
      windowSyncing: Boolean(this.windowSyncPending),
    };
  }

  async getTitleConfig() {
    return this.titleManager.getPublicConfig();
  }

  async saveTitleConfig(patch) {
    return this.titleManager.saveConfig(patch);
  }

  async regenerateSessionTitle(conversationId) {
    return this.titleManager.regenerateTitle(conversationId);
  }

  async getSessionSummary(conversationId) {
    return this.summaryManager.getSummary(conversationId);
  }

  async generateSessionSummary(conversationId) {
    return this.summaryManager.generateSummary(conversationId);
  }

  dispose() {
    this.disposed = true;
    this.titleManager?.dispose();
    this.summaryManager?.dispose();
    this.windowCache.dispose();
    this.estimator.dispose();
  }
}
