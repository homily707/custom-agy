import { readFile } from 'node:fs/promises';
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
  constructor(url, { onEvent = null, onClose = null } = {}) {
    this.url = url;
    this.onEvent = onEvent;
    this.onClose = onClose;
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
    this.ws = null;
    this.scriptId = null;
    this.inflight = 0;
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
let scriptSource = '';

async function handleBindingCall(session, params) {
  if (shuttingDown || session.closed) return;
  if (params?.name !== BINDING_NAME) return;
  if (typeof params.payload !== 'string' || params.payload.length > 4096) return;

  let req;
  try {
    req = JSON.parse(params.payload);
  } catch {
    return;
  }
  if (!Number.isSafeInteger(req?.id) || req.id < 1) return;

  const reply = async payload => {
    if (shuttingDown || session.closed) return;
    try {
      await session.send('Runtime.evaluate', {
        expression: `window.__agHoverModelPickerBridge?.resolve(${req.id},${JSON.stringify(payload)})`,
        ...(Number.isSafeInteger(params.executionContextId) ? { contextId: params.executionContextId } : {}),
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

async function attachTarget(target) {
  if (sessions.has(target.id) || shuttingDown) return;
  const session = new CdpSession(target.webSocketDebuggerUrl, {
    onEvent: msg => {
      if (msg.method === 'Runtime.bindingCalled') {
        void handleBindingCall(session, msg.params);
      }
    },
    onClose: () => {
      sessions.delete(target.id);
    },
  });
  sessions.set(target.id, session);
  try {
    await session.open();
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    await session.send('Runtime.addBinding', { name: BINDING_NAME });
    const added = await session.send('Page.addScriptToEvaluateOnNewDocument', { source: scriptSource });
    session.scriptId = added?.identifier || null;
    await session.send('Runtime.evaluate', { expression: scriptSource, returnByValue: false });
  } catch {
    session.close();
    sessions.delete(target.id);
  }
}

async function sync() {
  if (shuttingDown) return;
  try {
    const nextSource = await readFile(INJECTED_PATH, 'utf8');
    const sourceChanged = scriptSource !== '' && nextSource !== scriptSource;
    scriptSource = nextSource;

    const targets = await discoverTargets();
    const activeIds = new Set(targets.map(t => t.id));
    for (const [id, session] of sessions.entries()) {
      if (!activeIds.has(id)) {
        session.close();
        sessions.delete(id);
      } else if (sourceChanged) {
        try {
          if (session.scriptId) {
            await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.scriptId });
          }
          const added = await session.send('Page.addScriptToEvaluateOnNewDocument', { source: scriptSource });
          session.scriptId = added?.identifier || null;
          await session.send('Runtime.evaluate', { expression: scriptSource, returnByValue: false });
        } catch {
          session.close();
          sessions.delete(id);
        }
      }
    }
    for (const target of targets) {
      if (!sessions.has(target.id)) {
        await attachTarget(target);
      }
    }
  } catch {
    // Host debugging port may not be ready yet; retry on next tick.
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(timer);
  collector.dispose();
  const cleanupExpr = 'try { window.__agHoverModelPicker?.dispose?.(); } catch {}';
  await Promise.allSettled(
    Array.from(sessions.values()).map(async s => {
      try { await s.send('Runtime.evaluate', { expression: cleanupExpr }); } catch {}
      try { if (s.scriptId) await s.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: s.scriptId }); } catch {}
      try { await s.send('Runtime.removeBinding', { name: BINDING_NAME }); } catch {}
      s.close();
    })
  );
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await sync();
const timer = setInterval(sync, 5000);
