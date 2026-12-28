(function boot() {
  'use strict';

  const VERSION = '0.4.3';
  const GLOBAL_KEY = '__agHoverModelPicker';
  const BRIDGE_KEY = '__agHoverModelPickerBridge';
  const BINDING_NAME = '__agHoverModelPickerCall';
  const HOST_ATTR = 'data-ag-hover-model-picker';
  const CTX_CHIP_ATTR = 'data-ag-hmp-ctx';
  const STATS_BAR_ATTR = 'data-ag-hmp-stats';
  const SUMMARY_BTN_ATTR = 'data-ag-hmp-summary';
  const REPO_WRAP_ATTR = 'data-ag-hmp-repo-wrap';
  const REPO_SRC_ATTR = 'data-ag-hmp-repo-src';
  const REPO_STYLE_ID = 'ag-hmp-repo-style';

  if (window !== window.top) return;
  if (!document.documentElement) {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
    return;
  }
  if (window[GLOBAL_KEY]?.version === VERSION && window[GLOBAL_KEY]?.active) return;
  try { window[GLOBAL_KEY]?.dispose?.(); } catch {}

  const TRIGGER_SELECTOR = '[data-testid="model-selector-trigger"], button[aria-label^="Select model"]';
  const ORCHESTRATOR_RE = /\borchestrator\b/i;
  const TIER_RE = /^(.*?)\s*\((off|minimal|low|medium|high|xhigh|extra|max)(?:\s+thinking)?\)$/i;
  const TIER_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'extra', 'max'];
  const TIER_SHORT = {
    off: 'Off',
    minimal: 'Min',
    low: 'Low',
    medium: 'Med',
    high: 'High',
    xhigh: 'XHigh',
    extra: 'Extra',
    max: 'Max',
  };
  const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // --- CDP Bridge (renderer -> sidecar) ------------------------------------
  const bridgePending = new Map();
  let bridgeSeq = 0;

  function callSidecar(type, input, timeoutMs = 10000) {
    return new Promise(resolve => {
      if (typeof window[BINDING_NAME] !== 'function') {
        resolve({ connection: 'offline', error: '插件后台未连接', context: null, groups: [], quotaWindows: {} });
        return;
      }
      if (bridgePending.size >= 6) {
        resolve({ connection: 'stale', error: '请求队列已满，请稍后重试', context: null, groups: [], quotaWindows: {}, transient: true });
        return;
      }
      const id = ++bridgeSeq;
      const timer = setTimeout(() => {
        bridgePending.delete(id);
        resolve({ connection: 'stale', error: '后台响应超时', context: null, groups: [], quotaWindows: {}, transient: true });
      }, timeoutMs);
      bridgePending.set(id, { resolve, timer });
      try {
        window[BINDING_NAME](JSON.stringify({ id, type, input }));
      } catch {
        clearTimeout(timer);
        bridgePending.delete(id);
        resolve({ connection: 'offline', error: '插件后台未连接', context: null, groups: [], quotaWindows: {} });
      }
    });
  }

  window[BRIDGE_KEY] = {
    resolve(id, result) {
      const item = bridgePending.get(id);
      if (!item) return;
      clearTimeout(item.timer);
      bridgePending.delete(id);
      item.resolve(result);
    },
    dispose() {
      for (const item of bridgePending.values()) {
        clearTimeout(item.timer);
        item.resolve({ connection: 'offline', error: null, context: null, groups: [], quotaWindows: {} });
      }
      bridgePending.clear();
      delete window[BRIDGE_KEY];
    },
  };

  // --- Shared formatting & quota helpers -----------------------------------
  const pct = n => (typeof n === 'number' && Number.isFinite(n) ? `${(n * 100).toFixed(1)}%` : '—');
  const compact = n => {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    for (const [base, suffix, nextBase, nextSuffix] of [
      [1e12, 'T', 0, ''],
      [1e9, 'B', 1e12, 'T'],
      [1e6, 'M', 1e9, 'B'],
      [1e3, 'K', 1e6, 'M'],
    ]) {
      if (n >= base) {
        const scaled = n / base;
        const rounded = Number(scaled.toFixed(1));
        return nextBase && rounded * base >= nextBase ? `1${nextSuffix}` : `${rounded}${suffix}`;
      }
    }
    return String(Math.round(n));
  };

  function formatUsd(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
    if (v === 0) return '$0.00';
    if (v < 0.01) return '$' + v.toFixed(3);
    if (v < 1000) return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (v < 10000) return '$' + Math.round(v).toLocaleString('en-US');
    return '$' + (v / 1000).toFixed(1) + 'K';
  }

  function countdown(at, now = Date.now()) {
    const end = Date.parse(at);
    if (!Number.isFinite(end)) return '—';
    if (end <= now) return '等待刷新';
    const left = Math.ceil((end - now) / 1000);
    if (left < 60) return '<1m';
    const days = Math.floor(left / 86400);
    const hours = Math.floor((left % 86400) / 3600);
    const mins = Math.floor((left % 3600) / 60);
    if (days > 0) return `${days}d ${hours}h ${mins}m`;
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins}m`;
  }

  function shortEta(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
    const totalMin = Math.max(1, Math.round(ms / 60000));
    if (totalMin < 60) return `${totalMin}m`;
    if (totalMin < 1440) {
      const h = Math.floor(totalMin / 60);
      const m = totalMin % 60;
      return `${h}h${m ? ` ${m}m` : ''}`;
    }
    const totalH = Math.round(ms / 3600000);
    const d = Math.floor(totalH / 24);
    const h = totalH % 24;
    return `${d}d${h ? ` ${h}h` : ''}`;
  }

  function formatDuration(sec, tight = false) {
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '—';
    if (sec < 1) return `${Math.max(1, Math.round(sec * 1000))}${tight ? 'ms' : ' ms'}`;
    if (sec < 60) return `${sec.toFixed(tight ? 1 : 2)}${tight ? 's' : ' s'}`;
    if (sec < 3600) return `${(sec / 60).toFixed(1)}${tight ? 'm' : ' min'}`;
    return `${(sec / 3600).toFixed(1)}${tight ? 'h' : ' h'}`;
  }

  function formatTps(tps, tight = false) {
    if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return '—';
    return tight ? `${tps.toFixed(1)}/s` : `${tps.toFixed(1)} tok/s`;
  }

  function formatHotspotTps(tps) {
    if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return '— tok/s';
    return `${Math.round(tps)} tok/s`;
  }

  function formatHitPct(rate, decimals = 2) {
    if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—';
    return `${(rate * 100).toFixed(decimals)}%`;
  }

  function formatStampShort(iso, withSeconds = false) {
    if (typeof iso !== 'string') return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms);
    const pad = n => String(n).padStart(2, '0');
    const base = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return withSeconds ? `${base}:${pad(d.getSeconds())}` : base;
  }

  function formatTimeOnly(iso) {
    if (typeof iso !== 'string') return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function toolBadgeTone(name) {
    const n = String(name || '').toLowerCase();
    if (/bash|cmd|command|term|exec|shell/.test(n)) return 'blue';
    if (/read|view|list|ls|glob|find|grep|search/.test(n)) return 'green';
    if (/write|edit|replace|patch/.test(n)) return 'amber';
    return 'neutral';
  }

  function quotaGroupKind(group) {
    const id = String(group?.id || '');
    const name = String(group?.name || '');
    const value = id + ' ' + name;
    if (/(?:^|[^a-z])argon(?:$|[^a-z])/i.test(value)) return 'gemini-argon';
    if (/gemini|hydrogen|helium|carbon|neon|orchestrator/i.test(value)) return 'gemini';
    if (
      /claude|sonnet|opus|haiku|anthropic|gpt|openai/i.test(value) ||
      /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/i.test(value) ||
      /^3p(?:$|[-_])/i.test(id)
    ) {
      return '3p';
    }
    return null;
  }

  function quotaGroupLabel(group) {
    if (!group) return '—';
    return ({ 'gemini-argon': 'Gemini (Argon)', gemini: 'Gemini', '3p': 'Claude / GPT' })[quotaGroupKind(group)] ||
      group.name ||
      group.id ||
      '额度组';
  }

  function chooseQuotaGroup(groups, models, selected) {
    const list = Array.isArray(groups) ? groups.filter(g => g && typeof g.id === 'string') : [];
    const manual = list.find(g => g.id === selected);
    if (manual) return manual;
    const candidates = Array.isArray(models) ? models : [models];
    const kind = candidates.map(m => quotaGroupKind({ name: typeof m === 'string' ? m : '' })).find(Boolean);
    const specific = kind && list.find(g => quotaGroupKind(g) === kind);
    if (specific) return specific;
    if (kind === 'gemini-argon') return list.find(g => g.id === 'gemini' && quotaGroupKind(g) === 'gemini') || null;
    return kind ? null : list[0] || null;
  }

  function quotaWindowsForGroup(group) {
    const windows = ['5h', 'weekly'];
    const present = windows.filter(k => group?.windows?.[k]?.available === true);
    return present.length ? present : windows;
  }

  function quotaRemaining(bucket) {
    const v = bucket?.remaining;
    return bucket?.disabled === true || bucket?.available === false || typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1
      ? null
      : v;
  }

  function quotaForecast(bucket, windowKey, now = Date.now()) {
    const remaining = quotaRemaining(bucket);
    if (remaining === null) return null;
    const used = Math.max(0, Math.min(1, 1 - remaining));
    const resetMs = Date.parse(bucket?.resetAt);
    if (!Number.isFinite(resetMs) || resetMs <= now) {
      return used === 0
        ? { remaining: 1, used: 0, timeRemaining: null, forecastReady: false, warmingUp: false, projectedRemaining: 1, willExhaust: false, exhaustInMs: null, earlyByMs: null, outlook: 'idle' }
        : null;
    }
    const durationMs = windowKey === '5h' ? 18000000 : 604800000;
    const leftMs = Math.max(0, Math.min(durationMs, resetMs - now));
    const elapsedMs = durationMs - leftMs;
    const timeRemaining = leftMs / durationMs;
    const elapsed = elapsedMs / durationMs;
    const minSampleMs = windowKey === '5h' ? 300000 : 3600000;
    let forecastReady = false;
    let warmingUp = false;
    let projectedRemaining = null;
    let willExhaust = false;
    let exhaustInMs = null;

    if (used < 0.0005) {
      forecastReady = true;
      projectedRemaining = 1;
    } else if (elapsedMs < minSampleMs && used < 0.1) {
      warmingUp = true;
    } else {
      const rawProjectedUsed = elapsed > 0 ? used / elapsed : Infinity;
      projectedRemaining = Math.max(0, 1 - rawProjectedUsed);
      willExhaust = rawProjectedUsed > 1.005;
      exhaustInMs = willExhaust && used > 0 ? Math.max(60000, Math.round(elapsedMs * (remaining / used))) : null;
      forecastReady = true;
    }
    const earlyByMs = willExhaust && exhaustInMs !== null ? Math.max(60000, leftMs - exhaustInMs) : null;
    const outlook = used < 0.0005 ? 'idle' : !forecastReady ? null : willExhaust ? 'exhaust' : projectedRemaining < 0.2 ? 'tight' : 'ok';
    return { remaining, used, timeRemaining, forecastReady, warmingUp, projectedRemaining, willExhaust, exhaustInMs, earlyByMs, outlook };
  }

  function groupQuotaPace(group, now = Date.now()) {
    const items = quotaWindowsForGroup(group)
      .map(w => ({ w, f: quotaForecast(group?.windows?.[w], w, now) }))
      .filter(x => x.f && typeof x.f.timeRemaining === 'number');
    if (!items.length) return null;
    if (items.every(x => x.f.outlook === 'idle')) {
      return { pace: 'idle', critical: false, label: '暂未消耗', title: '暂未消耗' };
    }
    const rank = { exhaust: 0, tight: 1, ok: 2 };
    const ready = items
      .filter(x => x.f.outlook in rank)
      .sort((a, b) => rank[a.f.outlook] - rank[b.f.outlook] || a.f.projectedRemaining - b.f.projectedRemaining);
    if (!ready.length) return null;
    const chosen = ready[0];
    const f = chosen.f;
    const label = f.outlook === 'exhaust' ? '重置前耗尽' : f.outlook === 'tight' ? '额度偏紧' : '额度充裕';
    const winLabel = chosen.w === '5h' ? '5h 额度' : quotaGroupKind(group) === 'gemini-argon' ? 'Argon 周额度' : '周额度';
    const critical = f.remaining < 0.1 || (f.willExhaust && f.exhaustInMs !== null && f.exhaustInMs < (chosen.w === '5h' ? 3600000 : 86400000));
    return { pace: f.outlook, critical, label, title: `${winLabel} · ${label}` };
  }

  // --- Shared theme detection ----------------------------------------------
  function parseRgb(str) {
    const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(str || '');
    if (!m) return null;
    const a = m[4] === undefined ? 1 : Number(m[4]);
    if (a === 0) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }

  function detectDarkTheme() {
    const candidates = [document.body, document.documentElement];
    for (const el of candidates) {
      if (!el) continue;
      const rgb = parseRgb(getComputedStyle(el).backgroundColor);
      if (rgb) {
        const luma = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
        return luma < 0.5;
      }
    }
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true;
  }

  function themeVars(dark) {
    return dark
      ? {
          '--hmp-bg': '#1f2024',
          '--hmp-fg': '#eceef2',
          '--hmp-muted': '#9ca3af',
          '--hmp-label': '#c9d1d9',
          '--hmp-border': 'rgba(255, 255, 255, 0.12)',
          '--hmp-sep': 'rgba(255, 255, 255, 0.08)',
          '--hmp-hover': 'rgba(255, 255, 255, 0.08)',
          '--hmp-selected': 'rgba(255, 255, 255, 0.11)',
          '--hmp-control': 'rgba(255, 255, 255, 0.06)',
          '--hmp-track': 'rgba(255, 255, 255, 0.08)',
          '--hmp-pill-active': 'rgba(255, 255, 255, 0.18)',
          '--hmp-accent': '#8ab4f8',
          '--hmp-success': '#57ab5a',
          '--hmp-warning': '#e3b341',
          '--hmp-danger': '#f85149',
          '--hmp-ring': '#8ab4f8',
          '--hmp-ring-track': 'rgba(255, 255, 255, 0.16)',
          '--hmp-shadow-alpha': '0.42',
        }
      : {
          '--hmp-bg': '#ffffff',
          '--hmp-fg': '#1f2328',
          '--hmp-muted': '#656d76',
          '--hmp-label': '#424a53',
          '--hmp-border': 'rgba(31, 35, 40, 0.14)',
          '--hmp-sep': 'rgba(31, 35, 40, 0.08)',
          '--hmp-hover': 'rgba(31, 35, 40, 0.06)',
          '--hmp-selected': 'rgba(31, 35, 40, 0.09)',
          '--hmp-control': 'rgba(31, 35, 40, 0.05)',
          '--hmp-track': 'rgba(31, 35, 40, 0.09)',
          '--hmp-pill-active': '#ffffff',
          '--hmp-accent': '#1a73e8',
          '--hmp-success': '#1a7f37',
          '--hmp-warning': '#bf8700',
          '--hmp-danger': '#cf222e',
          '--hmp-ring': '#1a73e8',
          '--hmp-ring-track': 'rgba(31, 35, 40, 0.16)',
          '--hmp-shadow-alpha': '0.16',
        };
  }

  // --- Floating Shadow DOM Host (Model Picker + Ctx/Quota Hover Card) ------
  let activeTrigger = null;
  let openTimer = null;
  let closeTimer = null;
  let submenuCloseTimer = null;
  let refreshTimer = null;
  let isOpen = false;
  let isSubmenuOpen = false;
  let isPointerOverPanel = false;
  let isPointerOverSubmenu = false;
  let isPointerOverTrigger = false;
  let activeSubmenuAnchor = null;

  const host = document.createElement('div');
  host.setAttribute(HOST_ATTR, VERSION);
  host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483000;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    :host {
      all: initial;
    }
    * {
      box-sizing: border-box;
    }
    .panel {
      position: fixed;
      pointer-events: auto;
      min-width: 224px;
      max-width: 300px;
      border-radius: 10px;
      border: 1px solid var(--hmp-border);
      background: var(--hmp-bg);
      color: var(--hmp-fg);
      box-shadow: 0 8px 24px rgba(0, 0, 0, var(--hmp-shadow-alpha));
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      font-size: 12.5px;
      line-height: 1.35;
      padding: 4px;
      user-select: none;
      display: none;
    }
    .panel.open {
      display: block;
    }
    .models {
      max-height: 290px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 1px;
    }
    .models::-webkit-scrollbar {
      width: 5px;
    }
    .models::-webkit-scrollbar-thumb {
      background: var(--hmp-border);
      border-radius: 999px;
    }
    .model-item {
      appearance: none;
      border: 0;
      background: transparent;
      color: inherit;
      width: 100%;
      text-align: left;
      padding: 6px 8px;
      border-radius: 6px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font: inherit;
    }
    .model-item:hover:not(:disabled) {
      background: var(--hmp-hover);
    }
    .model-item.selected {
      background: var(--hmp-selected);
      font-weight: 500;
    }
    .model-item:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .model-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .check {
      width: 14px;
      flex-shrink: 0;
      text-align: right;
      color: var(--hmp-accent);
      font-size: 12px;
    }
    .model-divider {
      height: 1px;
      background: var(--hmp-border);
      margin: 3px 4px;
      flex-shrink: 0;
    }
    .submenu-tail {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .submenu-arrow {
      color: var(--hmp-muted);
      font-size: 13px;
      line-height: 1;
    }
    .model-item.submenu-open {
      background: var(--hmp-hover);
    }
    .panel.submenu {
      min-width: 210px;
      max-width: 300px;
    }
    .effort-section {
      margin-top: 4px;
      padding-top: 5px;
      border-top: 1px solid var(--hmp-border);
      display: flex;
      align-items: center;
      gap: 6px;
      padding-left: 4px;
      padding-right: 4px;
      padding-bottom: 2px;
    }
    .effort-label {
      font-size: 11px;
      color: var(--hmp-muted);
      flex-shrink: 0;
    }
    .effort-group {
      display: flex;
      flex: 1;
      gap: 3px;
      background: var(--hmp-track);
      padding: 2px;
      border-radius: 7px;
    }
    .effort-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--hmp-muted);
      flex: 1;
      padding: 3px 6px;
      border-radius: 5px;
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
      text-align: center;
    }
    .effort-btn:hover:not(:disabled) {
      color: var(--hmp-fg);
      background: var(--hmp-hover);
    }
    .effort-btn.selected {
      background: var(--hmp-pill-active);
      color: var(--hmp-fg);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
    }
    .effort-btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }

    /* --- Ctx & Quota Hover Card --- */
    .ctx-card {
      position: fixed;
      pointer-events: auto;
      width: 304px;
      max-width: calc(100vw - 24px);
      max-height: calc(100vh - 24px);
      overflow-y: auto;
      border-radius: 12px;
      border: 1px solid var(--hmp-border);
      background: var(--hmp-bg);
      color: var(--hmp-fg);
      box-shadow: 0 8px 24px rgba(0, 0, 0, var(--hmp-shadow-alpha));
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      font-size: 12px;
      line-height: 1.35;
      padding: 11px 14px;
      user-select: none;
      display: none;
    }
    .ctx-card.open {
      display: block;
    }
    .ctx-card svg {
      width: 13px;
      height: 13px;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.25;
      stroke-linecap: round;
      stroke-linejoin: round;
      flex: none;
    }
    .ctx-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }
    .ctx-label {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      font-weight: 500;
      color: var(--hmp-muted);
    }
    .ctx-model {
      font-size: 11px;
      color: var(--hmp-muted);
      max-width: 56%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ctx-hero-row {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
    }
    .ctx-summary {
      font-size: 19px;
      font-weight: 600;
      letter-spacing: -0.02em;
      font-variant-numeric: tabular-nums;
    }
    .ctx-tokens {
      font-size: 11px;
      color: var(--hmp-muted);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .track {
      height: 4px;
      border-radius: 999px;
      background: var(--hmp-track);
      margin-top: 7px;
      overflow: hidden;
    }
    .track i {
      height: 100%;
      display: block;
      border-radius: 999px;
      background: var(--hmp-accent);
      width: 0;
    }
    .quota-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 10px;
      padding-top: 9px;
      border-top: 1px solid var(--hmp-sep);
    }
    .quota-group-title {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1 1 auto;
    }
    .spot-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--hmp-accent);
      flex: none;
    }
    .spot-name {
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .quota-actions {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex: none;
    }
    .pace-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 500;
      line-height: 15px;
      white-space: nowrap;
      color: var(--hmp-label);
      background: var(--hmp-control);
    }
    .pace-badge[hidden] {
      display: none;
    }
    .pace-dot {
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: var(--hmp-muted);
      flex: none;
    }
    .pace-badge[data-pace="ok"] .pace-dot { background: var(--hmp-success); }
    .pace-badge[data-pace="tight"] .pace-dot,
    .pace-badge[data-pace="exhaust"] .pace-dot { background: var(--hmp-warning); }
    .pace-badge[data-pace="exhaust"] {
      color: var(--hmp-warning);
      background: color-mix(in srgb, var(--hmp-warning) 14%, transparent);
    }
    .pace-badge[data-critical="true"] {
      color: var(--hmp-danger);
      background: color-mix(in srgb, var(--hmp-danger) 14%, transparent);
    }
    .pace-badge[data-critical="true"] .pace-dot { background: var(--hmp-danger); }
    .refresh-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--hmp-muted);
      width: 22px;
      height: 22px;
      border-radius: 5px;
      display: inline-grid;
      place-items: center;
      cursor: pointer;
      padding: 0;
    }
    .refresh-btn:hover {
      background: var(--hmp-hover);
      color: var(--hmp-fg);
    }
    .refresh-btn[aria-busy="true"] svg {
      animation: hmp-spin 0.9s linear infinite;
    }
    @keyframes hmp-spin { to { transform: rotate(360deg); } }
    .quota-details {
      margin-top: 7px;
    }
    .quota-section + .quota-section {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px solid var(--hmp-sep);
    }
    .quota-section[hidden] {
      display: none;
    }
    .quota-section[hidden] + .quota-section {
      margin-top: 0;
      padding-top: 0;
      border-top: 0;
    }
    .quota-row-top {
      display: flex;
      align-items: baseline;
      gap: 6px;
      font-size: 11px;
    }
    .quota-name {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      color: var(--hmp-label);
      margin-right: auto;
      min-width: 0;
    }
    .quota-reset {
      font-size: 11px;
      color: var(--hmp-accent);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .quota-balance {
      font-size: 13px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      flex: none;
    }
    .quota-track {
      position: relative;
      height: 6px;
      margin-top: 6px;
    }
    .quota-track .track-actual,
    .quota-track .track-forecast {
      position: absolute;
      left: 0;
      top: 0;
      height: 100%;
    }
    .quota-track .track-forecast {
      width: 0;
      border-radius: 0 999px 999px 0;
      background: repeating-linear-gradient(-45deg, var(--hmp-bg) 0 1.5px, transparent 1.5px 4px);
      opacity: 0.8;
      pointer-events: none;
    }
    .quota-forecast {
      margin-top: 4px;
      font-size: 11px;
      line-height: 14px;
      color: var(--hmp-muted);
      font-variant-numeric: tabular-nums;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .quota-forecast[hidden] { display: none; }
    .quota-forecast[data-alert="true"] {
      color: var(--hmp-warning);
      font-weight: 500;
    }
    .quota-usage {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      margin-top: 3px;
      font-size: 11px;
      line-height: 14px;
      color: var(--hmp-muted);
      font-variant-numeric: tabular-nums;
    }
    .quota-usage[hidden] { display: none; }
    .quota-usage-val {
      color: var(--hmp-label);
      font-weight: 500;
      text-align: right;
    }
    .quota-note {
      margin: 5px 0 0;
      font-size: 11px;
      color: var(--hmp-muted);
    }
    .quota-note[hidden] { display: none; }
    .quota-error {
      margin: 7px 0 0;
      font-size: 11px;
      color: var(--hmp-warning);
    }
    .quota-error[hidden] { display: none; }
    .quota-siblings {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px solid var(--hmp-sep);
    }
    .quota-siblings[hidden] { display: none; }
    .quota-sibling {
      appearance: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      width: 100%;
      padding: 5px 7px;
      border: 1px solid transparent;
      border-radius: 6px;
      background: var(--hmp-control);
      color: var(--hmp-label);
      font: inherit;
      font-size: 11px;
      line-height: 15px;
      text-align: left;
      cursor: pointer;
    }
    .quota-sibling:hover {
      background: var(--hmp-hover);
      border-color: var(--hmp-border);
      color: var(--hmp-fg);
    }
    .sibling-label {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      flex: 1 1 auto;
      font-weight: 500;
    }
    .sibling-dot {
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: var(--hmp-muted);
      opacity: 0.65;
      flex: none;
    }
    .sibling-name {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sibling-metrics {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      flex: none;
      font-variant-numeric: tabular-nums;
    }
    .sibling-win {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .sibling-tag { color: var(--hmp-muted); }
    .sibling-val { color: var(--hmp-fg); font-weight: 550; }
    .sibling-bar {
      display: block;
      width: 24px;
      height: 3px;
      border-radius: 999px;
      background: var(--hmp-track);
      overflow: hidden;
    }
    .sibling-bar i {
      display: block;
      height: 100%;
      width: 0;
      border-radius: 999px;
      background: color-mix(in srgb, var(--hmp-muted) 65%, var(--hmp-fg));
    }

    /* --- Conversation Stats Sidebar & Full-Dialog Drawer --- */
    .stats-drawer {
      position: fixed;
      top: 40px;
      right: 0;
      bottom: 120px;
      width: 416px;
      max-width: 46vw;
      pointer-events: auto;
      -webkit-app-region: no-drag;
      app-region: no-drag;
      display: none;
      flex-direction: column;
      background: var(--hmp-bg);
      color: var(--hmp-fg);
      border-top: 1px solid var(--hmp-border);
      border-bottom: 1px solid var(--hmp-border);
      border-left: 1px solid var(--hmp-border);
      border-top-left-radius: 10px;
      border-bottom-left-radius: 10px;
      box-shadow: -8px 0 28px rgba(0, 0, 0, var(--hmp-shadow-alpha));
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      font-size: 12px;
      line-height: 1.4;
      user-select: text;
      overflow: hidden;
      transition: width 160ms ease, left 160ms ease, top 160ms ease, height 160ms ease;
    }
    .stats-drawer.open {
      display: flex;
    }
    .stats-drawer.expanded {
      max-width: none;
      border: 1px solid var(--hmp-border);
      border-radius: 10px;
      box-shadow: 0 12px 36px rgba(0, 0, 0, var(--hmp-shadow-alpha));
    }
    .stats-drawer svg {
      width: 14px;
      height: 14px;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.5;
      stroke-linecap: round;
      stroke-linejoin: round;
      flex: none;
    }
    .sd-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      border-bottom: 1px solid var(--hmp-sep);
      flex: none;
      user-select: none;
      -webkit-app-region: no-drag;
      app-region: no-drag;
    }
    .sd-title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .sd-title {
      font-size: 13px;
      font-weight: 600;
      white-space: nowrap;
    }
    .sd-pill {
      font-size: 11px;
      color: var(--hmp-muted);
      background: var(--hmp-control);
      padding: 2px 7px;
      border-radius: 999px;
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .sd-actions {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex: none;
    }
    .sd-btn {
      appearance: none;
      border: 1px solid transparent;
      background: transparent;
      color: var(--hmp-muted);
      height: 26px;
      padding: 0 7px;
      border-radius: 6px;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font: inherit;
      font-size: 11.5px;
      cursor: pointer;
      white-space: nowrap;
      -webkit-app-region: no-drag;
      app-region: no-drag;
    }
    .sd-btn:hover {
      background: var(--hmp-hover);
      color: var(--hmp-fg);
    }
    .sd-btn.primary-toggle {
      border-color: var(--hmp-border);
      background: var(--hmp-control);
      color: var(--hmp-label);
    }
    .sd-btn.primary-toggle:hover {
      background: var(--hmp-hover);
      color: var(--hmp-fg);
    }
    .sd-btn.icon-only {
      width: 26px;
      padding: 0;
      justify-content: center;
    }
    .sd-btn[aria-busy="true"] svg {
      animation: hmp-spin 0.9s linear infinite;
    }
    .sd-summary {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px 14px;
      padding: 8px 12px;
      border-bottom: 1px solid var(--hmp-sep);
      background: var(--hmp-control);
      font-size: 11.5px;
      color: var(--hmp-muted);
      font-variant-numeric: tabular-nums;
      flex: none;
    }
    .sd-summary strong {
      color: var(--hmp-fg);
      font-weight: 600;
    }
    .sd-summary-item {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
    }
    .sd-body {
      flex: 1 1 auto;
      overflow: auto;
      position: relative;
    }
    .sd-body::-webkit-scrollbar {
      width: 6px;
      height: 6px;
    }
    .sd-body::-webkit-scrollbar-thumb {
      background: var(--hmp-border);
      border-radius: 999px;
    }
    .sd-empty {
      padding: 36px 16px;
      text-align: center;
      color: var(--hmp-muted);
      font-size: 12px;
    }
    .sd-table {
      width: 100%;
      border-collapse: collapse;
      font-variant-numeric: tabular-nums;
    }
    .sd-table thead th {
      position: sticky;
      top: 0;
      z-index: 2;
      background: var(--hmp-bg);
      color: var(--hmp-muted);
      font-size: 11px;
      font-weight: 500;
      text-align: left;
      padding: 8px 8px;
      border-bottom: 1px solid var(--hmp-border);
      white-space: nowrap;
    }
    .sd-table thead th.num,
    .sd-table tbody td.num {
      text-align: right;
      white-space: nowrap;
    }
    .sd-table tbody td {
      padding: 7px 8px;
      border-bottom: 1px solid var(--hmp-sep);
      vertical-align: middle;
    }
    .stats-drawer:not(.expanded) .col-wide {
      display: none;
    }
    .stats-drawer:not(.expanded) .sd-table thead th,
    .stats-drawer:not(.expanded) .sd-table tbody td {
      padding: 6px 6px;
      font-size: 11.5px;
    }
    .turn-row {
      cursor: pointer;
      background: transparent;
    }
    .turn-row:hover {
      background: var(--hmp-hover);
    }
    .turn-row td {
      font-weight: 550;
    }
    .turn-cell {
      display: flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
    }
    .turn-chevron {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 14px;
      height: 14px;
      color: var(--hmp-muted);
      transition: transform 140ms ease;
      flex: none;
    }
    .turn-row.is-expanded .turn-chevron {
      transform: rotate(90deg);
    }
    .turn-label {
      color: var(--hmp-fg);
      font-weight: 600;
    }
    .turn-time {
      color: var(--hmp-muted);
      font-weight: 400;
      font-size: 11px;
    }
    .turn-sub {
      display: block;
      color: var(--hmp-muted);
      font-weight: 400;
      font-size: 10.5px;
      margin-top: 1px;
    }
    .stats-drawer.expanded .turn-sub {
      display: none;
    }
    .stats-drawer:not(.expanded) .turn-time-inline {
      display: none;
    }
    .step-row {
      background: color-mix(in srgb, var(--hmp-control) 55%, transparent);
    }
    .step-row:hover {
      background: var(--hmp-hover);
    }
    .step-row td {
      font-weight: 400;
      color: var(--hmp-label);
      font-size: 11.5px;
    }
    .step-cell {
      padding-left: 16px;
      display: flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
    }
    .step-miss {
      color: var(--hmp-warning);
      font-size: 10.5px;
      font-weight: 500;
    }
    .cell-truncate {
      max-width: 190px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--hmp-label);
      font-weight: 400;
    }
    .content-cell {
      max-width: 210px;
      font-weight: 400;
    }
    .tool-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      align-items: center;
    }
    .tool-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 6px;
      border-radius: 5px;
      font-size: 11px;
      line-height: 16px;
      background: var(--hmp-control);
      border: 1px solid var(--hmp-sep);
      color: var(--hmp-fg);
      white-space: nowrap;
    }
    .tool-pill i {
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: var(--hmp-muted);
      flex: none;
    }
    .tool-pill[data-tone="blue"] i { background: var(--hmp-accent); }
    .tool-pill[data-tone="green"] i { background: var(--hmp-success); }
    .tool-pill[data-tone="amber"] i { background: var(--hmp-warning); }
    .step-action-tag {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      color: var(--hmp-accent);
      max-width: 190px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .step-action-tag[data-tone="green"] { color: var(--hmp-success); }
    .step-action-tag[data-tone="amber"] { color: var(--hmp-warning); }
    .step-action-tag[data-tone="neutral"] { color: var(--hmp-muted); }
    .step-narrow-tag {
      display: inline-block;
      max-width: 68px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 10.5px;
      color: var(--hmp-muted);
    }
    .stats-drawer.expanded .step-narrow-tag {
      display: none;
    }
    .sd-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      border-top: 1px solid var(--hmp-sep);
      background: var(--hmp-bg);
      font-size: 11.5px;
      color: var(--hmp-muted);
      flex: none;
      user-select: none;
    }
    .sd-footer-btn {
      appearance: none;
      border: 1px solid var(--hmp-border);
      background: var(--hmp-control);
      color: var(--hmp-fg);
      padding: 3px 9px;
      border-radius: 6px;
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }
    .sd-footer-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .sd-footer-btn:hover {
      background: var(--hmp-hover);
    }
    .stats-drawer.resizing {
      transition: none;
      user-select: none;
    }
    .sd-resize-handle {
      position: absolute;
      top: 0;
      left: 0;
      bottom: 0;
      width: 5px;
      cursor: ew-resize;
      z-index: 6;
      -webkit-app-region: no-drag;
      app-region: no-drag;
    }
    .sd-resize-handle:hover,
    .stats-drawer.resizing .sd-resize-handle {
      background: color-mix(in srgb, var(--hmp-accent) 45%, transparent);
    }
    .stats-drawer.expanded .sd-resize-handle {
      display: none;
    }
    .sd-btn.active {
      background: color-mix(in srgb, var(--hmp-accent) 18%, var(--hmp-control));
      border-color: color-mix(in srgb, var(--hmp-accent) 55%, var(--hmp-border));
      color: var(--hmp-accent);
    }
    .sd-settings {
      padding: 14px 16px 20px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      font-size: 12px;
      color: var(--hmp-fg);
    }
    .sd-settings[hidden] {
      display: none;
    }
    .sd-set-toggle {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      border: 1px solid var(--hmp-border);
      border-radius: 8px;
      background: var(--hmp-surface);
      cursor: pointer;
    }
    .sd-set-toggle-title {
      font-weight: 600;
      font-size: 12.5px;
    }
    .sd-set-toggle-desc {
      font-size: 11px;
      color: var(--hmp-muted);
      margin-top: 2px;
    }
    .sd-set-field {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .sd-set-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    .sd-set-label {
      font-size: 11px;
      color: var(--hmp-muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .sd-set-input,
    .sd-set-select,
    .sd-set-textarea {
      width: 100%;
      box-sizing: border-box;
      border: 1px solid var(--hmp-border);
      background: var(--hmp-control);
      color: var(--hmp-fg);
      border-radius: 6px;
      padding: 6px 8px;
      font: inherit;
      font-size: 12px;
      outline: none;
    }
    .sd-set-input:focus,
    .sd-set-select:focus,
    .sd-set-textarea:focus {
      border-color: var(--hmp-accent);
    }
    .sd-set-textarea {
      resize: vertical;
      min-height: 64px;
      line-height: 1.4;
    }
    .sd-set-key-row {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .sd-set-key-row .sd-set-input {
      flex: 1;
    }
    .sd-set-mini-btn {
      appearance: none;
      border: 1px solid var(--hmp-border);
      background: var(--hmp-control);
      color: var(--hmp-muted);
      border-radius: 6px;
      padding: 6px 8px;
      font: inherit;
      font-size: 11px;
      cursor: pointer;
      white-space: nowrap;
    }
    .sd-set-mini-btn:hover {
      background: var(--hmp-hover);
      color: var(--hmp-fg);
    }
    .sd-set-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-top: 2px;
    }
    .sd-set-save {
      appearance: none;
      border: 1px solid color-mix(in srgb, var(--hmp-accent) 60%, var(--hmp-border));
      background: var(--hmp-accent);
      color: #fff;
      border-radius: 6px;
      padding: 6px 12px;
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .sd-set-save:disabled,
    .sd-set-mini-btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .sd-set-status {
      font-size: 11.5px;
      color: var(--hmp-muted);
      min-height: 16px;
      word-break: break-word;
    }
    .sd-set-status.ok {
      color: var(--hmp-good, #3fb950);
    }
    .sd-set-status.err {
      color: var(--hmp-bad, #f85149);
    }
    .sd-set-card {
      border: 1px solid var(--hmp-border);
      border-radius: 9px;
      background: var(--hmp-surface);
      padding: 11px 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .sd-set-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .sd-set-card-title {
      font-weight: 600;
      font-size: 12.5px;
      color: var(--hmp-fg);
    }
    .sd-set-card-desc {
      font-size: 11px;
      color: var(--hmp-muted);
      line-height: 1.4;
    }
    .sd-set-summary-meta {
      font-size: 11px;
      color: var(--hmp-muted);
      font-variant-numeric: tabular-nums;
    }
    .sd-set-summary-text {
      width: 100%;
      min-height: 170px;
      max-height: 360px;
      box-sizing: border-box;
      border: 1px solid var(--hmp-border);
      background: var(--hmp-control);
      color: var(--hmp-fg);
      border-radius: 6px;
      padding: 8px 10px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      font-size: 12px;
      line-height: 1.5;
      resize: vertical;
      outline: none;
    }
    .summary-popover {
      position: fixed;
      pointer-events: auto;
      z-index: 2147483647;
      width: min(560px, calc(100vw - 24px));
      height: min(480px, 68vh);
      max-height: min(480px, 68vh);
      display: none;
      flex-direction: column;
      border-radius: 11px;
      border: 1px solid var(--hmp-border, rgba(128, 128, 128, 0.25));
      background: var(--hmp-bg, #ffffff);
      color: var(--hmp-fg, #1f2328);
      box-shadow: 0 12px 32px rgba(0, 0, 0, var(--hmp-shadow-alpha, 0.24));
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      font-size: 12px;
      overflow: hidden;
    }
    .summary-popover.open {
      display: flex;
    }
    .sum-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 12px;
      border-bottom: 1px solid var(--hmp-sep, rgba(128, 128, 128, 0.14));
      background: var(--hmp-control, rgba(128, 128, 128, 0.06));
      flex-shrink: 0;
    }
    .sum-title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .sum-title {
      font-size: 12.5px;
      font-weight: 600;
      white-space: nowrap;
    }
    .sum-meta {
      font-size: 11px;
      color: var(--hmp-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .sum-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .sum-btn {
      appearance: none;
      border: 1px solid var(--hmp-border);
      background: var(--hmp-control);
      color: var(--hmp-fg);
      border-radius: 6px;
      padding: 4px 9px;
      font: inherit;
      font-size: 11px;
      cursor: pointer;
      white-space: nowrap;
    }
    .sum-btn:hover:not(:disabled) {
      background: var(--hmp-hover);
    }
    .sum-btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .sum-btn.primary {
      border-color: color-mix(in srgb, var(--hmp-accent) 55%, var(--hmp-border));
      background: color-mix(in srgb, var(--hmp-accent) 18%, var(--hmp-control));
      color: var(--hmp-accent);
    }
    .sum-status {
      padding: 6px 12px 0;
      font-size: 11px;
      color: var(--hmp-muted);
      min-height: 18px;
    }
    .sum-status.err {
      color: var(--hmp-bad, #f85149);
    }
    .sum-status.ok {
      color: var(--hmp-good, #3fb950);
    }
    .sum-text {
      flex: 1 1 0;
      width: 100%;
      min-height: 0;
      box-sizing: border-box;
      border: 0;
      background: transparent;
      color: var(--hmp-fg);
      padding: 8px 12px 12px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      font-size: 12px;
      line-height: 1.55;
      resize: none;
      outline: none;
      overflow-y: auto;
      overscroll-behavior: contain;
    }
    .sum-text::-webkit-scrollbar {
      width: 6px;
    }
    .sum-text::-webkit-scrollbar-thumb {
      background: var(--hmp-border);
      border-radius: 999px;
    }
    .sd-table tfoot td {
      position: sticky;
      bottom: 0;
      z-index: 2;
      background: var(--hmp-bg);
      border-top: 1px solid var(--hmp-border);
      padding: 7px 8px;
      font-weight: 600;
      color: var(--hmp-fg);
      white-space: nowrap;
    }
    .stats-drawer:not(.expanded) .sd-table tfoot td {
      padding: 6px 6px;
      font-size: 11.5px;
    }
    .sd-table tfoot td.col-wide {
      color: var(--hmp-muted);
      font-weight: 400;
      font-size: 11px;
    }
    .tps-unreliable {
      color: var(--hmp-muted);
      opacity: 0.65;
    }
    .phase-story {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 3px;
    }
    .phase-arrow {
      color: var(--hmp-muted);
      font-size: 10px;
      opacity: 0.6;
    }
    .phase-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 6px;
      border-radius: 5px;
      font-size: 11px;
      line-height: 16px;
      background: var(--hmp-control);
      border: 1px solid var(--hmp-sep);
      color: var(--hmp-fg);
      white-space: nowrap;
    }
    .phase-chip i,
    .step-phase-dot {
      display: inline-block;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--hmp-muted);
      flex: none;
    }
    .phase-chip[data-phase="explore"] i,
    .step-phase-dot[data-phase="explore"] { background: var(--hmp-success); }
    .phase-chip[data-phase="edit"] i,
    .step-phase-dot[data-phase="edit"] { background: var(--hmp-warning); }
    .phase-chip[data-phase="verify"] i,
    .step-phase-dot[data-phase="verify"] { background: var(--hmp-accent); }
    .phase-chip[data-phase="git"] i,
    .step-phase-dot[data-phase="git"] { background: #38bdf8; }
    .phase-chip[data-phase="exec"] i,
    .step-phase-dot[data-phase="exec"] { background: #a78bfa; }
    .phase-more {
      font-size: 10.5px;
      color: var(--hmp-muted);
      padding-left: 2px;
    }
    .turn-subbar-row td {
      padding: 5px 10px !important;
      background: color-mix(in srgb, var(--hmp-control) 75%, transparent);
      border-bottom: 1px solid var(--hmp-sep);
    }
    .turn-subbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px 10px;
    }
    .view-tabs {
      display: inline-flex;
      gap: 3px;
      background: var(--hmp-track);
      padding: 2px;
      border-radius: 6px;
    }
    .view-tab {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--hmp-muted);
      padding: 2px 8px;
      border-radius: 4px;
      font: inherit;
      font-size: 11px;
      cursor: pointer;
      white-space: nowrap;
    }
    .view-tab:hover {
      color: var(--hmp-fg);
    }
    .view-tab.active {
      background: var(--hmp-pill-active);
      color: var(--hmp-fg);
      font-weight: 550;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
    }
    .turn-tags {
      display: inline-flex;
      flex-wrap: wrap;
      gap: 4px;
    }
    .turn-tag {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 500;
      background: var(--hmp-control);
      color: var(--hmp-label);
      white-space: nowrap;
    }
    .turn-tag[data-kind="loop"] {
      color: var(--hmp-warning);
      background: color-mix(in srgb, var(--hmp-warning) 14%, transparent);
    }
    .turn-tag[data-kind="ctx-spike"] {
      color: var(--hmp-danger);
      background: color-mix(in srgb, var(--hmp-danger) 14%, transparent);
    }
    .turn-tag[data-kind="cache-drop"] {
      color: var(--hmp-warning);
      background: color-mix(in srgb, var(--hmp-warning) 12%, transparent);
    }
    .step-row {
      cursor: pointer;
    }
    .step-row.is-step-open {
      background: var(--hmp-selected);
    }
    .ctx-delta {
      display: inline-block;
      margin-left: 4px;
      font-size: 10px;
      color: var(--hmp-muted);
      font-weight: 400;
    }
    .ctx-delta.spike {
      color: var(--hmp-warning);
      font-weight: 600;
    }
    .slow-badge {
      display: inline-block;
      margin-right: 4px;
      padding: 0 4px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 600;
      color: var(--hmp-warning);
      background: color-mix(in srgb, var(--hmp-warning) 16%, transparent);
    }
    .step-detail-row td {
      padding: 0 !important;
      background: color-mix(in srgb, var(--hmp-control) 85%, transparent);
      border-bottom: 1px solid var(--hmp-sep);
    }
    .step-detail-box {
      padding: 8px 12px 9px 26px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 11.5px;
    }
    .step-detail-meta {
      font-size: 11px;
      color: var(--hmp-muted);
    }
    .step-detail-items {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .step-detail-item {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }
    .step-detail-intent {
      color: var(--hmp-fg);
      font-weight: 500;
    }
    .step-detail-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 10.5px;
      color: var(--hmp-label);
      background: var(--hmp-track);
      padding: 1px 6px;
      border-radius: 4px;
      word-break: break-all;
    }
    .step-detail-resp {
      color: var(--hmp-label);
      line-height: 1.45;
    }
    .step-detail-metrics {
      display: flex;
      flex-wrap: wrap;
      gap: 4px 12px;
      font-size: 11px;
      color: var(--hmp-muted);
      padding-top: 4px;
      border-top: 1px dashed var(--hmp-sep);
    }
    .step-detail-metrics strong {
      color: var(--hmp-fg);
      font-weight: 600;
    }
    .files-panel-row td {
      padding: 8px 12px !important;
      background: color-mix(in srgb, var(--hmp-control) 45%, transparent);
    }
    .files-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .file-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 4px 8px;
      border-radius: 6px;
      background: var(--hmp-bg);
      border: 1px solid var(--hmp-sep);
    }
    .file-info {
      display: flex;
      align-items: baseline;
      gap: 8px;
      min-width: 0;
      flex: 1 1 auto;
    }
    .file-name {
      font-weight: 600;
      color: var(--hmp-fg);
      white-space: nowrap;
      flex: none;
    }
    .file-path {
      font-size: 10.5px;
      color: var(--hmp-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .file-badges {
      display: inline-flex;
      gap: 4px;
      flex: none;
    }
    .file-badge {
      padding: 1px 6px;
      border-radius: 4px;
      font-size: 10.5px;
      font-weight: 550;
      white-space: nowrap;
    }
    .file-badge[data-op="edit"] {
      color: var(--hmp-warning);
      background: color-mix(in srgb, var(--hmp-warning) 15%, transparent);
    }
    .file-badge[data-op="write"] {
      color: var(--hmp-accent);
      background: color-mix(in srgb, var(--hmp-accent) 15%, transparent);
    }
    .file-badge[data-op="read"] {
      color: var(--hmp-success);
      background: color-mix(in srgb, var(--hmp-success) 15%, transparent);
    }
  `;

  // --- Model Picker DOM ----------------------------------------------------
  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Quick model selector');

  const modelsEl = document.createElement('div');
  modelsEl.className = 'models';

  const effortSection = document.createElement('div');
  effortSection.className = 'effort-section';
  const effortLabel = document.createElement('span');
  effortLabel.className = 'effort-label';
  effortLabel.textContent = 'Effort';
  const effortGroup = document.createElement('div');
  effortGroup.className = 'effort-group';
  effortSection.append(effortLabel, effortGroup);

  const submenu = document.createElement('div');
  submenu.className = 'panel submenu';
  submenu.setAttribute('role', 'menu');
  submenu.setAttribute('aria-label', 'Orchestrator models');

  const submenuModelsEl = document.createElement('div');
  submenuModelsEl.className = 'models';
  submenu.append(submenuModelsEl);

  panel.append(modelsEl, effortSection);

  // --- Ctx & Quota Hover Card DOM ------------------------------------------
  const ctxCard = document.createElement('section');
  ctxCard.className = 'ctx-card';
  ctxCard.setAttribute('role', 'region');
  ctxCard.setAttribute('aria-label', '上下文窗口与额度');
  ctxCard.innerHTML = `
    <div class="ctx-head">
      <span class="ctx-label">
        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6"/><path d="M8 2.4V8l4.8 2.8"/></svg>
        <span>上下文窗口</span>
      </span>
      <span class="ctx-model" id="hmp-ctx-model">—</span>
    </div>
    <div class="ctx-hero-row">
      <strong class="ctx-summary" id="hmp-ctx-summary">—</strong>
      <span class="ctx-tokens" id="hmp-ctx-tokens">—</span>
    </div>
    <div class="track" role="progressbar" id="hmp-ctx-track"><i id="hmp-ctx-fill"></i></div>
    <div class="quota-head" id="hmp-quota-head">
      <div class="quota-group-title" id="hmp-active-group">
        <i class="spot-dot" aria-hidden="true"></i>
        <strong class="spot-name" id="hmp-group-name">—</strong>
      </div>
      <div class="quota-actions">
        <span class="pace-badge" id="hmp-pace" hidden><i class="pace-dot" aria-hidden="true"></i><span id="hmp-pace-text"></span></span>
        <button type="button" class="refresh-btn" id="hmp-refresh" title="刷新额度" aria-label="刷新额度" aria-busy="false">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.8 6a5.1 5.1 0 1 0 .1 4M12.8 2.5V6H9.2"/></svg>
        </button>
      </div>
    </div>
    <div class="quota-details">
      <section class="quota-section" id="hmp-five-sec">
        <div class="quota-row-top">
          <span class="quota-name">
            <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6"/><path d="M8 4.7v3.6l2.3 1.4"/></svg>
            <span id="hmp-five-title">5h 额度</span>
          </span>
          <span class="quota-reset" id="hmp-five-countdown">—</span>
          <strong class="quota-balance" id="hmp-five-balance">—</strong>
        </div>
        <div class="track quota-track"><i class="track-actual" id="hmp-five-fill"></i><i class="track-forecast" id="hmp-five-proj"></i></div>
        <div class="quota-forecast" id="hmp-five-forecast" hidden></div>
        <div class="quota-usage" id="hmp-five-usage" hidden>
          <span>周期金额</span>
          <span class="quota-usage-val" id="hmp-five-usage-val">—</span>
        </div>
        <p class="quota-note" id="hmp-five-note" hidden></p>
      </section>
      <section class="quota-section" id="hmp-week-sec">
        <div class="quota-row-top">
          <span class="quota-name">
            <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="10" rx="2"/><path d="M5 2v3m6-3v3M3 7h10"/></svg>
            <span id="hmp-week-title">周额度</span>
          </span>
          <span class="quota-reset" id="hmp-week-countdown">—</span>
          <strong class="quota-balance" id="hmp-week-balance">—</strong>
        </div>
        <div class="track quota-track"><i class="track-actual" id="hmp-week-fill"></i><i class="track-forecast" id="hmp-week-proj"></i></div>
        <div class="quota-forecast" id="hmp-week-forecast" hidden></div>
        <div class="quota-usage" id="hmp-week-usage" hidden>
          <span>周期金额</span>
          <span class="quota-usage-val" id="hmp-week-usage-val">—</span>
        </div>
        <p class="quota-note" id="hmp-week-note" hidden></p>
      </section>
    </div>
    <p class="quota-error" id="hmp-quota-error" hidden></p>
    <div class="quota-siblings" id="hmp-quota-siblings" hidden></div>
  `;

  // --- Conversation Stats Drawer DOM ---------------------------------------
  const statsDrawer = document.createElement('aside');
  statsDrawer.className = 'stats-drawer';
  statsDrawer.setAttribute('role', 'dialog');
  statsDrawer.setAttribute('aria-label', '会话统计');
  statsDrawer.innerHTML = `
    <div class="sd-resize-handle" id="hmp-sd-resize" title="拖拽调整宽度" aria-hidden="true"></div>
    <header class="sd-header">
      <div class="sd-title-wrap">
        <strong class="sd-title">会话统计</strong>
        <span class="sd-pill" id="hmp-sd-pill">—</span>
      </div>
      <div class="sd-actions">
        <button type="button" class="sd-btn primary-toggle" id="hmp-sd-expand" title="占据整个主对话框">
          <svg id="hmp-sd-expand-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9"/></svg>
          <span id="hmp-sd-expand-label">展开全宽</span>
        </button>
        <button type="button" class="sd-btn icon-only" id="hmp-sd-settings" title="Provider 与会话工具" aria-label="Provider 与会话工具">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 5.7a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 0 0 0-4.6Zm5.4 2.3c0-.3-.03-.6-.08-.88l1.28-1-.9-1.56-1.52.6a4.8 4.8 0 0 0-1.52-.88L10.4 2.7H8.6l-.26 1.58c-.54.17-1.05.47-1.52.88l-1.52-.6-.9 1.56 1.28 1c-.05.28-.08.58-.08.88s.03.6.08.88l-1.28 1 .9 1.56 1.52-.6c.47.41.98.71 1.52.88L8.6 13.3h1.8l.26-1.58c.54-.17 1.05-.47 1.52-.88l1.52.6.9-1.56-1.28-1c.05-.28.08-.58.08-.88Z"/></svg>
        </button>
        <button type="button" class="sd-btn icon-only" id="hmp-sd-refresh" title="刷新统计" aria-label="刷新统计" aria-busy="false">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.8 6a5.1 5.1 0 1 0 .1 4M12.8 2.5V6H9.2"/></svg>
        </button>
        <button type="button" class="sd-btn icon-only" id="hmp-sd-close" title="关闭" aria-label="关闭">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
        </button>
      </div>
    </header>
    <div class="sd-summary" id="hmp-sd-summary"></div>
    <div class="sd-body" id="hmp-sd-body">
      <div class="sd-settings" id="hmp-sd-settings-pane" hidden>
        <section class="sd-set-card">
          <div class="sd-set-card-head">
            <div>
              <div class="sd-set-card-title">共用自定义 Provider</div>
              <div class="sd-set-card-desc">会话标题与会话总结共用此模型配置</div>
            </div>
            <button type="button" class="sd-set-mini-btn" id="hmp-st-back">返回统计</button>
          </div>
          <div class="sd-set-row">
            <label class="sd-set-field">
              <span class="sd-set-label">Provider</span>
              <select class="sd-set-select" id="hmp-st-provider">
                <option value="openai">OpenAI 兼容</option>
                <option value="anthropic">Anthropic</option>
              </select>
            </label>
            <label class="sd-set-field">
              <span class="sd-set-label">Model</span>
              <input type="text" class="sd-set-input" id="hmp-st-model" placeholder="deepseek-chat">
            </label>
          </div>
          <label class="sd-set-field">
            <span class="sd-set-label">Base URL</span>
            <input type="text" class="sd-set-input" id="hmp-st-baseurl" placeholder="https://api.deepseek.com/v1">
          </label>
          <div class="sd-set-field">
            <span class="sd-set-label"><span>API Key</span><span id="hmp-st-key-hint"></span></span>
            <div class="sd-set-key-row">
              <input type="password" class="sd-set-input" id="hmp-st-apikey" placeholder="sk-..." autocomplete="off">
              <button type="button" class="sd-set-mini-btn" id="hmp-st-clear-key" title="清空已保存的 API Key">清空</button>
            </div>
          </div>
          <div class="sd-set-actions">
            <button type="button" class="sd-set-save" id="hmp-st-save">保存配置</button>
          </div>
          <div class="sd-set-status" id="hmp-st-status"></div>
        </section>

        <section class="sd-set-card">
          <label class="sd-set-toggle" style="padding:0;border:0;background:transparent;">
            <div>
              <div class="sd-set-toggle-title">自动会话标题</div>
              <div class="sd-set-toggle-desc">基于全部历史用户消息异步更新，不覆盖手动重命名</div>
            </div>
            <input type="checkbox" id="hmp-st-enabled">
          </label>
          <div class="sd-set-row">
            <label class="sd-set-field">
              <span class="sd-set-label">防抖 (ms)</span>
              <input type="number" class="sd-set-input" id="hmp-st-debounce" min="0" step="100" placeholder="1200">
            </label>
            <label class="sd-set-field">
              <span class="sd-set-label">标题最大字节</span>
              <input type="number" class="sd-set-input" id="hmp-st-maxbytes" min="16" step="8" placeholder="120">
            </label>
          </div>
          <label class="sd-set-field">
            <span class="sd-set-label">System Prompt（可选，留空用默认）</span>
            <textarea class="sd-set-textarea" id="hmp-st-sysprompt" placeholder="留空使用内置多语言标题摘要提示词"></textarea>
          </label>
          <div class="sd-set-actions">
            <button type="button" class="sd-set-mini-btn" id="hmp-st-regen">重生成当前标题</button>
          </div>
        </section>

        <section class="sd-set-card">
          <div class="sd-set-card-head">
            <div>
              <div class="sd-set-card-title">会话总结 (Handoff)</div>
              <div class="sd-set-summary-meta" id="hmp-sum-set-meta">暂无已保存总结</div>
            </div>
            <div class="sd-set-actions" style="margin-top:0;">
              <button type="button" class="sd-set-mini-btn" id="hmp-sum-set-copy">复制</button>
              <button type="button" class="sd-set-mini-btn" id="hmp-sum-set-regen">生成</button>
            </div>
          </div>
          <textarea class="sd-set-summary-text" id="hmp-sum-set-text" readonly placeholder="点击对话框的“总结”按钮或此处的“重新生成”，将基于完整会话与工具调用过程生成并持久化展示在此处。"></textarea>
          <div class="sd-set-status" id="hmp-sum-set-status"></div>
        </section>
      </div>
      <div class="sd-empty" id="hmp-sd-empty">点击刷新或等待会话数据…</div>
      <table class="sd-table" id="hmp-sd-table" hidden>
        <thead>
          <tr>
            <th>轮次 / 步骤</th>
            <th class="col-wide">触发</th>
            <th class="col-wide">执行内容</th>
            <th class="num">上下文</th>
            <th class="num">输出</th>
            <th class="num">命中</th>
            <th class="num col-wide">首 token</th>
            <th class="num col-wide">模型用时</th>
            <th class="num">输出速度</th>
            <th class="num">总用时</th>
          </tr>
        </thead>
        <tbody id="hmp-sd-tbody"></tbody>
        <tfoot id="hmp-sd-tfoot"></tfoot>
      </table>
    </div>
    <footer class="sd-footer">
      <span id="hmp-sd-foot-count">—</span>
      <div class="sd-footer-actions">
        <button type="button" class="sd-footer-btn" id="hmp-sd-sort">正序</button>
        <button type="button" class="sd-footer-btn" id="hmp-sd-toggle-all">展开全部</button>
      </div>
    </footer>
  `;

  // --- Session Summary Popover DOM -----------------------------------------
  const summaryPopover = document.createElement('div');
  summaryPopover.className = 'summary-popover';
  summaryPopover.setAttribute('role', 'dialog');
  summaryPopover.setAttribute('aria-label', '会话总结');
  summaryPopover.innerHTML = `
    <div class="sum-head">
      <div class="sum-title-wrap">
        <strong class="sum-title">会话总结 (Handoff)</strong>
        <span class="sum-meta" id="hmp-sum-pop-meta">—</span>
      </div>
      <div class="sum-actions">
        <button type="button" class="sum-btn primary" id="hmp-sum-pop-regen">生成</button>
        <button type="button" class="sum-btn" id="hmp-sum-pop-copy">复制</button>
        <button type="button" class="sum-btn" id="hmp-sum-pop-close" title="关闭" aria-label="关闭">×</button>
      </div>
    </div>
    <div class="sum-status" id="hmp-sum-pop-status"></div>
    <textarea class="sum-text" id="hmp-sum-pop-text" readonly placeholder="正在准备会话总结…"></textarea>
  `;

  shadow.append(style, panel, submenu, ctxCard, statsDrawer, summaryPopover);

  const $ctx = id => shadow.getElementById(id);

  function ensureMounted() {
    if (!host.isConnected && document.body) {
      document.body.appendChild(host);
    }
  }

  function applyTheme() {
    const vars = themeVars(detectDarkTheme());
    for (const [k, v] of Object.entries(vars)) {
      panel.style.setProperty(k, v);
      submenu.style.setProperty(k, v);
      ctxCard.style.setProperty(k, v);
      statsDrawer.style.setProperty(k, v);
      summaryPopover.style.setProperty(k, v);
    }
    for (const entry of ctxChips.values()) {
      for (const [k, v] of Object.entries(vars)) {
        entry.host.style.setProperty(k, v);
        if (entry.statsHost) entry.statsHost.style.setProperty(k, v);
        if (entry.summaryHost) entry.summaryHost.style.setProperty(k, v);
      }
    }
  }

  // --- Model Picker Logic --------------------------------------------------
  function readSelector(trigger) {
    if (!trigger) return null;
    const key = Object.keys(trigger).find(k => k.startsWith('__reactFiber$'));
    if (!key) return null;
    let fiber = trigger[key];
    if (!fiber) return null;
    if (fiber.alternate) {
      let root = fiber;
      while (root.return) root = root.return;
      if (root.stateNode?.current && root !== root.stateNode.current) {
        fiber = fiber.alternate;
      }
    }
    for (let node = fiber; node; node = node.return) {
      const props = node.memoizedProps;
      if (!props || typeof props !== 'object') continue;
      const cand = props.value && typeof props.value === 'object' ? props.value : props;
      if (typeof cand.setSelectedModel === 'function' && Array.isArray(cand.modelOptions)) {
        return cand;
      }
    }
    return null;
  }

  function isOrchestratorOption(option) {
    if (!option || typeof option !== 'object') return false;
    const fields = [option.label, option.value, option.id, option.model, option.name];
    return fields.some(v => typeof v === 'string' && ORCHESTRATOR_RE.test(v));
  }

  function parseOption(option) {
    const label = typeof option?.label === 'string' ? option.label.trim() : '';
    const m = TIER_RE.exec(label);
    if (!m) {
      return { baseName: label, tier: null, option };
    }
    return {
      baseName: m[1].trim(),
      tier: m[2].toLowerCase(),
      option,
    };
  }

  function groupOptions(modelOptions) {
    const map = new Map();
    const order = [];
    for (const opt of modelOptions) {
      if (!opt || typeof opt.label !== 'string' || !opt.label.trim()) continue;
      if (isOrchestratorOption(opt)) continue;
      const parsed = parseOption(opt);
      let entry = map.get(parsed.baseName);
      if (!entry) {
        entry = { baseName: parsed.baseName, variants: [] };
        map.set(parsed.baseName, entry);
        order.push(entry);
      }
      entry.variants.push(parsed);
    }
    for (const entry of order) {
      entry.variants.sort((a, b) => {
        const ia = a.tier ? TIER_ORDER.indexOf(a.tier) : -1;
        const ib = b.tier ? TIER_ORDER.indexOf(b.tier) : -1;
        return ia - ib;
      });
    }
    return order;
  }

  function pickVariantForModel(entry, preferredTier) {
    const enabled = entry.variants.filter(v => !v.option.disabled);
    const pool = enabled.length ? enabled : entry.variants;
    if (!pool.length) return null;
    if (preferredTier) {
      const exact = pool.find(v => v.tier === preferredTier);
      if (exact) return exact.option;
      if (preferredTier === 'xhigh' || preferredTier === 'extra' || preferredTier === 'max') {
        const fallback = pool.find(v => v.tier === 'high');
        if (fallback) return fallback.option;
      }
    }
    return (
      pool.find(v => v.tier === 'high')?.option ||
      pool.find(v => v.tier === 'medium')?.option ||
      pool.find(v => v.tier === 'low')?.option ||
      pool[0].option
    );
  }

  function positionPanel(trigger) {
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    const gap = 6;

    panel.style.left = '0px';
    panel.style.top = '0px';
    const pRect = panel.getBoundingClientRect();

    let left = rect.left;
    if (left + pRect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - pRect.width - margin);
    }
    if (left < margin) left = margin;

    let top = rect.top - pRect.height - gap;
    if (top < margin) {
      top = Math.min(window.innerHeight - pRect.height - margin, rect.bottom + gap);
    }

    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }

  function positionSubmenu(anchor) {
    if (!anchor || !anchor.isConnected) return;
    const margin = 8;
    const gap = 4;
    const pRect = panel.getBoundingClientRect();
    const aRect = anchor.getBoundingClientRect();

    submenu.style.left = '0px';
    submenu.style.top = '0px';
    const sRect = submenu.getBoundingClientRect();

    let left = pRect.right + gap;
    if (left + sRect.width > window.innerWidth - margin) {
      left = pRect.left - sRect.width - gap;
    }
    if (left < margin) left = margin;

    let top = aRect.top - 4;
    if (top + sRect.height > window.innerHeight - margin) {
      top = window.innerHeight - sRect.height - margin;
    }
    if (top < margin) top = margin;

    submenu.style.left = `${Math.round(left)}px`;
    submenu.style.top = `${Math.round(top)}px`;
  }

  function hideSubmenu() {
    clearTimeout(submenuCloseTimer);
    submenuCloseTimer = null;
    submenu.classList.remove('open');
    if (activeSubmenuAnchor) {
      activeSubmenuAnchor.classList.remove('submenu-open');
    }
    isSubmenuOpen = false;
  }

  function scheduleSubmenuClose() {
    clearTimeout(submenuCloseTimer);
    submenuCloseTimer = setTimeout(() => {
      if (!isPointerOverSubmenu) {
        hideSubmenu();
      }
    }, 140);
  }

  function renderSubmenu(orchestratorOptions, selectedModel, anchor) {
    if (!orchestratorOptions.length || !anchor) {
      hideSubmenu();
      return;
    }
    const selectedLabel = typeof selectedModel?.label === 'string' ? selectedModel.label : '';
    submenuModelsEl.textContent = '';
    for (const opt of orchestratorOptions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = !!selectedLabel && opt.label === selectedLabel;
      btn.className = 'model-item' + (isSelected ? ' selected' : '');
      btn.disabled = !!opt.disabled;
      btn.title = opt.label;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'model-name';
      nameSpan.textContent = opt.label;

      const checkSpan = document.createElement('span');
      checkSpan.className = 'check';
      checkSpan.textContent = isSelected ? '✓' : '';

      btn.append(nameSpan, checkSpan);
      btn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        const fresh = readSelector(activeTrigger);
        if (!fresh || fresh.locked) return;
        const match = fresh.modelOptions.find(o => o?.label === opt.label && isOrchestratorOption(o));
        if (!match) return;
        try {
          fresh.setSelectedModel(match);
        } catch {}
        scheduleRefresh();
      });
      submenuModelsEl.appendChild(btn);
    }

    activeSubmenuAnchor = anchor;
    anchor.classList.add('submenu-open');
    submenu.classList.add('open');
    positionSubmenu(anchor);
    isSubmenuOpen = true;
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    requestAnimationFrame(() => {
      if (isOpen && activeTrigger) renderPanel();
    });
    refreshTimer = setTimeout(() => {
      if (isOpen && activeTrigger) renderPanel();
    }, 60);
  }

  function renderPanel() {
    if (!activeTrigger || !activeTrigger.isConnected) {
      hidePanel();
      return false;
    }
    const selector = readSelector(activeTrigger);
    if (!selector || selector.locked || selector.open) {
      hidePanel();
      return false;
    }

    hideCtxCard();

    const groups = groupOptions(selector.modelOptions);
    const orchestratorOptions = selector.modelOptions.filter(
      opt => opt && typeof opt.label === 'string' && opt.label.trim() && isOrchestratorOption(opt)
    );
    if (!groups.length && !orchestratorOptions.length) {
      hidePanel();
      return false;
    }

    const wasSubmenuOpen = isSubmenuOpen;
    const isCurrentOrchestrator = isOrchestratorOption(selector.selectedModel);
    const currentParsed = isCurrentOrchestrator
      ? { baseName: '', tier: null, option: selector.selectedModel }
      : parseOption(selector.selectedModel);
    const currentBase = currentParsed.baseName;
    const currentTier = currentParsed.tier;
    const currentGroup = groups.find(g => g.baseName === currentBase) || null;

    applyTheme();

    modelsEl.textContent = '';
    for (const group of groups) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = !isCurrentOrchestrator && group.baseName === currentBase;
      const allDisabled = group.variants.every(v => v.option.disabled);
      btn.className = 'model-item' + (isSelected ? ' selected' : '');
      btn.disabled = allDisabled;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'model-name';
      nameSpan.textContent = group.baseName;

      const checkSpan = document.createElement('span');
      checkSpan.className = 'check';
      checkSpan.textContent = isSelected ? '✓' : '';

      btn.append(nameSpan, checkSpan);
      btn.addEventListener('pointerenter', () => {
        if (isSubmenuOpen) scheduleSubmenuClose();
      });
      btn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        hideSubmenu();
        const fresh = readSelector(activeTrigger);
        if (!fresh || fresh.locked) return;
        const freshGroups = groupOptions(fresh.modelOptions);
        const targetGroup = freshGroups.find(g => g.baseName === group.baseName);
        if (!targetGroup) return;
        const freshCurrent = isOrchestratorOption(fresh.selectedModel)
          ? { tier: null }
          : parseOption(fresh.selectedModel);
        const option = pickVariantForModel(targetGroup, freshCurrent.tier);
        if (!option) return;
        try {
          fresh.setSelectedModel(option);
        } catch {}
        scheduleRefresh();
      });
      modelsEl.appendChild(btn);
    }

    let orchBtn = null;
    if (orchestratorOptions.length) {
      if (groups.length) {
        const divider = document.createElement('div');
        divider.className = 'model-divider';
        modelsEl.appendChild(divider);
      }

      orchBtn = document.createElement('button');
      orchBtn.type = 'button';
      orchBtn.className = 'model-item' + (isCurrentOrchestrator ? ' selected' : '');
      orchBtn.disabled = orchestratorOptions.every(o => o.disabled);
      orchBtn.title = isCurrentOrchestrator && selector.selectedModel?.label
        ? selector.selectedModel.label
        : 'Orchestrator';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'model-name';
      nameSpan.textContent = isCurrentOrchestrator && selector.selectedModel?.label
        ? selector.selectedModel.label
        : 'Orchestrator';

      const tailSpan = document.createElement('span');
      tailSpan.className = 'submenu-tail';
      if (isCurrentOrchestrator) {
        const checkSpan = document.createElement('span');
        checkSpan.className = 'check';
        checkSpan.textContent = '✓';
        tailSpan.appendChild(checkSpan);
      }
      const arrowSpan = document.createElement('span');
      arrowSpan.className = 'submenu-arrow';
      arrowSpan.textContent = '›';
      tailSpan.appendChild(arrowSpan);

      orchBtn.append(nameSpan, tailSpan);
      orchBtn.addEventListener('pointerenter', () => {
        clearTimeout(submenuCloseTimer);
        renderSubmenu(orchestratorOptions, selector.selectedModel, orchBtn);
      });
      orchBtn.addEventListener('pointerleave', () => {
        scheduleSubmenuClose();
      });
      orchBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        clearTimeout(submenuCloseTimer);
        if (isSubmenuOpen) {
          hideSubmenu();
        } else {
          renderSubmenu(orchestratorOptions, selector.selectedModel, orchBtn);
        }
      });
      modelsEl.appendChild(orchBtn);
    }

    const tieredVariants = currentGroup ? currentGroup.variants.filter(v => v.tier) : [];
    if (tieredVariants.length >= 2) {
      effortGroup.textContent = '';
      for (const variant of tieredVariants) {
        const btn = document.createElement('button');
        btn.type = 'button';
        const selected = variant.tier === currentTier;
        btn.className = 'effort-btn' + (selected ? ' selected' : '');
        btn.disabled = !!variant.option.disabled;
        btn.textContent = TIER_SHORT[variant.tier] || variant.tier;
        btn.title = variant.option.label;
        btn.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          const fresh = readSelector(activeTrigger);
          if (!fresh || fresh.locked) return;
          const match = fresh.modelOptions.find(o => o?.label === variant.option.label);
          if (!match) return;
          try {
            fresh.setSelectedModel(match);
          } catch {}
          hidePanel();
        });
        effortGroup.appendChild(btn);
      }
      effortSection.style.display = 'flex';
    } else {
      effortSection.style.display = 'none';
    }

    ensureMounted();
    panel.classList.add('open');
    positionPanel(activeTrigger);
    isOpen = true;

    if (wasSubmenuOpen && orchBtn) {
      renderSubmenu(orchestratorOptions, selector.selectedModel, orchBtn);
    } else {
      hideSubmenu();
    }
    return true;
  }

  function hidePanel() {
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
    clearTimeout(refreshTimer);
    openTimer = null;
    closeTimer = null;
    refreshTimer = null;
    hideSubmenu();
    panel.classList.remove('open');
    isOpen = false;
  }

  function scheduleClose() {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      if (!isPointerOverPanel && !isPointerOverSubmenu && !isPointerOverTrigger) {
        hidePanel();
      }
    }, 220);
  }

  // --- Ctx Ring + Hover Quota Card (USD) -----------------------------------
  const ctxChips = new Map(); // triggerEl -> { host, root, btn, ring, pctEl, data, lastFetch, pending, convId }
  let activeCtxEntry = null;
  let isCtxCardOpen = false;
  let isPointerOverCtxCard = false;
  let isPointerOverCtxChip = false;
  let ctxOpenTimer = null;
  let ctxCloseTimer = null;
  let chosenGroupId = null;
  let lastAutoGroupId = null;
  let lastQuotaHoverAt = 0;

  function visibleEl(el) {
    return (
      el &&
      el.isConnected &&
      !el.closest('[hidden],[inert]') &&
      el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== 'hidden'
    );
  }

  function fiberCascadeId(el) {
    if (!el) return null;
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    if (!key) return null;
    for (let fiber = el[key], hops = 0; fiber && hops < 40; fiber = fiber.return, hops++) {
      const props = fiber.memoizedProps;
      if (props && typeof props === 'object' && Object.hasOwn(props, 'cascadeId')) {
        const cid = props.cascadeId;
        if (typeof cid === 'string' && GUID.test(cid)) return cid.toLowerCase();
      }
    }
    return null;
  }

  function findConversationId(trigger) {
    if (!trigger || !trigger.isConnected) return null;
    const readAttr = el => {
      const id = el?.getAttribute?.('data-cascade-id');
      return id && GUID.test(id) ? id.toLowerCase() : null;
    };
    for (let el = trigger, hops = 0; el && el !== document.body && hops < 32; el = el.parentElement, hops++) {
      const attrId = readAttr(el);
      if (attrId) return attrId;
      if (el.matches?.('[data-testid="conversation-view"]')) {
        const id = readAttr(el);
        if (id) return id;
      }
    }
    const viaFiber = fiberCascadeId(trigger);
    if (viaFiber) return viaFiber;
    // Check sibling conversation-view containers sharing a nearby ancestor.
    for (let scope = trigger.parentElement, hops = 0; scope && scope !== document.body && hops < 10; scope = scope.parentElement, hops++) {
      const views = Array.from(scope.querySelectorAll('[data-testid="conversation-view"][data-cascade-id]')).filter(visibleEl);
      const ids = [...new Set(views.map(readAttr).filter(Boolean))];
      if (ids.length === 1) return ids[0];
      if (ids.length > 1) break;
    }
    const m = location.pathname.match(/\/c\/([0-9a-f-]{36})/i);
    return m && GUID.test(m[1]) ? m[1].toLowerCase() : null;
  }

  function findComposerSlot(trigger) {
    if (!trigger || !trigger.isConnected) return null;
    const box = trigger.closest('[data-testid="agent-input-box"]');
    const editor = box
      ? box.querySelector('[contenteditable="true"]')
      : document.querySelector('[role="combobox"][contenteditable="true"], [role="textbox"][contenteditable="true"], [aria-label="Message input"]');
    let row = trigger.parentElement;
    if (editor) {
      while (
        row?.parentElement &&
        !row.parentElement.contains(editor) &&
        row.parentElement !== document.body &&
        row.parentElement !== document.documentElement
      ) {
        row = row.parentElement;
      }
    }
    if (!row || row === document.body || (editor && row.contains(editor))) {
      row = trigger.parentElement;
    }
    if (!row) return null;
    let branch = trigger;
    while (branch.parentElement && branch.parentElement !== row) {
      branch = branch.parentElement;
    }
    if (branch.parentElement !== row) return null;
    return { row, branch };
  }

  function createCtxChip(trigger) {
    const chipHost = document.createElement('div');
    chipHost.setAttribute(CTX_CHIP_ATTR, VERSION);
    chipHost.style.cssText = 'display:inline-flex;align-items:center;flex:0 0 auto;margin:0 4px;vertical-align:middle;';
    const chipShadow = chipHost.attachShadow({ mode: 'open' });
    const chipStyle = document.createElement('style');
    chipStyle.textContent = `
      :host { all: initial; display: inline-flex; align-items: center; }
      .ctx-chip {
        appearance: none;
        border: 0;
        background: transparent;
        color: var(--hmp-muted, #9ca3af);
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 24px;
        padding: 2px 5px;
        border-radius: 6px;
        cursor: pointer;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        font-size: 11px;
        line-height: 1;
        white-space: nowrap;
        user-select: none;
      }
      .ctx-chip:hover,
      .ctx-chip.active {
        background: var(--hmp-hover, rgba(255, 255, 255, 0.08));
        color: var(--hmp-fg, #eceef2);
      }
      .context-ring {
        display: inline-block;
        flex: none;
        width: 12px;
        height: 12px;
        border-radius: 50%;
        background: conic-gradient(var(--ring-color, var(--hmp-ring, #8ab4f8)) var(--used-angle, 0deg), var(--hmp-ring-track, rgba(255, 255, 255, 0.16)) 0);
        -webkit-mask: radial-gradient(circle, transparent 43%, #000 47%);
        mask: radial-gradient(circle, transparent 43%, #000 47%);
      }
      .ctx-pct {
        font-weight: 550;
        font-variant-numeric: tabular-nums;
      }
      .ctx-pct:empty {
        display: none;
      }
    `;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ctx-chip';
    btn.setAttribute('aria-label', '上下文窗口与额度');
    const ring = document.createElement('span');
    ring.className = 'context-ring';
    ring.setAttribute('aria-hidden', 'true');
    const pctEl = document.createElement('strong');
    pctEl.className = 'ctx-pct';
    btn.append(ring, pctEl);
    chipShadow.append(chipStyle, btn);

    const vars = themeVars(detectDarkTheme());
    for (const [k, v] of Object.entries(vars)) {
      chipHost.style.setProperty(k, v);
    }

    // --- Inline Conversation Stats Hotspot Bar (below composer) ------------
    const statsHost = document.createElement('div');
    statsHost.setAttribute(STATS_BAR_ATTR, VERSION);
    statsHost.style.cssText = 'display:none;width:100%;flex:0 0 auto;';
    const statsShadow = statsHost.attachShadow({ mode: 'open' });
    const statsStyle = document.createElement('style');
    statsStyle.textContent = `
      :host { all: initial; display: block; width: 100%; }
      * { box-sizing: border-box; }
      .stats-wrap {
        width: 100%;
        border-top: 1px solid var(--hmp-sep, rgba(255, 255, 255, 0.08));
        padding: 3px 8px;
        display: flex;
        align-items: center;
        justify-content: flex-start;
      }
      .stats-hotspot {
        appearance: none;
        border: 0;
        background: transparent;
        color: var(--hmp-muted, #9ca3af);
        display: inline-flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px 14px;
        padding: 3px 8px;
        border-radius: 6px;
        cursor: pointer;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        font-size: 11.5px;
        line-height: 1.3;
        font-variant-numeric: tabular-nums;
        user-select: none;
        transition: background-color 120ms ease, color 120ms ease;
      }
      .stats-hotspot:hover,
      .stats-hotspot.active {
        background: var(--hmp-hover, rgba(255, 255, 255, 0.08));
        color: var(--hmp-fg, #eceef2);
      }
      .stats-group {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        white-space: nowrap;
      }
      .stats-hotspot svg {
        width: 13px;
        height: 13px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.35;
        stroke-linecap: round;
        stroke-linejoin: round;
        flex: none;
        opacity: 0.85;
      }
      .dot-sep {
        opacity: 0.55;
      }
    `;
    const statsWrap = document.createElement('div');
    statsWrap.className = 'stats-wrap';
    const statsBtn = document.createElement('button');
    statsBtn.type = 'button';
    statsBtn.className = 'stats-hotspot';
    statsBtn.title = '点击在侧边栏查看完整统计';
    statsBtn.setAttribute('aria-label', '查看会话完整统计');
    statsBtn.innerHTML = `
      <span class="stats-group">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 11.2a6 6 0 1 1 11 0"/><path d="M8 9.2 10.6 6"/><circle cx="8" cy="9.5" r="1"/></svg>
        <span class="sd-rs">—</span>
        <span class="dot-sep">·</span>
        <span class="sd-tps">— tok/s</span>
      </span>
      <span class="stats-group">
        <svg viewBox="0 0 16 16" aria-hidden="true"><ellipse cx="8" cy="4" rx="4.8" ry="1.9"/><path d="M3.2 4v8c0 1.1 2.15 1.9 4.8 1.9s4.8-.8 4.8-1.9V4M3.2 8c0 1.1 2.15 1.9 4.8 1.9s4.8-.8 4.8-1.9"/></svg>
        <span class="sd-tok">— tok</span>
        <span class="dot-sep">·</span>
        <span class="sd-hit">—</span>
        <span class="dot-sep sd-cost-sep" style="display:none">·</span>
        <span class="sd-cost" style="display:none"></span>
      </span>
    `;
    statsWrap.appendChild(statsBtn);
    statsShadow.append(statsStyle, statsWrap);

    // --- Inline Session Summary Button (beside 关联任务) -------------------
    const summaryHost = document.createElement('div');
    summaryHost.setAttribute(SUMMARY_BTN_ATTR, VERSION);
    summaryHost.style.cssText = 'display:inline-flex;align-items:center;flex:0 0 auto;margin:0 2px;vertical-align:middle;';
    const summaryShadow = summaryHost.attachShadow({ mode: 'open' });
    const summaryStyle = document.createElement('style');
    summaryStyle.textContent = `
      :host { all: initial; display: inline-flex; align-items: center; }
      .sum-trigger {
        appearance: none;
        border: 0;
        background: transparent;
        color: var(--hmp-muted, #9ca3af);
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 24px;
        padding: 2px 6px;
        border-radius: 6px;
        cursor: pointer;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        font-size: 11.5px;
        line-height: 1;
        user-select: none;
        white-space: nowrap;
        transition: background-color 120ms ease, color 120ms ease;
      }
      .sum-trigger:hover,
      .sum-trigger.active {
        background: var(--hmp-hover, rgba(255, 255, 255, 0.08));
        color: var(--hmp-fg, #eceef2);
      }
      .sum-trigger svg {
        width: 13px;
        height: 13px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.4;
        stroke-linecap: round;
        stroke-linejoin: round;
        flex: none;
      }
    `;
    const summaryBtn = document.createElement('button');
    summaryBtn.type = 'button';
    summaryBtn.className = 'sum-trigger';
    summaryBtn.title = '查看或生成会话全过程总结 (Handoff)';
    summaryBtn.setAttribute('aria-label', '会话总结');
    summaryBtn.innerHTML = `
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h5.5L12.5 5.5v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M9.5 2.5v3h3M5.3 8h5.4M5.3 10.6h3.8"/></svg>
      <span>总结</span>
    `;
    summaryShadow.append(summaryStyle, summaryBtn);

    for (const [k, v] of Object.entries(vars)) {
      statsHost.style.setProperty(k, v);
      summaryHost.style.setProperty(k, v);
    }

    const entry = {
      trigger,
      host: chipHost,
      btn,
      ring,
      pctEl,
      statsHost,
      statsBtn,
      statsRsEl: statsBtn.querySelector('.sd-rs'),
      statsTpsEl: statsBtn.querySelector('.sd-tps'),
      statsTokEl: statsBtn.querySelector('.sd-tok'),
      statsHitEl: statsBtn.querySelector('.sd-hit'),
      statsCostSepEl: statsBtn.querySelector('.sd-cost-sep'),
      statsCostEl: statsBtn.querySelector('.sd-cost'),
      summaryHost,
      summaryBtn,
      data: null,
      lastFetch: 0,
      pending: false,
      pendingEpoch: 0,
      requestEpoch: 0,
      convId: findConversationId(trigger),
    };

    for (const evt of ['pointerdown', 'mousedown', 'click']) {
      chipHost.addEventListener(evt, e => e.stopPropagation());
      statsHost.addEventListener(evt, e => e.stopPropagation());
      summaryHost.addEventListener(evt, e => e.stopPropagation());
    }

    summaryBtn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      toggleSummaryPopover(entry);
    });

    statsBtn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      toggleStatsDrawer(entry);
    });

    btn.addEventListener('pointerenter', () => {
      isPointerOverCtxChip = true;
      clearTimeout(ctxCloseTimer);
      if (isCtxCardOpen && activeCtxEntry === entry) return;
      clearTimeout(ctxOpenTimer);
      ctxOpenTimer = setTimeout(() => {
        if (isPointerOverCtxChip && entry.host.isConnected) {
          showCtxCard(entry);
        }
      }, 180);
    });

    btn.addEventListener('pointerleave', () => {
      isPointerOverCtxChip = false;
      clearTimeout(ctxOpenTimer);
      scheduleCtxCardClose();
    });

    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      if (isCtxCardOpen && activeCtxEntry === entry) {
        hideCtxCard();
      } else {
        showCtxCard(entry);
      }
    });

    return entry;
  }

  function updateChipVisual(entry) {
    const ctx = entry.data?.context;
    const hasCap = typeof ctx?.usedFraction === 'number' && Number.isFinite(ctx.usedFraction);
    const frac = hasCap ? Math.max(0, Math.min(1, ctx.usedFraction)) : 0;
    const ringColor = !hasCap
      ? 'var(--hmp-ring)'
      : frac >= 0.9
        ? 'var(--hmp-danger)'
        : frac >= 0.75
          ? 'var(--hmp-warning)'
          : 'var(--hmp-ring)';
    entry.ring.style.setProperty('--used-angle', `${frac * 360}deg`);
    entry.ring.style.setProperty('--ring-color', ringColor);
    entry.pctEl.textContent = hasCap ? `${Math.round(frac * 100)}%` : '';
    entry.btn.title = hasCap
      ? `Ctx ${Math.round(frac * 100)}% (${compact(ctx.usedTokens)} / ${compact(ctx.maxTokens)})`
      : '上下文窗口与额度';

    const summary = entry.data?.summary;
    const hasStats = Boolean(
      entry.convId &&
        summary &&
        (summary.rounds > 0 || summary.steps > 0 || (typeof summary.totalTokens === 'number' && summary.totalTokens > 0))
    );
    entry.statsHost.style.display = hasStats ? 'block' : 'none';
    if (hasStats) {
      entry.statsRsEl.textContent = `${summary.rounds} 轮 ${summary.steps} 步`;
      entry.statsTpsEl.textContent = formatHotspotTps(summary.tps);
      entry.statsTokEl.textContent = `${compact(summary.totalTokens)} tok`;
      entry.statsHitEl.textContent = formatHitPct(summary.cacheHitRate, 0);
      const hasCost = typeof summary.costUsd === 'number' && Number.isFinite(summary.costUsd);
      entry.statsCostSepEl.style.display = hasCost ? '' : 'none';
      entry.statsCostEl.style.display = hasCost ? '' : 'none';
      entry.statsCostEl.textContent = hasCost ? formatUsd(summary.costUsd) : '';
    }
    entry.statsBtn.classList.toggle('active', isStatsDrawerOpen && activeStatsEntry === entry);
  }

  function positionCtxCard(anchor) {
    if (!anchor || !anchor.isConnected) return;
    const rect = anchor.getBoundingClientRect();
    const margin = 10;
    const gap = 8;

    ctxCard.style.left = '0px';
    ctxCard.style.top = '0px';
    const cRect = ctxCard.getBoundingClientRect();

    let left = rect.left + rect.width / 2 - cRect.width / 2;
    if (left + cRect.width > window.innerWidth - margin) {
      left = window.innerWidth - cRect.width - margin;
    }
    if (left < margin) left = margin;

    let top = rect.top - cRect.height - gap;
    if (top < margin) {
      top = Math.min(window.innerHeight - cRect.height - margin, rect.bottom + gap);
    }
    if (top < margin) top = margin;

    ctxCard.style.left = `${Math.round(left)}px`;
    ctxCard.style.top = `${Math.round(top)}px`;
  }

  function renderCtxCard(entry) {
    if (!entry || !entry.host.isConnected) {
      hideCtxCard();
      return;
    }
    applyTheme();
    const data = entry.data;
    const ctx = data?.context || null;
    const hasCap = typeof ctx?.usedFraction === 'number' && Number.isFinite(ctx.usedFraction);
    const frac = hasCap ? Math.max(0, Math.min(1, ctx.usedFraction)) : 0;

    $ctx('hmp-ctx-model').textContent = ctx?.model || '—';
    $ctx('hmp-ctx-summary').textContent = hasCap
      ? `${Math.round(frac * 100)}% 已用`
      : data
        ? entry.convId
          ? '上下文容量不可用'
          : '尚无请求'
        : '连接中…';
    $ctx('hmp-ctx-tokens').textContent = ctx
      ? `${compact(ctx.usedTokens)} / ${ctx.maxTokens === null ? '—' : compact(ctx.maxTokens)} toks`
      : '—';

    const fillEl = $ctx('hmp-ctx-fill');
    fillEl.style.width = hasCap ? `${frac * 100}%` : '0%';
    fillEl.style.background =
      hasCap && frac >= 0.9 ? 'var(--hmp-danger)' : hasCap && frac >= 0.75 ? 'var(--hmp-warning)' : '';

    const groups = Array.isArray(data?.groups) ? data.groups : [];
    const triggerText = [
      entry.trigger?.getAttribute?.('aria-label'),
      entry.trigger?.getAttribute?.('title'),
      entry.trigger?.textContent,
      ctx?.model,
    ].filter(Boolean);
    lastAutoGroupId = chooseQuotaGroup(groups, triggerText, null)?.id || null;
    const activeGroup = chooseQuotaGroup(groups, triggerText, chosenGroupId);

    $ctx('hmp-group-name').textContent = activeGroup ? quotaGroupLabel(activeGroup) : '—';
    $ctx('hmp-active-group').hidden = !activeGroup;

    const now = Date.now();
    const pace = activeGroup ? groupQuotaPace(activeGroup, now) : null;
    const paceEl = $ctx('hmp-pace');
    paceEl.hidden = !pace;
    if (pace) {
      $ctx('hmp-pace-text').textContent = pace.label;
      paceEl.setAttribute('data-pace', pace.pace);
      if (pace.critical) paceEl.setAttribute('data-critical', 'true');
      else paceEl.removeAttribute('data-critical');
      paceEl.title = pace.title;
    }

    const visibleWindows = quotaWindowsForGroup(activeGroup);
    const isArgon = quotaGroupKind(activeGroup) === 'gemini-argon';
    const quotaWindows = data?.quotaWindows || {};

    for (const [winKey, prefix] of [['5h', 'five'], ['weekly', 'week']]) {
      const sec = $ctx(`hmp-${prefix}-sec`);
      sec.hidden = !visibleWindows.includes(winKey);
      $ctx(`hmp-${prefix}-title`).textContent = winKey === '5h' ? '5h 额度' : isArgon ? 'Argon 周额度' : '周额度';

      const b = activeGroup?.windows?.[winKey];
      const remaining = quotaRemaining(b);
      const balance = b?.disabled ? '额度暂不可用' : pct(remaining);
      const forecast = quotaForecast(b, winKey, now);

      $ctx(`hmp-${prefix}-countdown`).textContent = countdown(b?.resetAt, now);
      $ctx(`hmp-${prefix}-balance`).textContent = balance;

      const barBg =
        remaining !== null && remaining < 0.05
          ? 'var(--hmp-danger)'
          : (remaining !== null && remaining < 0.2) || forecast?.willExhaust
            ? 'var(--hmp-warning)'
            : '';
      const barFill = $ctx(`hmp-${prefix}-fill`);
      barFill.style.width = remaining !== null ? `${remaining * 100}%` : '0%';
      barFill.style.background = barBg;

      const hatch = Boolean(forecast?.forecastReady && remaining !== null && forecast.projectedRemaining < remaining - 0.005);
      const projFill = $ctx(`hmp-${prefix}-proj`);
      projFill.style.left = hatch ? `${forecast.projectedRemaining * 100}%` : '0%';
      projFill.style.width = hatch ? `${(remaining - forecast.projectedRemaining) * 100}%` : '0%';

      const fEl = $ctx(`hmp-${prefix}-forecast`);
      const showF = Boolean(forecast && typeof forecast.timeRemaining === 'number');
      fEl.hidden = !showF;
      if (showF) {
        if (forecast.willExhaust) {
          fEl.textContent = `约 ${shortEta(forecast.exhaustInMs)} 后耗尽，比重置早 ${shortEta(forecast.earlyByMs)}`;
          fEl.setAttribute('data-alert', 'true');
        } else {
          fEl.removeAttribute('data-alert');
          fEl.textContent = forecast.warmingUp
            ? `已耗 ${pct(forecast.used)} · 采样预热中`
            : `预计重置时剩 ~${pct(forecast.projectedRemaining)}`;
        }
      }

      const noteEl = $ctx(`hmp-${prefix}-note`);
      const note = !data
        ? winKey === visibleWindows[0]
          ? '读取额度…'
          : ''
        : b?.disabled
          ? '此额度窗口已停用。'
          : !b?.available
            ? '账户未返回此额度窗口。'
            : '';
      noteEl.textContent = note;
      noteEl.hidden = !note;

      // USD usage & estimated full quota (replaces token count with USD amount)
      const usageRow = $ctx(`hmp-${prefix}-usage`);
      const winId = activeGroup?.id ? `${activeGroup.id}:${winKey}` : null;
      const winUsage = winId && !b?.disabled && b?.available ? quotaWindows[winId] : null;
      const hasCost = typeof winUsage?.observedCostUsd === 'number' && Number.isFinite(winUsage.observedCostUsd) && winUsage.observedCostUsd > 0;
      const hasFullUsd = typeof winUsage?.estimatedFullUsd === 'number' && Number.isFinite(winUsage.estimatedFullUsd) && winUsage.estimatedFullUsd > 0;
      const hasObsTokens = typeof winUsage?.observedTokens === 'number' && winUsage.observedTokens > 0;
      const showUsage = Boolean(hasCost || hasFullUsd || hasObsTokens);
      usageRow.hidden = !showUsage;
      if (showUsage) {
        const usedText = hasCost ? formatUsd(winUsage.observedCostUsd) : '暂无标价';
        const fullText = hasFullUsd ? ` (约 ${formatUsd(winUsage.estimatedFullUsd)} 满额)` : '';
        $ctx(`hmp-${prefix}-usage-val`).textContent = `${usedText}${fullText}`;
        usageRow.title =
          '当前账号该额度周期内按官网 API 标价换算的本机实测金额；满额为等效 API 成本估算参考' +
          (hasObsTokens ? `（本周期实测 ${compact(winUsage.observedTokens)} tokens）` : '');
      }
    }

    const errEl = $ctx('hmp-quota-error');
    const errText = data?.error && !data.transient ? String(data.error) : '';
    errEl.textContent = errText;
    errEl.hidden = !errText;

    // Sibling quota groups
    const sibWrap = $ctx('hmp-quota-siblings');
    const siblings = activeGroup ? groups.filter(g => g.id !== activeGroup.id) : groups;
    sibWrap.hidden = !siblings.length;
    sibWrap.textContent = '';
    for (const g of siblings) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quota-sibling';
      const wins = quotaWindowsForGroup(g);
      const sibArgon = quotaGroupKind(g) === 'gemini-argon';

      const lbl = document.createElement('span');
      lbl.className = 'sibling-label';
      const dot = document.createElement('i');
      dot.className = 'sibling-dot';
      const name = document.createElement('span');
      name.className = 'sibling-name';
      name.textContent = quotaGroupLabel(g);
      lbl.append(dot, name);

      const metrics = document.createElement('span');
      metrics.className = 'sibling-metrics';
      for (const w of wins) {
        const b = g?.windows?.[w];
        const rem = quotaRemaining(b);
        const winEl = document.createElement('span');
        winEl.className = 'sibling-win';
        const tag = document.createElement('span');
        tag.className = 'sibling-tag';
        tag.textContent = w === '5h' ? '5h' : sibArgon ? 'Argon周' : '周';
        const val = document.createElement('span');
        val.className = 'sibling-val';
        val.textContent = b?.disabled ? '—' : pct(rem);
        const bar = document.createElement('i');
        bar.className = 'sibling-bar';
        const fill = document.createElement('i');
        fill.style.width = rem !== null ? `${rem * 100}%` : '0%';
        if (rem !== null && rem < 0.05) fill.style.background = 'var(--hmp-danger)';
        else if (rem !== null && rem < 0.2) fill.style.background = 'var(--hmp-warning)';
        bar.append(fill);
        winEl.append(tag, val, bar);
        metrics.append(winEl);
      }
      btn.append(lbl, metrics);
      btn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        chosenGroupId = g.id === lastAutoGroupId ? null : g.id;
        renderCtxCard(entry);
        positionCtxCard(entry.btn);
      });
      sibWrap.append(btn);
    }
  }

  function showCtxCard(entry) {
    if (!entry || !entry.host.isConnected) return;
    hidePanel();
    clearTimeout(ctxOpenTimer);
    clearTimeout(ctxCloseTimer);
    if (activeCtxEntry && activeCtxEntry !== entry) {
      activeCtxEntry.btn.classList.remove('active');
    }
    activeCtxEntry = entry;
    entry.btn.classList.add('active');
    ensureMounted();
    renderCtxCard(entry);
    ctxCard.classList.add('open');
    positionCtxCard(entry.btn);
    isCtxCardOpen = true;

    if (Date.now() - lastQuotaHoverAt > 4000) {
      lastQuotaHoverAt = Date.now();
      void refreshCtxEntry(entry, { quotaRefresh: true });
    }
  }

  function hideCtxCard() {
    clearTimeout(ctxOpenTimer);
    clearTimeout(ctxCloseTimer);
    ctxOpenTimer = null;
    ctxCloseTimer = null;
    if (activeCtxEntry) {
      activeCtxEntry.btn.classList.remove('active');
      activeCtxEntry = null;
    }
    ctxCard.classList.remove('open');
    isCtxCardOpen = false;
  }

  function scheduleCtxCardClose() {
    clearTimeout(ctxCloseTimer);
    ctxCloseTimer = setTimeout(() => {
      if (!isPointerOverCtxCard && !isPointerOverCtxChip) {
        hideCtxCard();
      }
    }, 180);
  }

  // --- Conversation Stats Sidebar & Full-Dialog Controller -----------------
  const LS_EXPANDED_KEY = 'ag-custom-stats-expanded';
  const LS_ORDER_KEY = 'ag-custom-stats-order';
  const LS_WIDTH_KEY = 'ag-custom-stats-width';
  const lsGet = key => {
    try { return localStorage.getItem(key); } catch { return null; }
  };
  const lsSet = (key, val) => {
    try { localStorage.setItem(key, String(val)); } catch {}
  };
  const clampSidebarWidth = w => {
    const maxW = Math.max(360, Math.min(720, Math.round(window.innerWidth * 0.65)));
    return Math.max(320, Math.min(maxW, Math.round(Number(w) || 416)));
  };

  let isStatsDrawerOpen = false;
  let isStatsExpanded = lsGet(LS_EXPANDED_KEY) === '1';
  let statsOrderDesc = lsGet(LS_ORDER_KEY) === 'desc';
  let statsSidebarWidth = clampSidebarWidth(lsGet(LS_WIDTH_KEY));
  let activeStatsEntry = null;
  let statsConvId = null;
  let statsDetails = null;
  let statsLoading = false;
  let statsLastFetch = 0;
  let statsFetchedSummaryFp = '';
  let lastStatsRenderKey = '';
  const expandedTurns = new Set();
  const expandedSteps = new Set(); // `${turnIndex}:${stepIndex}`
  const turnViewMode = new Map(); // turnIndex -> 'timeline' | 'files'
  let expandedInitConvId = null;

  function formatSignedDelta(delta) {
    if (typeof delta !== 'number' || !Number.isFinite(delta)) return '';
    if (Math.abs(delta) < 500) return '';
    const sign = delta > 0 ? '+' : '-';
    return `${sign}${compact(Math.abs(delta))}`;
  }

  function resetStatsViewState() {
    expandedTurns.clear();
    expandedSteps.clear();
    turnViewMode.clear();
    expandedInitConvId = null;
    lastStatsRenderKey = '';
  }

  function summaryFingerprint(summary) {
    if (!summary || typeof summary !== 'object') return '';
    return JSON.stringify([
      summary.conversationId || null,
      summary.rounds ?? null,
      summary.steps ?? null,
      summary.totalTokens ?? null,
      summary.outputTokens ?? null,
      summary.cacheHitRate ?? null,
      summary.costUsd ?? null,
      summary.tps ?? null,
      summary.status ?? null,
    ]);
  }

  function findMainDialogRect(entry) {
    const candidates = [];
    const fromTrigger = entry?.trigger?.closest?.('[data-testid="conversation-view"]');
    if (fromTrigger && visibleEl(fromTrigger)) candidates.push(fromTrigger);
    for (const el of document.querySelectorAll('[data-testid="conversation-view"]')) {
      if (visibleEl(el) && !candidates.includes(el)) candidates.push(el);
    }
    let best = null;
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      if (r.width >= 440 && r.height >= 260) {
        if (!best || r.width * r.height > best.width * best.height) best = r;
      }
    }
    const bottomReserve = 120;
    if (best) {
      const pad = 6;
      const minTop = 40;
      const left = Math.max(pad, Math.round(best.left));
      const top = Math.max(minTop, Math.round(best.top));
      const width = Math.min(window.innerWidth - left - pad, Math.round(best.width));
      const maxHeight = Math.max(220, window.innerHeight - top - bottomReserve);
      const height = Math.min(maxHeight, Math.round(best.height - Math.max(0, minTop - best.top)));
      return { left, top, width, height };
    }
    const left = Math.min(260, Math.round(window.innerWidth * 0.16));
    return {
      left,
      top: 40,
      width: Math.max(520, window.innerWidth - left - 12),
      height: Math.max(220, window.innerHeight - 40 - bottomReserve),
    };
  }

  function positionStatsDrawer() {
    if (!isStatsDrawerOpen) return;
    const expandBtn = $ctx('hmp-sd-expand');
    const expandLabel = $ctx('hmp-sd-expand-label');
    const expandIcon = $ctx('hmp-sd-expand-icon');
    if (isStatsExpanded) {
      const r = findMainDialogRect(activeStatsEntry);
      statsDrawer.classList.add('expanded');
      statsDrawer.style.left = `${r.left}px`;
      statsDrawer.style.top = `${r.top}px`;
      statsDrawer.style.width = `${r.width}px`;
      statsDrawer.style.height = `${r.height}px`;
      statsDrawer.style.right = 'auto';
      statsDrawer.style.bottom = 'auto';
      if (expandLabel) expandLabel.textContent = '恢复侧栏';
      if (expandBtn) expandBtn.title = '恢复右侧窄边栏';
      if (expandIcon) expandIcon.innerHTML = '<path d="M6 2.5v4H2M6 6.5 2 2.5M10 13.5v-4h4M10 9.5l4 4"/>';
    } else {
      statsDrawer.classList.remove('expanded');
      statsDrawer.style.left = '';
      statsDrawer.style.top = '';
      statsDrawer.style.width = `${clampSidebarWidth(statsSidebarWidth)}px`;
      statsDrawer.style.height = '';
      statsDrawer.style.right = '';
      statsDrawer.style.bottom = '';
      if (expandLabel) expandLabel.textContent = '展开全宽';
      if (expandBtn) expandBtn.title = '占据整个主对话框';
      if (expandIcon) expandIcon.innerHTML = '<path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9"/>';
    }
  }

  function renderStatsDrawer({ forceRender = false } = {}) {
    if (!isStatsDrawerOpen) return;
    applyTheme();
    positionStatsDrawer();

    const pillEl = $ctx('hmp-sd-pill');
    const summaryEl = $ctx('hmp-sd-summary');
    const emptyEl = $ctx('hmp-sd-empty');
    const tableEl = $ctx('hmp-sd-table');
    const tbody = $ctx('hmp-sd-tbody');
    const tfoot = $ctx('hmp-sd-tfoot');
    const footCount = $ctx('hmp-sd-foot-count');
    const toggleAllBtn = $ctx('hmp-sd-toggle-all');
    const sortBtn = $ctx('hmp-sd-sort');

    const details = statsDetails;
    const summary = details?.summary || activeStatsEntry?.data?.summary || null;
    const turns = Array.isArray(details?.turns) ? details.turns : [];

    // Scroll to latest turn on first render of a conversation; keep all turns collapsed by default.
    let justInitializedConv = false;
    if (turns.length && expandedInitConvId !== statsConvId) {
      expandedInitConvId = statsConvId;
      justInitializedConv = true;
      expandedTurns.clear();
      expandedSteps.clear();
      turnViewMode.clear();
    }

    const lastTurn = turns[turns.length - 1] || null;
    const renderKey = JSON.stringify([
      statsConvId,
      isStatsExpanded,
      statsOrderDesc,
      statsLoading && !turns.length,
      details?.error || null,
      summaryFingerprint(summary),
      turns.length,
      lastTurn?.index ?? null,
      lastTurn?.stepCount ?? null,
      lastTurn?.outputTokens ?? null,
      lastTurn?.totalSeconds ?? null,
      [...expandedTurns].sort((a, b) => a - b),
      [...expandedSteps].sort(),
      [...turnViewMode.entries()].sort((a, b) => a[0] - b[0]),
    ]);

    if (sortBtn) {
      sortBtn.textContent = statsOrderDesc ? '最新在前' : '正序';
      sortBtn.title = statsOrderDesc ? '当前：最新轮次在前，点击切换为正序' : '当前：第 1 轮在前，点击切换为最新在前';
    }

    if (!forceRender && renderKey === lastStatsRenderKey) return;
    lastStatsRenderKey = renderKey;

    if (summary) {
      pillEl.textContent = `${summary.rounds} 轮 · ${summary.steps} 步`;
      const costItem =
        typeof summary.costUsd === 'number' && Number.isFinite(summary.costUsd)
          ? `<span class="sd-summary-item">预估花费 <strong>${formatUsd(summary.costUsd)}</strong></span>`
          : '';
      summaryEl.innerHTML = `
        <span class="sd-summary-item">输出速度 <strong>${formatTps(summary.tps)}</strong></span>
        <span class="sd-summary-item">总 Token <strong>${compact(summary.totalTokens)}</strong></span>
        <span class="sd-summary-item">缓存命中 <strong>${formatHitPct(summary.cacheHitRate, 1)}</strong></span>
        ${costItem}
        <span class="sd-summary-item">总用时 <strong>${formatDuration(summary.totalSeconds)}</strong></span>
      `;
    } else {
      pillEl.textContent = '—';
      summaryEl.textContent = '';
    }

    if (statsLoading && !turns.length) {
      emptyEl.textContent = '加载会话统计中…';
      emptyEl.hidden = false;
      tableEl.hidden = true;
      footCount.textContent = '—';
      return;
    }

    if (details?.error && !turns.length) {
      emptyEl.textContent = details.error;
      emptyEl.hidden = false;
      tableEl.hidden = true;
      footCount.textContent = '—';
      return;
    }

    if (!turns.length) {
      emptyEl.textContent = '当前会话暂无轮次统计数据';
      emptyEl.hidden = false;
      tableEl.hidden = true;
      footCount.textContent = '0 轮 · 0 步';
      return;
    }

    emptyEl.hidden = true;
    tableEl.hidden = false;
    tbody.textContent = '';
    if (tfoot) tfoot.textContent = '';

    const expandableTurns = turns.filter(t => Array.isArray(t.steps) && t.steps.length > 0);
    const allExpanded = expandableTurns.length > 0 && expandableTurns.every(t => expandedTurns.has(t.index));
    toggleAllBtn.textContent = allExpanded ? '折叠全部' : '展开全部';
    const totalStepCount = summary?.steps ?? turns.reduce((a, t) => a + (t.stepCount || 0), 0);
    footCount.textContent = `${turns.length} 轮 · ${totalStepCount} 步`;

    const tight = !isStatsExpanded;
    const visibleColSpan = tight ? 6 : 10;
    const orderedTurns = statsOrderDesc ? [...turns].reverse() : turns;
    const latestTurnIndex = turns[turns.length - 1]?.index ?? null;
    let latestTurnRowEl = null;

    const mkNum = (textVal, extraClass = '', title = '') => {
      const td = document.createElement('td');
      td.className = `num ${extraClass}`.trim();
      td.textContent = textVal;
      if (title) td.title = title;
      return td;
    };

    for (const turn of orderedTurns) {
      const hasSteps = Array.isArray(turn.steps) && turn.steps.length > 0;
      const isExp = hasSteps && expandedTurns.has(turn.index);
      const phases = Array.isArray(turn.phases) ? turn.phases : [];
      const tags = Array.isArray(turn.tags) ? turn.tags : [];
      const touchedFiles = Array.isArray(turn.touchedFiles) ? turn.touchedFiles : [];

      const tr = document.createElement('tr');
      tr.className = 'turn-row' + (isExp ? ' is-expanded' : '');
      const toolsSummary = Array.isArray(turn.toolCounts) && turn.toolCounts.length
        ? ` | 工具: ${turn.toolCounts.map(t => `${t.name}×${t.count}`).join(', ')}`
        : '';
      tr.title = `${turn.trigger || `第 ${turn.index} 轮`}${toolsSummary} | 首 token: ${formatDuration(turn.ttftSeconds)} | 模型用时: ${formatDuration(turn.modelSeconds)}`;
      if (turn.index === latestTurnIndex) latestTurnRowEl = tr;

      // Col 1: Turn / Step
      const tdTurn = document.createElement('td');
      const turnCell = document.createElement('div');
      turnCell.className = 'turn-cell';
      const chev = document.createElement('span');
      chev.className = 'turn-chevron';
      chev.innerHTML = hasSteps ? '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4 2.5 8 6l-4 3.5"/></svg>' : '';
      const labelWrap = document.createElement('span');
      const lbl = document.createElement('span');
      lbl.className = 'turn-label';
      lbl.textContent = `第 ${turn.index} 轮`;
      const timeInline = document.createElement('span');
      timeInline.className = 'turn-time turn-time-inline';
      const shortStamp = formatStampShort(turn.startedAt, false);
      timeInline.textContent = shortStamp ? ` · ${shortStamp}` : '';
      const timeSub = document.createElement('span');
      timeSub.className = 'turn-sub';
      const tagHint = tags.length ? ` · ${tags[0].label}` : '';
      timeSub.textContent = `${turn.stepCount || 0} 步${turn.startedAt ? ` · ${formatTimeOnly(turn.startedAt)}` : ''}${tagHint}`;
      labelWrap.append(lbl, timeInline, timeSub);
      turnCell.append(chev, labelWrap);
      tdTurn.appendChild(turnCell);

      // Col 2 (wide): Trigger
      const tdTrig = document.createElement('td');
      tdTrig.className = 'col-wide';
      const trigDiv = document.createElement('div');
      trigDiv.className = 'cell-truncate';
      trigDiv.textContent = turn.trigger || '—';
      trigDiv.title = turn.trigger || '';
      tdTrig.appendChild(trigDiv);

      // Col 3 (wide): Phase Storyline (or direct Q&A preview)
      const tdContent = document.createElement('td');
      tdContent.className = 'col-wide content-cell';
      const isSimpleReply = phases.length === 1 && phases[0].kind === 'reply';
      if (phases.length && !isSimpleReply) {
        const story = document.createElement('div');
        story.className = 'phase-story';
        const shownPhases = phases.slice(0, 5);
        shownPhases.forEach((ph, idx) => {
          if (idx > 0) {
            const arr = document.createElement('span');
            arr.className = 'phase-arrow';
            arr.textContent = '→';
            story.appendChild(arr);
          }
          const chip = document.createElement('span');
          chip.className = 'phase-chip';
          chip.setAttribute('data-phase', ph.kind);
          const dot = document.createElement('i');
          const txt = document.createElement('span');
          txt.textContent = ph.count > 1 ? `${ph.label}×${ph.count}` : ph.label;
          chip.append(dot, txt);
          story.appendChild(chip);
        });
        if (phases.length > 5) {
          const more = document.createElement('span');
          more.className = 'phase-more';
          more.textContent = `+${phases.length - 5}`;
          story.appendChild(more);
        }
        tdContent.appendChild(story);
      } else {
        const respDiv = document.createElement('div');
        respDiv.className = 'cell-truncate';
        respDiv.textContent = turn.responsePreview ? `回答 · ${turn.responsePreview}` : '—';
        respDiv.title = turn.responsePreview || '';
        tdContent.appendChild(respDiv);
      }

      tr.append(
        tdTurn,
        tdTrig,
        tdContent,
        mkNum(compact(turn.contextTokens)),
        mkNum(compact(turn.outputTokens)),
        mkNum(formatHitPct(turn.cacheHitRate, tight ? 1 : 2)),
        mkNum(formatDuration(turn.ttftSeconds), 'col-wide'),
        mkNum(formatDuration(turn.modelSeconds), 'col-wide'),
        mkNum(formatTps(turn.tps, tight)),
        mkNum(formatDuration(turn.totalSeconds, tight))
      );

      if (hasSteps) {
        tr.addEventListener('click', () => {
          if (expandedTurns.has(turn.index)) expandedTurns.delete(turn.index);
          else expandedTurns.add(turn.index);
          renderStatsDrawer({ forceRender: true });
        });
      }
      tbody.appendChild(tr);

      if (isExp) {
        const mode = touchedFiles.length ? (turnViewMode.get(turn.index) || 'timeline') : 'timeline';

        // Turn sub-bar: Timeline | Touched Files switcher + pattern tags
        if (touchedFiles.length > 0 || tags.length > 0) {
          const subTr = document.createElement('tr');
          subTr.className = 'turn-subbar-row';
          const subTd = document.createElement('td');
          subTd.colSpan = visibleColSpan;
          const bar = document.createElement('div');
          bar.className = 'turn-subbar';

          const tabs = document.createElement('div');
          tabs.className = 'view-tabs';
          const mkTab = (tabMode, text) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'view-tab' + (mode === tabMode ? ' active' : '');
            b.textContent = text;
            b.addEventListener('click', e => {
              e.stopPropagation();
              turnViewMode.set(turn.index, tabMode);
              renderStatsDrawer({ forceRender: true });
            });
            return b;
          };
          tabs.appendChild(mkTab('timeline', `时间线 (${turn.steps.length})`));
          if (touchedFiles.length > 0) {
            tabs.appendChild(mkTab('files', `涉及文件 (${touchedFiles.length})`));
          }
          bar.appendChild(tabs);

          if (tags.length > 0) {
            const tagWrap = document.createElement('div');
            tagWrap.className = 'turn-tags';
            for (const tg of tags) {
              const el = document.createElement('span');
              el.className = 'turn-tag';
              el.setAttribute('data-kind', tg.kind);
              el.textContent = tg.label;
              tagWrap.appendChild(el);
            }
            bar.appendChild(tagWrap);
          }

          subTd.appendChild(bar);
          subTr.appendChild(subTd);
          tbody.appendChild(subTr);
        }

        if (mode === 'files') {
          const fTr = document.createElement('tr');
          fTr.className = 'files-panel-row';
          const fTd = document.createElement('td');
          fTd.colSpan = visibleColSpan;
          const list = document.createElement('div');
          list.className = 'files-list';
          for (const f of touchedFiles) {
            const item = document.createElement('div');
            item.className = 'file-item';
            item.title = f.path;
            const info = document.createElement('div');
            info.className = 'file-info';
            const nameEl = document.createElement('span');
            nameEl.className = 'file-name';
            nameEl.textContent = f.name;
            const pathEl = document.createElement('span');
            pathEl.className = 'file-path';
            pathEl.textContent = f.path !== f.name ? f.path : '';
            info.append(nameEl, pathEl);

            const badges = document.createElement('div');
            badges.className = 'file-badges';
            if (f.writes > 0) {
              const b = document.createElement('span');
              b.className = 'file-badge';
              b.setAttribute('data-op', 'write');
              b.textContent = f.writes > 1 ? `写 ×${f.writes}` : '新建/写';
              badges.appendChild(b);
            }
            if (f.edits > 0) {
              const b = document.createElement('span');
              b.className = 'file-badge';
              b.setAttribute('data-op', 'edit');
              b.textContent = `改 ×${f.edits}`;
              badges.appendChild(b);
            }
            if (f.reads > 0) {
              const b = document.createElement('span');
              b.className = 'file-badge';
              b.setAttribute('data-op', 'read');
              b.textContent = `读 ×${f.reads}`;
              badges.appendChild(b);
            }
            item.append(info, badges);
            list.appendChild(item);
          }
          fTd.appendChild(list);
          fTr.appendChild(fTd);
          tbody.appendChild(fTr);
        } else {
          for (const step of turn.steps) {
            const stepKey = `${turn.index}:${step.index}`;
            const isStepOpen = expandedSteps.has(stepKey);
            const sr = document.createElement('tr');
            sr.className = 'step-row' + (isStepOpen ? ' is-step-open' : '');
            const stepTitle = step.actionTitle || step.actionLabel || '';
            sr.title = `${stepTitle} | 点击展开步骤详情`;

            const tdStep = document.createElement('td');
            const stepCell = document.createElement('div');
            stepCell.className = 'step-cell';
            const pDot = document.createElement('i');
            pDot.className = 'step-phase-dot';
            pDot.setAttribute('data-phase', step.phase || 'exec');
            pDot.title = step.phaseLabel || '';
            const sLbl = document.createElement('span');
            sLbl.textContent = `第 ${step.index} 步`;
            stepCell.append(pDot, sLbl);
            if (step.cacheMiss) {
              const miss = document.createElement('span');
              miss.className = 'step-miss';
              miss.textContent = tight ? '未命中' : '缓存未命中';
              stepCell.appendChild(miss);
            } else if (step.tools?.length) {
              const nTag = document.createElement('span');
              nTag.className = 'step-narrow-tag';
              nTag.textContent = step.tools[0];
              nTag.title = stepTitle;
              stepCell.appendChild(nTag);
            }
            tdStep.appendChild(stepCell);

            const tdSTrig = document.createElement('td');
            tdSTrig.className = 'col-wide';
            tdSTrig.style.color = 'var(--hmp-muted)';
            tdSTrig.textContent = formatStampShort(step.startedAt, true) || '—';

            const tdSContent = document.createElement('td');
            tdSContent.className = 'col-wide content-cell';
            const actTag = document.createElement('span');
            actTag.className = 'step-action-tag';
            actTag.setAttribute('data-tone', step.tools?.length ? toolBadgeTone(step.tools[0]) : 'neutral');
            actTag.textContent = step.actionLabel || '—';
            actTag.title = stepTitle;
            tdSContent.appendChild(actTag);

            // Context cell with inline +ΔK delta badge
            const tdCtx = document.createElement('td');
            tdCtx.className = 'num';
            const ctxWrap = document.createElement('span');
            ctxWrap.textContent = compact(step.contextTokens);
            tdCtx.appendChild(ctxWrap);
            const deltaText = formatSignedDelta(step.contextDelta);
            if (deltaText) {
              const dEl = document.createElement('span');
              dEl.className = 'ctx-delta' + (step.contextSpike ? ' spike' : '');
              dEl.textContent = deltaText;
              dEl.title = `相对上一步上下文变化 ${deltaText}`;
              tdCtx.appendChild(dEl);
            }

            const tpsCell = step.tpsUnreliable
              ? mkNum('—', 'tps-unreliable', '短工具调用窗口，速度样本不稳定，已从均值排除')
              : mkNum(formatTps(step.tps, tight));

            const tdTotal = document.createElement('td');
            tdTotal.className = 'num';
            if (step.isSlowest) {
              const slowEl = document.createElement('span');
              slowEl.className = 'slow-badge';
              slowEl.textContent = '慢';
              slowEl.title = '本轮最慢步骤';
              tdTotal.appendChild(slowEl);
            }
            tdTotal.appendChild(document.createTextNode(formatDuration(step.totalSeconds, tight)));

            sr.append(
              tdStep,
              tdSTrig,
              tdSContent,
              tdCtx,
              mkNum(compact(step.outputTokens)),
              mkNum(formatHitPct(step.cacheHitRate, tight ? 1 : 2)),
              mkNum(formatDuration(step.ttftSeconds), 'col-wide'),
              mkNum(formatDuration(step.modelSeconds), 'col-wide'),
              tpsCell,
              tdTotal
            );

            sr.addEventListener('click', e => {
              e.stopPropagation();
              if (expandedSteps.has(stepKey)) expandedSteps.delete(stepKey);
              else expandedSteps.add(stepKey);
              renderStatsDrawer({ forceRender: true });
            });
            tbody.appendChild(sr);

            // Inline Step Micro-Inspector row
            if (isStepOpen) {
              const dTr = document.createElement('tr');
              dTr.className = 'step-detail-row';
              const dTd = document.createElement('td');
              dTd.colSpan = visibleColSpan;
              const box = document.createElement('div');
              box.className = 'step-detail-box';

              const metaRow = document.createElement('div');
              metaRow.className = 'step-detail-meta';
              const metaParts = [
                step.phaseLabel ? `阶段: ${step.phaseLabel}` : '',
                step.model ? `模型: ${step.model}` : '',
                step.startedAt ? formatStampShort(step.startedAt, true) : '',
              ].filter(Boolean);
              metaRow.textContent = metaParts.join(' · ');
              box.appendChild(metaRow);

              const items = Array.isArray(step.detailItems) ? step.detailItems : [];
              if (items.length) {
                const list = document.createElement('div');
                list.className = 'step-detail-items';
                for (const it of items) {
                  const row = document.createElement('div');
                  row.className = 'step-detail-item';
                  const tag = document.createElement('span');
                  tag.className = 'tool-pill';
                  tag.setAttribute('data-tone', toolBadgeTone(it.tool));
                  const dot = document.createElement('i');
                  const nm = document.createElement('span');
                  nm.textContent = it.tool;
                  tag.append(dot, nm);
                  row.appendChild(tag);
                  if (it.intent) {
                    const intentEl = document.createElement('span');
                    intentEl.className = 'step-detail-intent';
                    intentEl.textContent = it.intent;
                    row.appendChild(intentEl);
                  }
                  if (it.target && it.target !== it.intent) {
                    const tgtEl = document.createElement('code');
                    tgtEl.className = 'step-detail-code';
                    tgtEl.textContent = it.target;
                    row.appendChild(tgtEl);
                  }
                  list.appendChild(row);
                }
                box.appendChild(list);
              } else if (step.responsePreview) {
                const resp = document.createElement('div');
                resp.className = 'step-detail-resp';
                resp.textContent = step.responsePreview;
                box.appendChild(resp);
              }

              const metricsRow = document.createElement('div');
              metricsRow.className = 'step-detail-metrics';
              metricsRow.innerHTML = [
                `<span>首 token <strong>${formatDuration(step.ttftSeconds)}</strong></span>`,
                `<span>流式生成 <strong>${formatDuration(step.streamingSeconds)}</strong></span>`,
                `<span>模型总计 <strong>${formatDuration(step.modelSeconds)}</strong></span>`,
                `<span>总用时 <strong>${formatDuration(step.totalSeconds)}</strong></span>`,
                deltaText ? `<span>上下文变化 <strong>${deltaText}</strong></span>` : '',
              ].filter(Boolean).join('');
              box.appendChild(metricsRow);

              dTd.appendChild(box);
              dTr.appendChild(dTd);
              tbody.appendChild(dTr);
            }
          }
        }
      }
    }

    // Sticky totals row in tfoot
    if (tfoot && summary) {
      const totalOutput = summary.outputTokens ?? turns.reduce((acc, t) => acc + (t.outputTokens ?? 0), 0);
      const totalTtft = summary.totalTtftSeconds ?? (turns.some(t => t.ttftSeconds !== null)
        ? turns.reduce((acc, t) => acc + (t.ttftSeconds ?? 0), 0)
        : null);
      const totalModel = summary.modelSeconds ?? (turns.some(t => t.modelSeconds !== null)
        ? turns.reduce((acc, t) => acc + (t.modelSeconds ?? 0), 0)
        : null);
      const latestCtx = summary.latestContextTokens ?? [...turns].reverse().find(t => t.contextTokens !== null)?.contextTokens ?? null;

      const ftr = document.createElement('tr');
      ftr.className = 'totals-row';

      const tdLabel = document.createElement('td');
      tdLabel.textContent = '合计';

      const tdEmpty1 = document.createElement('td');
      tdEmpty1.className = 'col-wide';
      tdEmpty1.textContent = `${turns.length} 轮 · ${totalStepCount} 步`;

      const tdEmpty2 = document.createElement('td');
      tdEmpty2.className = 'col-wide';
      tdEmpty2.textContent = summary.totalTokens != null ? `总计 ${compact(summary.totalTokens)} tok` : '—';

      ftr.append(
        tdLabel,
        tdEmpty1,
        tdEmpty2,
        mkNum(compact(latestCtx), '', '最新上下文'),
        mkNum(compact(totalOutput)),
        mkNum(formatHitPct(summary.cacheHitRate, tight ? 1 : 2)),
        mkNum(formatDuration(totalTtft), 'col-wide'),
        mkNum(formatDuration(totalModel), 'col-wide'),
        mkNum(formatTps(summary.tps, tight)),
        mkNum(formatDuration(summary.totalSeconds, tight))
      );
      tfoot.appendChild(ftr);
    }

    if (justInitializedConv && !statsOrderDesc && latestTurnRowEl) {
      requestAnimationFrame(() => {
        try { latestTurnRowEl.scrollIntoView({ block: 'nearest' }); } catch {}
      });
    }
  }

  async function loadStatsDetails(entry, { force = false } = {}) {
    if (!entry) return;
    const convId = findConversationId(entry.trigger) || entry.convId;
    statsConvId = convId;
    if (!convId) {
      statsDetails = { conversationId: null, summary: null, turns: [], error: '当前会话尚无统计数据' };
      statsFetchedSummaryFp = '';
      renderStatsDrawer({ forceRender: true });
      return;
    }
    if (statsLoading) return;
    statsLoading = true;
    statsLastFetch = Date.now();
    const refreshBtn = $ctx('hmp-sd-refresh');
    if (refreshBtn) refreshBtn.setAttribute('aria-busy', 'true');
    if (!statsDetails || statsDetails.conversationId !== convId) {
      renderStatsDrawer({ forceRender: true });
    }
    try {
      const res = await callSidecar('details', { conversationId: convId, force });
      if (!isStatsDrawerOpen || statsConvId !== convId) return;
      if (res && !res.transient) {
        statsDetails = res;
        statsFetchedSummaryFp = summaryFingerprint(res.summary || entry.data?.summary);
      }
      renderStatsDrawer();
    } finally {
      statsLoading = false;
      if (refreshBtn) refreshBtn.setAttribute('aria-busy', 'false');
    }
  }

  function openStatsDrawer(entry) {
    if (!entry) return;
    hidePanel();
    hideCtxCard();
    const prevEntry = activeStatsEntry;
    activeStatsEntry = entry;
    if (prevEntry && prevEntry !== entry) {
      prevEntry.statsBtn?.classList.remove('active');
    }
    entry.statsBtn?.classList.add('active');
    ensureMounted();
    statsDrawer.classList.add('open');
    isStatsDrawerOpen = true;
    resetStatsViewState();
    const nextConv = findConversationId(entry.trigger) || entry.convId;
    if (nextConv !== statsConvId) {
      statsDetails = null;
      statsFetchedSummaryFp = '';
    }
    isTitleSettingsOpen = false;
    applyTitleSettingsView();
    renderStatsDrawer({ forceRender: true });
    void loadStatsDetails(entry, { force: false });
  }

  function closeStatsDrawer() {
    isStatsDrawerOpen = false;
    isTitleSettingsOpen = false;
    resetStatsViewState();
    statsDrawer.classList.remove('open');
    if (activeStatsEntry) {
      activeStatsEntry.statsBtn?.classList.remove('active');
      activeStatsEntry = null;
    }
  }

  function toggleStatsDrawer(entry) {
    if (isStatsDrawerOpen && activeStatsEntry === entry) {
      closeStatsDrawer();
    } else {
      openStatsDrawer(entry);
    }
  }

  $ctx('hmp-sd-close').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    closeStatsDrawer();
  });

  $ctx('hmp-sd-expand').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    isStatsExpanded = !isStatsExpanded;
    lsSet(LS_EXPANDED_KEY, isStatsExpanded ? '1' : '0');
    renderStatsDrawer({ forceRender: true });
  });

  $ctx('hmp-sd-sort').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    statsOrderDesc = !statsOrderDesc;
    lsSet(LS_ORDER_KEY, statsOrderDesc ? 'desc' : 'asc');
    renderStatsDrawer({ forceRender: true });
  });

  let isSummaryPopoverOpen = false;
  let activeSummaryEntry = null;
  let summaryEpoch = 0;

  function formatSummaryMeta(record) {
    if (!record) return '暂无已保存总结';
    const parts = [];
    if (record.model) parts.push(record.model);
    if (Number.isInteger(record.stepCount) && record.stepCount > 0) parts.push(`${record.stepCount} 步`);
    if (Number.isFinite(record.generatedAt) && record.generatedAt > 0) {
      const d = new Date(record.generatedAt);
      const pad = n => String(n).padStart(2, '0');
      parts.push(`${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`);
    }
    if (record.truncated) parts.push('已裁剪超长上下文');
    return parts.join(' · ') || '已保存';
  }

  function setSummaryPopoverStatus(msg, kind = '') {
    const el = $ctx('hmp-sum-pop-status');
    if (!el) return;
    el.textContent = msg || '';
    el.className = kind ? `sum-status ${kind}` : 'sum-status';
  }

  function setSummarySettingsStatus(msg, kind = '') {
    const el = $ctx('hmp-sum-set-status');
    if (!el) return;
    el.textContent = msg || '';
    el.className = kind ? `sd-set-status ${kind}` : 'sd-set-status';
  }

  function renderSummaryViews(record, convId = null) {
    const meta = formatSummaryMeta(record);
    const text = record?.summary || '';
    const hasSummary = Boolean(text.trim());
    const actionLabel = hasSummary ? '重新生成' : '生成';
    if (!convId || !activeSummaryEntry || activeSummaryEntry.convId === convId) {
      const popMeta = $ctx('hmp-sum-pop-meta');
      const popText = $ctx('hmp-sum-pop-text');
      const popRegen = $ctx('hmp-sum-pop-regen');
      if (popMeta) popMeta.textContent = meta;
      if (popText) popText.value = text;
      if (popRegen) popRegen.textContent = actionLabel;
    }
    const setMeta = $ctx('hmp-sum-set-meta');
    const setText = $ctx('hmp-sum-set-text');
    const setRegen = $ctx('hmp-sum-set-regen');
    if (setMeta) setMeta.textContent = meta;
    if (setText) setText.value = text;
    if (setRegen) setRegen.textContent = actionLabel;
  }

  async function copyTextWithFeedback(text, btn, idleLabel = '复制') {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch {}
      ta.remove();
    }
    if (btn) {
      btn.textContent = '已复制';
      setTimeout(() => {
        if (btn.isConnected) btn.textContent = idleLabel;
      }, 1500);
    }
  }

  function positionSummaryPopover(anchor) {
    if (!anchor || !anchor.isConnected) return;
    const rect = anchor.getBoundingClientRect();
    const margin = 12;
    const gap = 8;

    summaryPopover.style.left = '0px';
    summaryPopover.style.top = '0px';
    const pRect = summaryPopover.getBoundingClientRect();

    let left = rect.left + rect.width / 2 - pRect.width / 2;
    if (left + pRect.width > window.innerWidth - margin) {
      left = window.innerWidth - pRect.width - margin;
    }
    if (left < margin) left = margin;

    let top = rect.top - pRect.height - gap;
    if (top < margin) {
      top = Math.min(window.innerHeight - pRect.height - margin, rect.bottom + gap);
    }
    if (top < margin) top = margin;

    summaryPopover.style.left = `${Math.round(left)}px`;
    summaryPopover.style.top = `${Math.round(top)}px`;
  }

  function closeSummaryPopover() {
    isSummaryPopoverOpen = false;
    summaryPopover.classList.remove('open');
    if (activeSummaryEntry?.summaryBtn) {
      activeSummaryEntry.summaryBtn.classList.remove('active');
    }
    activeSummaryEntry = null;
  }

  async function runGenerateSummary(convId, { target = 'popover' } = {}) {
    if (!convId) {
      if (target === 'popover') setSummaryPopoverStatus('未识别到当前会话 ID', 'err');
      else setSummarySettingsStatus('未识别到当前会话 ID', 'err');
      return;
    }
    const popRegen = $ctx('hmp-sum-pop-regen');
    const setRegen = $ctx('hmp-sum-set-regen');
    if (popRegen) popRegen.disabled = true;
    if (setRegen) setRegen.disabled = true;
    if (target === 'popover') setSummaryPopoverStatus('正在读取完整轨迹并生成总结…');
    else setSummarySettingsStatus('正在读取完整轨迹并生成总结…');

    const epoch = ++summaryEpoch;
    try {
      const res = await callSidecar('generate_session_summary', { conversationId: convId }, 185000);
      if (epoch !== summaryEpoch) return;
      if (!res?.ok || !res.record) {
        const msg = res?.error || '生成总结失败';
        if (target === 'popover') setSummaryPopoverStatus(msg, 'err');
        else setSummarySettingsStatus(msg, 'err');
        return;
      }
      renderSummaryViews(res.record, convId);
      setSummaryPopoverStatus('已生成并持久化保存，可直接复制', 'ok');
      setSummarySettingsStatus('已覆盖更新当前会话总结', 'ok');
    } catch (err) {
      if (epoch !== summaryEpoch) return;
      const msg = err?.message || '生成总结异常';
      if (target === 'popover') setSummaryPopoverStatus(msg, 'err');
      else setSummarySettingsStatus(msg, 'err');
    } finally {
      if (popRegen) popRegen.disabled = false;
      if (setRegen) setRegen.disabled = false;
    }
  }

  async function openSummaryPopover(entry) {
    ensureMounted();
    applyTheme();
    if (activeSummaryEntry && activeSummaryEntry !== entry) {
      activeSummaryEntry.summaryBtn?.classList.remove('active');
    }
    activeSummaryEntry = entry;
    isSummaryPopoverOpen = true;
    entry.summaryBtn?.classList.add('active');
    summaryPopover.classList.add('open');
    positionSummaryPopover(entry.summaryBtn);

    const convId = findConversationId(entry.trigger) || entry.convId;
    if (convId) entry.convId = convId;
    if (!convId) {
      renderSummaryViews(null, null);
      setSummaryPopoverStatus('未识别到当前会话 ID', 'err');
      return;
    }

    const epoch = ++summaryEpoch;
    setSummaryPopoverStatus('正在读取已保存的总结…');
    const popText = $ctx('hmp-sum-pop-text');
    if (popText) popText.value = '';
    try {
      const res = await callSidecar('get_session_summary', { conversationId: convId }, 5000);
      if (epoch !== summaryEpoch || !isSummaryPopoverOpen) return;
      renderSummaryViews(res?.record || null, convId);
      if (res?.record) {
        setSummaryPopoverStatus('已加载上次总结（可复制或点击重新生成覆盖）');
      } else {
        setSummaryPopoverStatus('暂无总结，点击“生成”开始总结当前完整会话');
      }
      positionSummaryPopover(entry.summaryBtn);
    } catch (err) {
      if (epoch !== summaryEpoch) return;
      setSummaryPopoverStatus(err?.message || '读取总结失败', 'err');
    }
  }

  function toggleSummaryPopover(entry) {
    if (isSummaryPopoverOpen && activeSummaryEntry === entry) {
      closeSummaryPopover();
    } else {
      void openSummaryPopover(entry);
    }
  }

  async function loadSettingsSummary(convId) {
    setSummarySettingsStatus('');
    if (!convId) {
      renderSummaryViews(null, null);
      setSummarySettingsStatus('未识别到当前会话 ID');
      return;
    }
    try {
      const res = await callSidecar('get_session_summary', { conversationId: convId }, 5000);
      renderSummaryViews(res?.record || null, convId);
    } catch (err) {
      setSummarySettingsStatus(err?.message || '读取总结失败', 'err');
    }
  }

  $ctx('hmp-sum-pop-close').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    closeSummaryPopover();
  });

  $ctx('hmp-sum-pop-copy').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    void copyTextWithFeedback($ctx('hmp-sum-pop-text')?.value || '', $ctx('hmp-sum-pop-copy'), '复制');
  });

  $ctx('hmp-sum-pop-regen').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    const convId = (activeSummaryEntry && (findConversationId(activeSummaryEntry.trigger) || activeSummaryEntry.convId)) || statsConvId;
    void runGenerateSummary(convId, { target: 'popover' });
  });

  $ctx('hmp-sum-set-copy').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    void copyTextWithFeedback($ctx('hmp-sum-set-text')?.value || '', $ctx('hmp-sum-set-copy'), '复制');
  });

  $ctx('hmp-sum-set-regen').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    const convId = (activeStatsEntry && findConversationId(activeStatsEntry.trigger)) || activeStatsEntry?.convId || statsConvId;
    void runGenerateSummary(convId, { target: 'settings' });
  });

  let isTitleSettingsOpen = false;
  let titleClearApiKey = false;

  function setTitleStatus(msg, kind = '') {
    const el = $ctx('hmp-st-status');
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'sd-set-status' + (kind ? ` ${kind}` : '');
  }

  function applyTitleSettingsView() {
    const settingsBtn = $ctx('hmp-sd-settings');
    const settingsPane = $ctx('hmp-sd-settings-pane');
    const summaryEl = $ctx('hmp-sd-summary');
    const emptyEl = $ctx('hmp-sd-empty');
    const tableEl = $ctx('hmp-sd-table');
    const footerEl = statsDrawer.querySelector('.sd-footer');
    const titleEl = statsDrawer.querySelector('.sd-title');
    if (settingsBtn) settingsBtn.classList.toggle('active', isTitleSettingsOpen);
    if (settingsPane) settingsPane.hidden = !isTitleSettingsOpen;
    if (titleEl) titleEl.textContent = isTitleSettingsOpen ? 'Provider 与会话工具' : '会话统计';
    if (isTitleSettingsOpen) {
      if (summaryEl) summaryEl.style.display = 'none';
      if (emptyEl) emptyEl.hidden = true;
      if (tableEl) tableEl.hidden = true;
      if (footerEl) footerEl.style.display = 'none';
    } else {
      if (summaryEl) summaryEl.style.display = '';
      if (footerEl) footerEl.style.display = '';
      renderStatsDrawer({ forceRender: true });
    }
  }

  async function loadTitleConfigForm() {
    setTitleStatus('正在读取配置…');
    titleClearApiKey = false;
    try {
      const res = await callSidecar('get_title_config', {}, 5000);
      if (!res?.ok || !res.sessionTitle) {
        setTitleStatus(res?.error || '读取配置失败', 'err');
        return;
      }
      const st = res.sessionTitle;
      $ctx('hmp-st-enabled').checked = st.enabled === true;
      $ctx('hmp-st-provider').value = st.provider === 'anthropic' ? 'anthropic' : 'openai';
      $ctx('hmp-st-baseurl').value = st.baseUrl || '';
      $ctx('hmp-st-model').value = st.model || '';
      $ctx('hmp-st-apikey').value = '';
      $ctx('hmp-st-apikey').placeholder = st.hasApiKey
        ? `已保存 (${st.apiKeyMasked})，留空保持不变`
        : 'sk-...';
      $ctx('hmp-st-key-hint').textContent = st.hasApiKey ? st.apiKeyMasked : '未设置';
      $ctx('hmp-st-debounce').value = String(st.debounceMs ?? 1200);
      $ctx('hmp-st-maxbytes').value = String(st.maxTitleBytes ?? 120);
      $ctx('hmp-st-sysprompt').value = st.systemPrompt || '';
      setTitleStatus(res.exists ? `配置文件: ${res.configPath}` : '尚未创建配置文件，保存后自动生成');
    } catch (err) {
      setTitleStatus(err?.message || '读取配置异常', 'err');
    }
  }

  $ctx('hmp-sd-settings').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    isTitleSettingsOpen = !isTitleSettingsOpen;
    applyTitleSettingsView();
    if (isTitleSettingsOpen) {
      void loadTitleConfigForm();
      const convId = (activeStatsEntry && findConversationId(activeStatsEntry.trigger)) || activeStatsEntry?.convId || statsConvId;
      void loadSettingsSummary(convId);
    }
  });

  $ctx('hmp-st-back').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    isTitleSettingsOpen = false;
    applyTitleSettingsView();
  });

  $ctx('hmp-st-clear-key').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    titleClearApiKey = true;
    $ctx('hmp-st-apikey').value = '';
    $ctx('hmp-st-apikey').placeholder = '已标记清空，保存后生效';
    $ctx('hmp-st-key-hint').textContent = '待清空';
  });

  $ctx('hmp-st-apikey').addEventListener('input', () => {
    if ($ctx('hmp-st-apikey').value.trim()) {
      titleClearApiKey = false;
    }
  });

  $ctx('hmp-st-save').addEventListener('click', async e => {
    e.preventDefault();
    e.stopPropagation();
    const saveBtn = $ctx('hmp-st-save');
    saveBtn.disabled = true;
    setTitleStatus('正在保存…');
    try {
      const debounceNum = Number($ctx('hmp-st-debounce').value);
      const maxBytesNum = Number($ctx('hmp-st-maxbytes').value);
      const payload = {
        enabled: $ctx('hmp-st-enabled').checked,
        provider: $ctx('hmp-st-provider').value,
        baseUrl: $ctx('hmp-st-baseurl').value.trim(),
        model: $ctx('hmp-st-model').value.trim(),
        debounceMs: Number.isInteger(debounceNum) && debounceNum >= 0 ? debounceNum : 1200,
        maxTitleBytes: Number.isInteger(maxBytesNum) && maxBytesNum >= 16 ? maxBytesNum : 120,
        systemPrompt: $ctx('hmp-st-sysprompt').value,
        ...(titleClearApiKey ? { clearApiKey: true } : {}),
        ...($ctx('hmp-st-apikey').value.trim() ? { apiKey: $ctx('hmp-st-apikey').value.trim() } : {}),
      };
      const res = await callSidecar('save_title_config', payload, 5000);
      if (!res?.ok) {
        setTitleStatus(res?.error || '保存失败', 'err');
        return;
      }
      titleClearApiKey = false;
      $ctx('hmp-st-apikey').value = '';
      const st = res.sessionTitle || {};
      $ctx('hmp-st-apikey').placeholder = st.hasApiKey
        ? `已保存 (${st.apiKeyMasked})，留空保持不变`
        : 'sk-...';
      $ctx('hmp-st-key-hint').textContent = st.hasApiKey ? st.apiKeyMasked : '未设置';
      setTitleStatus('已保存并生效', 'ok');
    } catch (err) {
      setTitleStatus(err?.message || '保存异常', 'err');
    } finally {
      saveBtn.disabled = false;
    }
  });

  $ctx('hmp-st-regen').addEventListener('click', async e => {
    e.preventDefault();
    e.stopPropagation();
    const regenBtn = $ctx('hmp-st-regen');
    const convId = (activeStatsEntry && findConversationId(activeStatsEntry.trigger)) || activeStatsEntry?.convId || statsConvId;
    if (!convId) {
      setTitleStatus('未识别到当前会话 ID', 'err');
      return;
    }
    regenBtn.disabled = true;
    setTitleStatus('正在生成标题…');
    try {
      const res = await callSidecar('regenerate_title', { conversationId: convId }, 20000);
      if (!res?.ok) {
        setTitleStatus(res?.error || '生成失败', 'err');
        return;
      }
      setTitleStatus(`已更新标题：${res.title}`, 'ok');
    } catch (err) {
      setTitleStatus(err?.message || '生成异常', 'err');
    } finally {
      regenBtn.disabled = false;
    }
  });

  $ctx('hmp-sd-refresh').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    if (isTitleSettingsOpen) {
      isTitleSettingsOpen = false;
      applyTitleSettingsView();
    }
    if (activeStatsEntry) {
      void loadStatsDetails(activeStatsEntry, { force: true });
    }
  });

  $ctx('hmp-sd-toggle-all').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    const turns = Array.isArray(statsDetails?.turns) ? statsDetails.turns : [];
    const expandable = turns.filter(t => Array.isArray(t.steps) && t.steps.length > 0);
    const allExp = expandable.length > 0 && expandable.every(t => expandedTurns.has(t.index));
    expandedTurns.clear();
    if (!allExp) {
      for (const t of expandable) expandedTurns.add(t.index);
    }
    renderStatsDrawer({ forceRender: true });
  });

  // Narrow sidebar left-edge resize handle
  let resizeStartX = 0;
  let resizeStartW = 0;
  let isResizingSidebar = false;

  function onSidebarResizeMove(e) {
    if (!isResizingSidebar) return;
    const dx = resizeStartX - e.clientX;
    statsSidebarWidth = clampSidebarWidth(resizeStartW + dx);
    statsDrawer.style.width = `${statsSidebarWidth}px`;
  }

  function onSidebarResizeEnd() {
    if (!isResizingSidebar) return;
    isResizingSidebar = false;
    statsDrawer.classList.remove('resizing');
    window.removeEventListener('pointermove', onSidebarResizeMove, true);
    window.removeEventListener('pointerup', onSidebarResizeEnd, true);
    window.removeEventListener('pointercancel', onSidebarResizeEnd, true);
    lsSet(LS_WIDTH_KEY, statsSidebarWidth);
  }

  $ctx('hmp-sd-resize').addEventListener('pointerdown', e => {
    if (isStatsExpanded || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    isResizingSidebar = true;
    resizeStartX = e.clientX;
    resizeStartW = statsDrawer.getBoundingClientRect().width || statsSidebarWidth;
    statsDrawer.classList.add('resizing');
    window.addEventListener('pointermove', onSidebarResizeMove, true);
    window.addEventListener('pointerup', onSidebarResizeEnd, true);
    window.addEventListener('pointercancel', onSidebarResizeEnd, true);
  });

  async function refreshCtxEntry(entry, { force = false, quotaRefresh = false } = {}) {
    if (!entry || !entry.host.isConnected) return;
    const convId = findConversationId(entry.trigger);
    if (convId !== entry.convId) {
      entry.convId = convId;
      entry.requestEpoch++;
      entry.pending = false;
      entry.lastFetch = 0;
      if (entry.data) {
        entry.data = { ...entry.data, context: null, summary: null };
      }
      updateChipVisual(entry);
    }
    if (entry.pending && entry.pendingEpoch === entry.requestEpoch && !force && !quotaRefresh) return;
    const epoch = entry.requestEpoch;
    entry.pending = true;
    entry.pendingEpoch = epoch;
    entry.lastFetch = Date.now();
    const refreshBtn = $ctx('hmp-refresh');
    if (force && isCtxCardOpen && activeCtxEntry === entry && refreshBtn) {
      refreshBtn.setAttribute('aria-busy', 'true');
    }
    try {
      const res = await callSidecar('metrics', { conversationId: convId, force, quotaRefresh });
      if (!entry.host.isConnected || entry.requestEpoch !== epoch) return;
      if (res && !res.transient) {
        entry.data = res;
      } else if (!entry.data && res) {
        entry.data = res;
      }
      updateChipVisual(entry);
      if (isCtxCardOpen && activeCtxEntry === entry) {
        renderCtxCard(entry);
        positionCtxCard(entry.btn);
      }
      if (isStatsDrawerOpen && activeStatsEntry === entry) {
        const nextFp = summaryFingerprint(entry.data?.summary);
        const isRunning = /RUNNING/i.test(String(entry.data?.summary?.status || ''));
        const needsDetails =
          convId !== statsConvId ||
          !statsDetails ||
          (nextFp && nextFp !== statsFetchedSummaryFp) ||
          (isRunning && Date.now() - statsLastFetch > 4000);
        if (needsDetails) {
          void loadStatsDetails(entry, { force: false });
        }
      }
    } finally {
      if (entry.pendingEpoch === epoch) {
        entry.pending = false;
      }
      if (refreshBtn) refreshBtn.setAttribute('aria-busy', 'false');
    }
  }

  function syncCtxChips() {
    const triggers = Array.from(document.querySelectorAll(TRIGGER_SELECTOR)).filter(visibleEl);
    const activeSet = new Set(triggers);

    for (const [trig, entry] of ctxChips.entries()) {
      if (!activeSet.has(trig) || !trig.isConnected) {
        if (activeCtxEntry === entry) hideCtxCard();
        if (activeStatsEntry === entry) closeStatsDrawer();
        if (activeSummaryEntry === entry) closeSummaryPopover();
        entry.host.remove();
        entry.statsHost?.remove();
        entry.summaryHost?.remove();
        ctxChips.delete(trig);
      }
    }

    for (const trig of triggers) {
      const slot = findComposerSlot(trig);
      if (!slot) continue;
      let entry = ctxChips.get(trig);
      if (!entry) {
        entry = createCtxChip(trig);
        ctxChips.set(trig, entry);
      }
      if (entry.host.parentElement !== slot.row || entry.host.previousElementSibling !== slot.branch) {
        slot.row.insertBefore(entry.host, slot.branch.nextSibling);
      }
      const taskWrap = slot.row.querySelector('.taskmd-cp-wrap');
      const summaryAnchor = taskWrap && taskWrap.parentElement === slot.row ? taskWrap : entry.host;
      if (entry.summaryHost.parentElement !== slot.row || entry.summaryHost.previousElementSibling !== summaryAnchor) {
        slot.row.insertBefore(entry.summaryHost, summaryAnchor.nextSibling);
      }
      const box = trig.closest('[data-testid="agent-input-box"]');
      if (box) {
        if (entry.statsHost.parentElement !== box || box.lastElementChild !== entry.statsHost) {
          box.appendChild(entry.statsHost);
        }
      } else if (entry.statsHost.parentElement !== slot.row) {
        slot.row.insertBefore(entry.statsHost, entry.host.nextSibling);
      }
      const nextConv = findConversationId(trig);
      const convChanged = nextConv !== entry.convId;
      if (convChanged) {
        entry.convId = nextConv;
        entry.requestEpoch++;
        entry.pending = false;
        entry.lastFetch = 0;
        if (entry.data) {
          entry.data = { ...entry.data, context: null, summary: null };
        }
        updateChipVisual(entry);
        if (isStatsDrawerOpen && activeStatsEntry === entry) {
          statsDetails = null;
          resetStatsViewState();
          void loadStatsDetails(entry, { force: false });
          if (isTitleSettingsOpen) {
            void loadSettingsSummary(nextConv);
          }
        }
      }
      const interval = document.hidden ? 60000 : isCtxCardOpen || isStatsDrawerOpen ? 10000 : 15000;
      if (convChanged || Date.now() - entry.lastFetch > interval) {
        void refreshCtxEntry(entry);
      }
    }

    if (isCtxCardOpen && activeCtxEntry) {
      renderCtxCard(activeCtxEntry);
      positionCtxCard(activeCtxEntry.btn);
    }
  }

  $ctx('hmp-refresh').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    if (activeCtxEntry) {
      void refreshCtxEntry(activeCtxEntry, { force: true, quotaRefresh: true });
    }
  });

  ctxCard.addEventListener('pointerenter', () => {
    isPointerOverCtxCard = true;
    clearTimeout(ctxCloseTimer);
  });

  ctxCard.addEventListener('pointerleave', () => {
    isPointerOverCtxCard = false;
    scheduleCtxCardClose();
  });

  // --- Global Event Listeners ----------------------------------------------
  function findTrigger(target) {
    if (!target || typeof target.closest !== 'function') return null;
    return target.closest(TRIGGER_SELECTOR);
  }

  function onPointerOver(e) {
    const trigger = findTrigger(e.target);
    if (!trigger) return;
    isPointerOverTrigger = true;
    clearTimeout(closeTimer);
    if (isOpen && activeTrigger === trigger) return;
    activeTrigger = trigger;
    clearTimeout(openTimer);
    openTimer = setTimeout(() => {
      if (isPointerOverTrigger && activeTrigger === trigger) {
        renderPanel();
      }
    }, 150);
  }

  function onPointerOut(e) {
    const trigger = findTrigger(e.target);
    if (!trigger) return;
    const next = e.relatedTarget;
    if (next && trigger.contains(next)) return;
    isPointerOverTrigger = false;
    clearTimeout(openTimer);
    scheduleClose();
  }

  function onDocumentPointerDown(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (isOpen && !path.includes(panel) && !path.includes(submenu)) {
      hidePanel();
    }
    if (isCtxCardOpen && !path.includes(ctxCard) && (!activeCtxEntry || !path.includes(activeCtxEntry.host))) {
      hideCtxCard();
    }
    if (isStatsDrawerOpen && !path.includes(statsDrawer) && (!activeStatsEntry || !path.includes(activeStatsEntry.statsHost))) {
      closeStatsDrawer();
    }
    if (isSummaryPopoverOpen && !path.includes(summaryPopover) && (!activeSummaryEntry || !path.includes(activeSummaryEntry.summaryHost))) {
      closeSummaryPopover();
    }
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      if (isOpen) hidePanel();
      if (isCtxCardOpen) hideCtxCard();
      if (isStatsDrawerOpen) closeStatsDrawer();
      if (isSummaryPopoverOpen) closeSummaryPopover();
    }
  }

  function onWindowResizeOrScroll() {
    if (isOpen && activeTrigger) {
      positionPanel(activeTrigger);
      if (isSubmenuOpen && activeSubmenuAnchor) {
        positionSubmenu(activeSubmenuAnchor);
      }
    }
    if (isCtxCardOpen && activeCtxEntry) {
      positionCtxCard(activeCtxEntry.btn);
    }
    if (isStatsDrawerOpen) {
      positionStatsDrawer();
    }
    if (isSummaryPopoverOpen && activeSummaryEntry) {
      positionSummaryPopover(activeSummaryEntry.summaryBtn);
    }
  }

  panel.addEventListener('pointerenter', () => {
    isPointerOverPanel = true;
    clearTimeout(closeTimer);
  });

  panel.addEventListener('pointerleave', () => {
    isPointerOverPanel = false;
    scheduleClose();
  });

  submenu.addEventListener('pointerenter', () => {
    isPointerOverSubmenu = true;
    clearTimeout(closeTimer);
    clearTimeout(submenuCloseTimer);
  });

  submenu.addEventListener('pointerleave', () => {
    isPointerOverSubmenu = false;
    scheduleSubmenuClose();
    scheduleClose();
  });

  document.addEventListener('pointerover', onPointerOver, true);
  document.addEventListener('pointerout', onPointerOut, true);
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('resize', onWindowResizeOrScroll, true);

  // --- Sidebar [repo] Badge Renderer ---------------------------------------
  const REPO_TITLE_RE = /^\[([A-Za-z0-9][A-Za-z0-9._/-]{0,48})\]\s+(.+)$/;
  const REPO_GENERIC_SUFFIXES = new Set([
    'cli', 'app', 'ui', 'web', 'api', 'sdk', 'lib', 'pkg', 'service', 'svc',
    'server', 'client', 'bot', 'plugin', 'ext', 'v1', 'v2', 'v3', 'go', 'py', 'rs', 'js', 'ts',
  ]);
  const REPO_HUES = [208, 158, 268, 32, 338, 186, 98, 292, 14, 228];

  function parseRepoTitle(rawText) {
    const raw = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (!raw || raw.charCodeAt(0) !== 91) return null;
    const m = REPO_TITLE_RE.exec(raw);
    if (!m) return null;
    const repo = m[1].trim();
    const cleanTitle = m[2].trim();
    if (!repo || !cleanTitle) return null;
    return { repo, cleanTitle, raw };
  }

  function abbreviateRepoName(repo) {
    const clean = String(repo || '').trim().split('/').filter(Boolean).pop() || '';
    if (!clean) return '';
    const parts = clean.split(/[-_]+/).filter(Boolean);
    let label = clean;
    if (parts.length >= 2) {
      const last = parts[parts.length - 1];
      label = REPO_GENERIC_SUFFIXES.has(last.toLowerCase()) ? parts[parts.length - 2] : last;
    }
    return label.length > 10 ? label.slice(0, 10) : label;
  }

  function repoBadgeColors(repo, dark) {
    const key = String(repo || '').toLowerCase();
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const hue = REPO_HUES[(hash >>> 0) % REPO_HUES.length];
    return dark
      ? {
          fg: `hsl(${hue}, 82%, 78%)`,
          bg: `hsla(${hue}, 72%, 55%, 0.16)`,
          border: `hsla(${hue}, 72%, 62%, 0.40)`,
        }
      : {
          fg: `hsl(${hue}, 74%, 30%)`,
          bg: `hsla(${hue}, 72%, 48%, 0.11)`,
          border: `hsla(${hue}, 72%, 44%, 0.36)`,
        };
  }

  function ensureRepoBadgeStyles() {
    if (!document.head || document.getElementById(REPO_STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = REPO_STYLE_ID;
    st.textContent = [
      `[${REPO_SRC_ATTR}="1"]{display:none !important}`,
      '.ag-hmp-repo-wrap{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%;flex:1 1 auto;overflow:hidden;vertical-align:middle}',
      '.ag-hmp-repo-badge{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;box-sizing:border-box;height:18px;padding:0 5px;border:1px solid var(--ag-repo-border);border-radius:4px;background:var(--ag-repo-bg);color:var(--ag-repo-fg);font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:10.5px;font-weight:600;line-height:1;letter-spacing:.01em;white-space:nowrap;pointer-events:none;user-select:none}',
      '.ag-hmp-repo-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    ].join('');
    document.head.appendChild(st);
  }

  function safeRect(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    try {
      return el.getBoundingClientRect();
    } catch {
      return null;
    }
  }

  function isIgnoredSidebarNode(el) {
    if (!el || typeof el.closest !== 'function') return true;
    return Boolean(
      el.closest(
        `[${REPO_WRAP_ATTR}="1"], [data-taskmd-sidebar-badge="1"], [data-taskmd-composer-mount="1"], .taskmd-cp-menu, [data-testid="agent-input-box"], .surface-composer-card, input, textarea, select, [contenteditable="true"], [contenteditable=""]`
      )
    );
  }

  function isSidebarGeometry(el, inExplicitSidebar) {
    const rect = safeRect(el);
    if (!rect) return true;
    if (rect.width === 0 && rect.height === 0) return false;
    if (rect.height < 12 || rect.height > 64) return false;
    if (inExplicitSidebar) return true;
    return rect.left >= -4 && rect.left < 460 && rect.right <= 560;
  }

  function findSidebarRoot() {
    const headings = document.querySelectorAll('h1, h2, h3, div, span, p, header');
    for (let i = 0; i < headings.length; i++) {
      const h = headings[i];
      if (!visibleEl(h) || isIgnoredSidebarNode(h)) continue;
      if (h.children && h.children.length > 0) continue;
      const txt = String(h.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt !== 'Conversations' && txt !== 'All Conversations') continue;
      const hRect = safeRect(h);
      if (hRect && (hRect.left > 420 || hRect.top > 300 || hRect.height > 48)) continue;
      let cur = h.parentElement;
      let best = cur;
      for (let hops = 0; cur && cur !== document.body && hops < 12; cur = cur.parentElement, hops++) {
        const tag = (cur.tagName || '').toUpperCase();
        const r = safeRect(cur);
        if (r && r.width > 560) break;
        if (tag === 'ASIDE' || tag === 'NAV' || cur.getAttribute?.('role') === 'navigation') {
          return cur;
        }
        if (!r || r.height >= 160) best = cur;
      }
      if (best) return best;
    }
    const landmarks = document.querySelectorAll('aside, nav, [role="navigation"]');
    for (let k = 0; k < landmarks.length; k++) {
      const lm = landmarks[k];
      if (!visibleEl(lm)) continue;
      const lmRect = safeRect(lm);
      if (!lmRect || (lmRect.left < 160 && lmRect.width >= 140 && lmRect.width <= 560 && lmRect.height >= 160)) {
        return lm;
      }
    }
    return document.body;
  }

  const repoBadgePairs = new Map(); // sourceEl -> { wrap, badge, text, raw, dark }

  function detachRepoBadge(src) {
    const pair = repoBadgePairs.get(src);
    if (pair) {
      pair.wrap.remove();
      repoBadgePairs.delete(src);
    }
    if (src && src.getAttribute?.(REPO_SRC_ATTR) === '1') {
      src.removeAttribute(REPO_SRC_ATTR);
    }
  }

  function applyRepoBadgeContent(pair, parsed, dark) {
    if (pair.raw === parsed.raw && pair.dark === dark) return;
    const label = abbreviateRepoName(parsed.repo);
    const colors = repoBadgeColors(label, dark);
    pair.badge.textContent = label;
    pair.badge.style.setProperty('--ag-repo-fg', colors.fg);
    pair.badge.style.setProperty('--ag-repo-bg', colors.bg);
    pair.badge.style.setProperty('--ag-repo-border', colors.border);
    pair.text.textContent = parsed.cleanTitle;
    pair.raw = parsed.raw;
    pair.dark = dark;
  }

  function syncSidebarRepoBadges() {
    ensureRepoBadgeStyles();
    const dark = detectDarkTheme();

    // 1. Reconcile existing mounted pairs (handles title updates, manual renames, unmounts).
    for (const [src, pair] of [...repoBadgePairs.entries()]) {
      if (!src.isConnected || !pair.wrap.isConnected || src.nextElementSibling !== pair.wrap) {
        detachRepoBadge(src);
        continue;
      }
      const parsed = parseRepoTitle(src.textContent);
      if (!parsed) {
        detachRepoBadge(src);
        continue;
      }
      applyRepoBadgeContent(pair, parsed, dark);
    }

    // Remove any orphaned wrap elements left behind if React replaced a row.
    for (const orphan of document.querySelectorAll(`[${REPO_WRAP_ATTR}="1"]`)) {
      const prev = orphan.previousElementSibling;
      if (!prev || !repoBadgePairs.has(prev)) {
        orphan.remove();
      }
    }

    // 2. Scan sidebar leaf text elements for [repo] titles.
    const root = findSidebarRoot();
    const inExplicitSidebar = root !== document.body;
    const candidates = root.querySelectorAll('span, div, p, a');
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (repoBadgePairs.has(el)) continue;
      if (el.children && el.children.length > 0) continue;
      if (!visibleEl(el) || isIgnoredSidebarNode(el) || !isSidebarGeometry(el, inExplicitSidebar)) continue;
      const parsed = parseRepoTitle(el.textContent);
      if (!parsed) continue;
      const parent = el.parentElement;
      if (!parent) continue;

      const wrap = document.createElement('span');
      wrap.setAttribute(REPO_WRAP_ATTR, '1');
      wrap.className = 'ag-hmp-repo-wrap';
      const badge = document.createElement('span');
      badge.className = 'ag-hmp-repo-badge';
      const text = document.createElement('span');
      text.className = 'ag-hmp-repo-text';
      wrap.appendChild(badge);
      wrap.appendChild(text);

      el.setAttribute(REPO_SRC_ATTR, '1');
      parent.insertBefore(wrap, el.nextSibling);

      const pair = { wrap, badge, text, raw: '', dark: null };
      applyRepoBadgeContent(pair, parsed, dark);
      repoBadgePairs.set(el, pair);
    }
  }

  function cleanupSidebarRepoBadges() {
    for (const src of [...repoBadgePairs.keys()]) {
      detachRepoBadge(src);
    }
    for (const el of document.querySelectorAll(`[${REPO_SRC_ATTR}="1"]`)) {
      el.removeAttribute(REPO_SRC_ATTR);
    }
    for (const wrap of document.querySelectorAll(`[${REPO_WRAP_ATTR}="1"]`)) {
      wrap.remove();
    }
    document.getElementById(REPO_STYLE_ID)?.remove();
  }

  // Remove any stale ctx chips / stats bars / summary buttons / repo badges from a previous version
  for (const old of document.querySelectorAll(`[${CTX_CHIP_ATTR}], [${STATS_BAR_ATTR}], [${SUMMARY_BTN_ATTR}], [${REPO_WRAP_ATTR}]`)) {
    old.remove();
  }
  for (const oldSrc of document.querySelectorAll(`[${REPO_SRC_ATTR}]`)) {
    oldSrc.removeAttribute(REPO_SRC_ATTR);
  }

  let syncTimer = null;
  const isOwnNode = node => {
    if (!(node instanceof Node)) return false;
    if (node === host || host.contains(node)) return true;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (el && (el.id === REPO_STYLE_ID || el.closest?.(`[${REPO_WRAP_ATTR}="1"]`))) return true;
    for (const entry of ctxChips.values()) {
      if (node === entry.host || entry.host.contains(node)) return true;
      if (entry.statsHost && (node === entry.statsHost || entry.statsHost.contains(node))) return true;
      if (entry.summaryHost && (node === entry.summaryHost || entry.summaryHost.contains(node))) return true;
    }
    return false;
  };
  function scheduleSyncCtxChips(delay = 250) {
    if (document.hidden) return;
    if (syncTimer !== null) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if (!document.hidden) {
        syncCtxChips();
        syncSidebarRepoBadges();
      }
    }, delay);
  }

  const domObserver = new MutationObserver(records => {
    if (document.hidden) return;
    if (records.some(r => !isOwnNode(r.target))) {
      scheduleSyncCtxChips(250);
    }
  });
  domObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-cascade-id', 'data-testid', 'hidden', 'inert'],
  });

  const onFocusIn = e => {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (!path.some(isOwnNode)) scheduleSyncCtxChips(100);
  };
  const onVisibilityChange = () => {
    if (!document.hidden) scheduleSyncCtxChips(50);
  };
  const onPopState = () => scheduleSyncCtxChips(50);
  window.addEventListener('popstate', onPopState);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('visibilitychange', onVisibilityChange);

  const pollTimer = setInterval(() => {
    if (!document.hidden) {
      syncCtxChips();
      syncSidebarRepoBadges();
    }
  }, 10000);
  syncCtxChips();
  syncSidebarRepoBadges();

  window[GLOBAL_KEY] = {
    version: VERSION,
    active: true,
    dispose() {
      hidePanel();
      hideCtxCard();
      closeSummaryPopover();
      onSidebarResizeEnd();
      closeStatsDrawer();
      clearInterval(pollTimer);
      if (syncTimer !== null) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
      domObserver.disconnect();
      cleanupSidebarRepoBadges();
      for (const entry of ctxChips.values()) {
        entry.host.remove();
        entry.statsHost?.remove();
        entry.summaryHost?.remove();
      }
      ctxChips.clear();
      document.removeEventListener('pointerover', onPointerOver, true);
      document.removeEventListener('pointerout', onPointerOut, true);
      document.removeEventListener('pointerdown', onDocumentPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('resize', onWindowResizeOrScroll, true);
      window.removeEventListener('popstate', onPopState);
      host.remove();
      try { window[BRIDGE_KEY]?.dispose?.(); } catch {}
      if (window[GLOBAL_KEY]) {
        window[GLOBAL_KEY].active = false;
        delete window[GLOBAL_KEY];
      }
    },
  };
})();
