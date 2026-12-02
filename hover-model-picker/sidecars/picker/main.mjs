import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INJECTED_PATH = join(__dirname, 'injected.js');
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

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
  constructor(url, onClose) {
    this.url = url;
    this.onClose = onClose;
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
    this.ws = null;
  }

  async open() {
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener('message', event => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.id && this.pending.has(msg.id)) {
          const item = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(item.timer);
          if (msg.error) item.reject(new Error(msg.error.message || 'CDP error'));
          else item.resolve(msg.result || {});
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
      }, 4000);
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

const sessions = new Map();
let shuttingDown = false;
let scriptSource = '';

async function attachTarget(target) {
  if (sessions.has(target.id) || shuttingDown) return;
  const session = new CdpSession(target.webSocketDebuggerUrl, () => {
    sessions.delete(target.id);
  });
  sessions.set(target.id, session);
  try {
    await session.open();
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    await session.send('Page.addScriptToEvaluateOnNewDocument', { source: scriptSource });
    await session.send('Runtime.evaluate', { expression: scriptSource, returnByValue: false });
  } catch {
    session.close();
    sessions.delete(target.id);
  }
}

async function sync() {
  if (shuttingDown) return;
  try {
    scriptSource = await readFile(INJECTED_PATH, 'utf8');
    const targets = await discoverTargets();
    const activeIds = new Set(targets.map(t => t.id));
    for (const [id, session] of sessions.entries()) {
      if (!activeIds.has(id)) {
        session.close();
        sessions.delete(id);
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
  const cleanupExpr = 'try { window.__agHoverModelPicker?.dispose?.(); } catch {}';
  await Promise.allSettled(
    Array.from(sessions.values()).map(async s => {
      try { await s.send('Runtime.evaluate', { expression: cleanupExpr }); } catch {}
      s.close();
    })
  );
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await sync();
const timer = setInterval(sync, 5000);
