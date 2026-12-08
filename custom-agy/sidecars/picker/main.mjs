import { readFile, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PickerMetricsCollector } from './collector.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INJECTED_PATH = join(__dirname, 'injected.js');
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const BINDING_NAME = '__agHoverModelPickerCall';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function profileDir() {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Antigravity');
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Antigravity');
}

function jsonGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: 'GET' }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 1048576) req.destroy(new Error('CDP response too large'));
      });
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('CDP timeout')));
    req.end();
  });
}

function isValidTarget(target, port) {
  try {
    const page = new URL(target.url);
    const ws = new URL(target.webSocketDebuggerUrl);
    return (
      target.type === 'page' &&
      ['http:', 'https:'].includes(page.protocol) &&
      LOOPBACK.has(page.hostname) &&
      ws.protocol === 'ws:' &&
      LOOPBACK.has(ws.hostname) &&
      Number(ws.port) === port
    );
  } catch {
    return false;
  }
}

function targetOrigin(target) {
  return new URL(target.url).origin;
}

function buildGuardedSource(origin, source) {
  return `if (location.origin === ${JSON.stringify(origin)}) {\n${source}\n}`;
}

async function discoverTargets() {
  const portFile = join(profileDir(), 'DevToolsActivePort');
  const text = await readFile(portFile, 'utf8');
  const port = Number(text.split(/\r?\n/)[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
  const targets = await jsonGet(port, '/json/list');
  if (!Array.isArray(targets)) return [];
  return targets.filter(t => isValidTarget(t, port));
}

class CdpSession {
  constructor(url, { origin = '', onEvent = null, onClose = null } = {}) {
    this.url = url;
    this.origin = origin;
    this.onEvent = onEvent;
    this.onClose = onClose;
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
    this.ws = null;
    this.scriptId = null;
    this.frameId = null;
    this.contexts = new Set();
    this.contextCandidates = new Map();
    this.generation = 0;
    this.inflight = 0;
    this.heartbeatFailures = 0;
    this.ensurePromise = null;
    this.ensureQueued = false;
  }

  async open() {
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener('message', event => {
      try {
        if (typeof event.data !== 'string' || event.data.length > 2097152) return;
        const msg = JSON.parse(event.data);
        if (msg.id && this.pending.has(msg.id)) {
          const item = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(item.timer);
          if (msg.error) item.reject(new Error(msg.error.message || 'CDP error'));
          else item.resolve(msg.result || {});
        } else if (msg.method) {
          this.onEvent?.(msg);
        }
      } catch {}
    });
    this.ws.addEventListener('close', () => this.cleanup());
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.close();
        reject(new Error('CDP open timeout'));
      }, 4000);
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener('error', () => { clearTimeout(timer); this.close(); reject(new Error('CDP open error')); }, { once: true });
    });
    return this;
  }

  send(method, params = {}) {
    if (this.closed || this.ws?.readyState !== 1) return Promise.reject(new Error('CDP closed'));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 6000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  cleanup() {
    if (this.closed) return;
    this.closed = true;
    this.contexts.clear();
    this.contextCandidates.clear();
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('CDP closed'));
    }
    this.pending.clear();
    this.onClose?.();
  }

  close() {
    this.cleanup();
    try { this.ws?.close(); } catch {}
  }
}

const collector = new PickerMetricsCollector();
const sessions = new Map();
let shuttingDown = false;
let syncing = false;
let scriptSource = '';
let scriptStatKey = '';

function latestContextId(session) {
  let latest = null;
  for (const id of session.contexts) latest = id;
  return latest;
}

