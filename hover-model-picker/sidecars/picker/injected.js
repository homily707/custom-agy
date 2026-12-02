(() => {
  'use strict';

  const VERSION = '0.1.0';
  const GLOBAL_KEY = '__agHoverModelPicker';
  const HOST_ATTR = 'data-ag-hover-model-picker';

  if (window !== window.top) return;
  if (window[GLOBAL_KEY]?.version === VERSION && window[GLOBAL_KEY]?.active) return;
  try { window[GLOBAL_KEY]?.dispose?.(); } catch {}

  const TRIGGER_SELECTOR = '[data-testid="model-selector-trigger"], button[aria-label^="Select model"]';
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

  let activeTrigger = null;
  let openTimer = null;
  let closeTimer = null;
  let refreshTimer = null;
  let isOpen = false;
  let isPointerOverPanel = false;
  let isPointerOverTrigger = false;

  const host = document.createElement('div');
  host.setAttribute(HOST_ATTR, VERSION);
  host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483000;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    :host {
      all: initial;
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
      box-sizing: border-box;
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
  `;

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

  panel.append(modelsEl, effortSection);
  shadow.append(style, panel);

  function ensureMounted() {
    if (!host.isConnected && document.body) {
      document.body.appendChild(host);
    }
  }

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

  function applyTheme() {
    const dark = detectDarkTheme();
    const vars = dark
      ? {
          '--hmp-bg': '#1f2024',
          '--hmp-fg': '#eceef2',
          '--hmp-muted': '#9ca3af',
          '--hmp-border': 'rgba(255, 255, 255, 0.12)',
          '--hmp-hover': 'rgba(255, 255, 255, 0.08)',
          '--hmp-selected': 'rgba(255, 255, 255, 0.11)',
          '--hmp-track': 'rgba(255, 255, 255, 0.06)',
          '--hmp-pill-active': 'rgba(255, 255, 255, 0.18)',
          '--hmp-accent': '#8ab4f8',
          '--hmp-shadow-alpha': '0.42',
        }
      : {
          '--hmp-bg': '#ffffff',
          '--hmp-fg': '#1f2328',
          '--hmp-muted': '#656d76',
          '--hmp-border': 'rgba(31, 35, 40, 0.14)',
          '--hmp-hover': 'rgba(31, 35, 40, 0.06)',
          '--hmp-selected': 'rgba(31, 35, 40, 0.09)',
          '--hmp-track': 'rgba(31, 35, 40, 0.06)',
          '--hmp-pill-active': '#ffffff',
          '--hmp-accent': '#1a73e8',
          '--hmp-shadow-alpha': '0.16',
        };
    for (const [k, v] of Object.entries(vars)) {
      panel.style.setProperty(k, v);
    }
  }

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

    const groups = groupOptions(selector.modelOptions);
    if (!groups.length) {
      hidePanel();
      return false;
    }

    const currentParsed = parseOption(selector.selectedModel);
    const currentBase = currentParsed.baseName;
    const currentTier = currentParsed.tier;
    const currentGroup = groups.find(g => g.baseName === currentBase) || null;

    applyTheme();

    modelsEl.textContent = '';
    for (const group of groups) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = group.baseName === currentBase;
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
      btn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        const fresh = readSelector(activeTrigger);
        if (!fresh || fresh.locked) return;
        const freshGroups = groupOptions(fresh.modelOptions);
        const targetGroup = freshGroups.find(g => g.baseName === group.baseName);
        if (!targetGroup) return;
        const freshCurrent = parseOption(fresh.selectedModel);
        const option = pickVariantForModel(targetGroup, freshCurrent.tier);
        if (!option) return;
        try {
          fresh.setSelectedModel(option);
        } catch {}
        scheduleRefresh();
      });
      modelsEl.appendChild(btn);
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
          scheduleRefresh();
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
    return true;
  }

  function hidePanel() {
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
    clearTimeout(refreshTimer);
    openTimer = null;
    closeTimer = null;
    refreshTimer = null;
    panel.classList.remove('open');
    isOpen = false;
  }

  function scheduleClose() {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      if (!isPointerOverPanel && !isPointerOverTrigger) {
        hidePanel();
      }
    }, 220);
  }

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
    if (!isOpen) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (path.includes(panel)) return;
    hidePanel();
  }

  function onKeyDown(e) {
    if (e.key === 'Escape' && isOpen) {
      hidePanel();
    }
  }

  function onWindowResizeOrScroll() {
    if (isOpen && activeTrigger) {
      positionPanel(activeTrigger);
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

  document.addEventListener('pointerover', onPointerOver, true);
  document.addEventListener('pointerout', onPointerOut, true);
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('resize', onWindowResizeOrScroll, true);

  window[GLOBAL_KEY] = {
    version: VERSION,
    active: true,
    dispose() {
      hidePanel();
      document.removeEventListener('pointerover', onPointerOver, true);
      document.removeEventListener('pointerout', onPointerOut, true);
      document.removeEventListener('pointerdown', onDocumentPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onWindowResizeOrScroll, true);
      host.remove();
      if (window[GLOBAL_KEY]) {
        window[GLOBAL_KEY].active = false;
        delete window[GLOBAL_KEY];
      }
    },
  };
})();