async function ensureInjected(session, { force = false, contextId = null } = {}) {
  if (shuttingDown || session.closed || !scriptSource) return false;
  if (session.ensurePromise) {
    if (force) session.ensureQueued = true;
    return session.ensurePromise;
  }

  const run = async () => {
    const ctxId = contextId ?? latestContextId(session);
    const evalParams = Number.isSafeInteger(ctxId) ? { contextId: ctxId } : {};

    if (!force) {
      const probe = await session.send('Runtime.evaluate', {
        expression: `(() => ({
          origin: location.origin,
          active: Boolean(window.__agHoverModelPicker?.active),
          bridge: Boolean(window.__agHoverModelPickerBridge),
          binding: typeof window[${JSON.stringify(BINDING_NAME)}] === 'function',
        }))()`,
        returnByValue: true,
        ...evalParams,
      });
      if (probe.exceptionDetails) throw new Error('Probe evaluation failed');
      const status = probe.result?.value;
      if (!status || status.origin !== session.origin) return false;
      if (!status.binding) {
        await session.send('Runtime.addBinding', { name: BINDING_NAME });
      }
      if (status.active && status.bridge) return true;
    } else {
      await session.send('Runtime.addBinding', { name: BINDING_NAME });
    }

    const res = await session.send('Runtime.evaluate', {
      expression: buildGuardedSource(session.origin, scriptSource),
      returnByValue: false,
      ...evalParams,
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Inject evaluation failed';
      throw new Error(desc);
    }
    return true;
  };

  session.ensurePromise = run().finally(() => {
    session.ensurePromise = null;
    if (session.ensureQueued && !shuttingDown && !session.closed) {
      session.ensureQueued = false;
      void ensureInjected(session, { force: true }).catch(() => {});
    }
  });
  return session.ensurePromise;
}

function handleSessionEvent(session, msg) {
  if (shuttingDown || session.closed) return;
  const p = msg.params || {};

  if (msg.method === 'Page.frameNavigated' && p.frame && !p.frame.parentId) {
    const replaced = session.frameId !== p.frame.id;
    session.generation++;
    session.frameId = p.frame.id;
    session.contexts.clear();
    const trusted = p.frame.url === session.origin || p.frame.url?.startsWith(`${session.origin}/`);
    if (replaced && trusted) {
      for (const [id, ctx] of session.contextCandidates.entries()) {
        if (ctx.frameId === session.frameId && ctx.origin === session.origin) {
          session.contexts.add(id);
        }
      }
      if (session.contexts.size > 0) {
        void ensureInjected(session).catch(() => {});
      }
    }
    return;
  }

  if (msg.method === 'Runtime.executionContextCreated') {
    if (p.context?.auxData?.isDefault) {
      session.contextCandidates.set(p.context.id, {
        frameId: p.context.auxData.frameId,
        origin: p.context.origin,
      });
      if (session.contextCandidates.size > 32) {
        session.contextCandidates.delete(session.contextCandidates.keys().next().value);
      }
      if (p.context.auxData.frameId === session.frameId && p.context.origin === session.origin) {
        session.contexts.add(p.context.id);
        void ensureInjected(session, { contextId: p.context.id }).catch(() => {});
      }
    }
    return;
  }

  if (msg.method === 'Runtime.executionContextsCleared') {
    session.generation++;
    session.contexts.clear();
    session.contextCandidates.clear();
    return;
  }

  if (msg.method === 'Runtime.executionContextDestroyed') {
    if (session.contexts.has(p.executionContextId)) session.generation++;
    session.contexts.delete(p.executionContextId);
    session.contextCandidates.delete(p.executionContextId);
    return;
  }

  if (msg.method === 'Runtime.bindingCalled') {
    void handleBindingCall(session, p);
  }
}

async function handleBindingCall(session, params) {
  if (shuttingDown || session.closed) return;
  if (params?.name !== BINDING_NAME) return;
  if (session.contexts.size > 0 && Number.isSafeInteger(params.executionContextId) && !session.contexts.has(params.executionContextId)) {
    return;
  }
  if (typeof params.payload !== 'string' || params.payload.length > 16384) return;

  let req;
  try {
    req = JSON.parse(params.payload);
  } catch {
    return;
  }
  if (!Number.isSafeInteger(req?.id) || req.id < 1) return;

  const generation = session.generation;
  const ctxId = Number.isSafeInteger(params.executionContextId) ? params.executionContextId : null;
  const isCurrent = () =>
    !shuttingDown &&
    !session.closed &&
    session.generation === generation &&
    (ctxId === null || session.contexts.size === 0 || session.contexts.has(ctxId));

  const reply = async payload => {
    if (!isCurrent()) return;
    try {
      await session.send('Runtime.evaluate', {
        expression: `window.__agHoverModelPickerBridge?.resolve(${req.id},${JSON.stringify(payload)})`,
        ...(ctxId !== null ? { contextId: ctxId } : {}),
      });
    } catch {}
  };

  if (session.inflight >= 6) {
    await reply({ connection: 'stale', error: null, context: null, groups: [], quotaWindows: {}, transient: true });
    return;
  }

  session.inflight++;
  try {
    if (req.type === 'metrics') {
      const rawInput = req.input && typeof req.input === 'object' ? req.input : {};
      const conversationId =
        typeof rawInput.conversationId === 'string' && GUID.test(rawInput.conversationId)
          ? rawInput.conversationId
          : null;
      const result = await collector.getSnapshot({
        conversationId,
        force: rawInput.force === true,
        quotaRefresh: rawInput.quotaRefresh === true,
      });
      await reply(result);
    } else if (req.type === 'details') {
      const rawInput = req.input && typeof req.input === 'object' ? req.input : {};
      const conversationId =
        typeof rawInput.conversationId === 'string' && GUID.test(rawInput.conversationId)
          ? rawInput.conversationId
          : null;
      const result = await collector.getConversationDetails({
        conversationId,
        force: rawInput.force === true,
      });
      await reply(result);
    } else if (req.type === 'get_title_config') {
      const result = await collector.getTitleConfig();
      await reply({ ok: true, ...result });
    } else if (req.type === 'save_title_config') {
      const rawInput = req.input && typeof req.input === 'object' ? req.input : {};
      const result = await collector.saveTitleConfig(rawInput);
      await reply({ ok: true, ...result });
    } else if (req.type === 'regenerate_title') {
      const rawInput = req.input && typeof req.input === 'object' ? req.input : {};
      const conversationId =
        typeof rawInput.conversationId === 'string' && GUID.test(rawInput.conversationId)
          ? rawInput.conversationId
          : null;
      const result = await collector.regenerateSessionTitle(conversationId);
      await reply(result);
    } else if (req.type === 'get_session_summary') {
      const rawInput = req.input && typeof req.input === 'object' ? req.input : {};
      const conversationId =
        typeof rawInput.conversationId === 'string' && GUID.test(rawInput.conversationId)
          ? rawInput.conversationId
          : null;
      const result = await collector.getSessionSummary(conversationId);
      await reply(result);
    } else if (req.type === 'generate_session_summary') {
      const rawInput = req.input && typeof req.input === 'object' ? req.input : {};
      const conversationId =
        typeof rawInput.conversationId === 'string' && GUID.test(rawInput.conversationId)
          ? rawInput.conversationId
          : null;
      const result = await collector.generateSessionSummary(conversationId);
      await reply(result);
    } else {
      await reply({ error: 'Unsupported request' });
    }
  } catch (err) {
    await reply({
      connection: 'offline',
      error: err?.message || 'Metrics unavailable',
      context: null,
      groups: [],
      quotaWindows: {},
      transient: true,
    });
  } finally {
    session.inflight--;
  }
}

async function detachSession(session, { disposeUi = false } = {}) {
  if (!session) return;
  if (disposeUi && !session.closed) {
    const cleanupExpr = 'try { window.__agHoverModelPicker?.dispose?.(); } catch {}';
    try { await session.send('Runtime.evaluate', { expression: cleanupExpr }); } catch {}
  }
  try {
    if (session.scriptId) {
      await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.scriptId });
    }
  } catch {}
  try {
    if (disposeUi) {
      await session.send('Runtime.removeBinding', { name: BINDING_NAME });
    }
  } catch {}
  session.close();
}

async function attachTarget(target) {
  if (sessions.has(target.id) || shuttingDown) return;
  const origin = targetOrigin(target);
  const session = new CdpSession(target.webSocketDebuggerUrl, {
    origin,
    onEvent: msg => handleSessionEvent(session, msg),
    onClose: () => {
      if (sessions.get(target.id) === session) {
        sessions.delete(target.id);
      }
    },
  });
  sessions.set(target.id, session);
  try {
    await session.open();
    const tree = await session.send('Page.getFrameTree');
    session.frameId = tree?.frameTree?.frame?.id || null;
    if (!session.frameId) throw new Error('Main frame unavailable');
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    await session.send('Runtime.addBinding', { name: BINDING_NAME });
    const guarded = buildGuardedSource(origin, scriptSource);
    const added = await session.send('Page.addScriptToEvaluateOnNewDocument', { source: guarded });
    session.scriptId = added?.identifier || null;
    await ensureInjected(session, { force: true });
  } catch {
    if (sessions.get(target.id) === session) {
      sessions.delete(target.id);
    }
    await detachSession(session, { disposeUi: false });
  }
}

async function reconcileSession(id, session, sourceChanged) {
  if (session.closed) {
    sessions.delete(id);
    return;
  }
  try {
    if (sourceChanged) {
      try {
        await session.send('Runtime.evaluate', { expression: 'try { window.__agHoverModelPicker?.dispose?.(); } catch {}' });
      } catch {}
      if (session.scriptId) {
        await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.scriptId });
      }
      const guarded = buildGuardedSource(session.origin, scriptSource);
      const added = await session.send('Page.addScriptToEvaluateOnNewDocument', { source: guarded });
      session.scriptId = added?.identifier || null;
    }

    if (!session.contexts.size) {
      const tree = await session.send('Page.getFrameTree');
      session.frameId = tree?.frameTree?.frame?.id || session.frameId;
      session.contextCandidates.clear();
      await session.send('Runtime.disable');
      await session.send('Runtime.enable');
      await session.send('Runtime.addBinding', { name: BINDING_NAME });
    }

    await ensureInjected(session, { force: sourceChanged });
    session.heartbeatFailures = 0;
  } catch (err) {
    if (!session.closed && String(err?.message || '').startsWith('CDP timeout:')) {
      session.heartbeatFailures++;
      if (session.heartbeatFailures < 2) return;
    }
    if (sessions.get(id) === session) {
      sessions.delete(id);
    }
    await detachSession(session, { disposeUi: false });
  }
}

async function sync() {
  if (shuttingDown || syncing) return;
  syncing = true;
  try {
    let sourceChanged = false;
    const st = await stat(INJECTED_PATH);
    const nextStatKey = `${st.mtimeMs}:${st.size}`;
    if (!scriptSource || nextStatKey !== scriptStatKey) {
      const nextSource = await readFile(INJECTED_PATH, 'utf8');
      sourceChanged = scriptSource !== '' && nextSource !== scriptSource;
      scriptSource = nextSource;
      scriptStatKey = nextStatKey;
    }

    const targets = await discoverTargets();
    const targetById = new Map(targets.map(t => [t.id, t]));

    for (const [id, session] of [...sessions.entries()]) {
      const target = targetById.get(id);
      if (!target || session.closed || session.origin !== targetOrigin(target)) {
        sessions.delete(id);
        await detachSession(session, { disposeUi: false });
      } else {
        await reconcileSession(id, session, sourceChanged);
      }
    }

    for (const target of targets) {
      if (!sessions.has(target.id)) {
        await attachTarget(target);
      }
    }
  } catch {
    // Host debugging port may not be ready yet; retry on next tick.
  } finally {
    syncing = false;
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(timer);
  collector.dispose();
  await Promise.allSettled(
    Array.from(sessions.values()).map(s => detachSession(s, { disposeUi: true }))
  );
  sessions.clear();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await sync();
const timer = setInterval(sync, 15000);
