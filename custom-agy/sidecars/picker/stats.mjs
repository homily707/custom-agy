import { requestCacheMetrics, seconds, tokenCount, trajectoryMetrics } from './vendor/metrics.mjs';
import { classifyRates } from './vendor/rate-quality.mjs';

const parseStamp = value =>
  typeof value === 'string' && /^20\d\d-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value))
    ? Date.parse(value)
    : null;

function cleanSnippet(value, maxLen = 96) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function shortToolName(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let name = raw.trim();
  if (name.includes(':')) name = name.split(':').pop();
  name = name.replace(/^CORTEX_STEP_TYPE_/i, '').toLowerCase();
  const aliases = {
    run_command: 'bash',
    command: 'bash',
    execute_command: 'bash',
    view_file: 'read',
    read_file: 'read',
    write_to_file: 'write',
    replace_file_content: 'edit',
    multi_replace_file_content: 'edit',
    edit_file: 'edit',
    grep_search: 'grep',
    find_by_name: 'glob',
    list_dir: 'ls',
    search_web: 'web',
    web_search: 'web',
    browse: 'browse',
    invoke_subagent: 'subagent',
  };
  return aliases[name] || name.slice(0, 24);
}

const PATH_ARG_KEYS = ['Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'DirectoryPath', 'SearchPath', 'path', 'file', 'uri', 'absolutePathUri'];
const CMD_ARG_KEYS = ['CommandLine', 'commandLine', 'command', 'cmd'];
const TEXT_ARG_KEYS = ['Query', 'query', 'Pattern', 'pattern', 'focus', 'Role', 'toolSummary', 'Url', 'url', 'Description', 'Action', 'Prompt'];

function formatPathShort(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^file:\/\//i, '');
  try { s = decodeURIComponent(s); } catch {}
  s = s.replace(/\/+$/, '');
  const parts = s.split(/[\\/]/).filter(Boolean);
  if (!parts.length) return s;
  return parts[parts.length - 1];
}

function unescapeJsonFragment(str) {
  return str
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\n/g, ' ')
    .replace(/\\r/g, ' ')
    .replace(/\\t/g, ' ')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function extractArgField(rawArgs, keys) {
  if (typeof rawArgs !== 'string' || !rawArgs.trim()) return '';
  try {
    const obj = JSON.parse(rawArgs);
    if (obj && typeof obj === 'object') {
      for (const k of keys) {
        if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
      }
      return '';
    }
  } catch {
    // Truncated JSON snippet fallback: extract first matching string field value.
    for (const k of keys) {
      const re = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`);
      const m = re.exec(rawArgs);
      if (m && m[1]) {
        const val = unescapeJsonFragment(m[1]).trim();
        if (val) return val;
      }
    }
  }
  return '';
}

function extractToolSummary(name, rawArgs, stepFallback = '') {
  const pathVal = extractArgField(rawArgs, PATH_ARG_KEYS);
  if (pathVal) {
    const full = pathVal.replace(/^file:\/\//i, '');
    return {
      short: cleanSnippet(formatPathShort(pathVal), 36),
      full: cleanSnippet(full, 160),
    };
  }
  const cmdVal = extractArgField(rawArgs, CMD_ARG_KEYS);
  if (cmdVal) {
    return {
      short: cleanSnippet(cmdVal, 36),
      full: cleanSnippet(cmdVal, 160),
    };
  }
  const textVal = extractArgField(rawArgs, TEXT_ARG_KEYS);
  if (textVal) {
    return {
      short: cleanSnippet(textVal, 36),
      full: cleanSnippet(textVal, 160),
    };
  }
  if (stepFallback) {
    const isPath = /^file:\/\//i.test(stepFallback) || /^\/[\w.-]/.test(stepFallback);
    return {
      short: cleanSnippet(isPath ? formatPathShort(stepFallback) : stepFallback, 36),
      full: cleanSnippet(stepFallback.replace(/^file:\/\//i, ''), 160),
    };
  }
  return { short: '', full: '' };
}

function formatToolAction(toolEntries) {
  if (!toolEntries.length) return { actionLabel: '', actionTitle: '' };
  const shortParts = [];
  const fullParts = [];
  const seenShort = new Set();
  for (const entry of toolEntries) {
    const sLabel = entry.short ? `${entry.name} · ${entry.short}` : entry.name;
    const fLabel = entry.full ? `${entry.name} · ${entry.full}` : entry.name;
    if (!seenShort.has(sLabel)) {
      seenShort.add(sLabel);
      shortParts.push(sLabel);
    }
    fullParts.push(fLabel);
  }
  const primary = shortParts[0];
  const actionLabel =
    shortParts.length === 1
      ? primary
      : `${primary} +${shortParts.length - 1}`;
  const actionTitle = fullParts.slice(0, 6).join(' ; ') + (fullParts.length > 6 ? ` (+${fullParts.length - 6})` : '');
  return { actionLabel, actionTitle };
}

function extractUserTrigger(step) {
  const ui = step?.userInput;
  if (!ui || typeof ui !== 'object') return '';
  if (typeof ui.text === 'string' && ui.text.trim()) return cleanSnippet(ui.text, 80);
  if (typeof ui.userResponse === 'string' && ui.userResponse.trim()) return cleanSnippet(ui.userResponse, 80);
  if (Array.isArray(ui.items)) {
    const parts = ui.items
      .map(item => (typeof item?.text === 'string' ? item.text.trim() : ''))
      .filter(Boolean);
    if (parts.length) return cleanSnippet(parts.join(' '), 80);
  }
  return '';
}

function stepTimestamps(step) {
  const meta = step?.metadata || {};
  const start = parseStamp(meta.startedAt) ?? parseStamp(meta.createdAt);
  const end = parseStamp(meta.completedAt) ?? start;
  return { start, end };
}

export function buildConversationSummary(metrics) {
  if (!metrics) return null;
  const tokens = metrics.tokens || metrics.cache || {};
  const totalTokens =
    typeof tokens.totalTokens === 'number' && Number.isFinite(tokens.totalTokens)
      ? tokens.totalTokens
      : null;
  const hitRate =
    typeof metrics.cache?.hitRate === 'number' && Number.isFinite(metrics.cache.hitRate)
      ? metrics.cache.hitRate
      : null;
  // TPS strictly excludes TTFT (metrics.tps = sampledTokens / streamingSeconds).
  const tps =
    typeof metrics.tps === 'number' && Number.isFinite(metrics.tps) && metrics.tps > 0
      ? Math.round(metrics.tps * 10) / 10
      : null;

  return {
    conversationId: metrics.conversationId || null,
    status: metrics.status || null,
    rounds: Number.isFinite(metrics.rounds) ? metrics.rounds : 0,
    steps: Number.isFinite(metrics.requests) && metrics.requests > 0
      ? metrics.requests
      : Number.isFinite(metrics.steps)
        ? metrics.steps
        : 0,
    rawSteps: Number.isFinite(metrics.steps) ? metrics.steps : 0,
    tps,
    totalTokens,
    outputTokens: Number.isFinite(tokens.outputTokens) ? tokens.outputTokens : null,
    cacheHitRate: hitRate,
    ttftSeconds: typeof metrics.ttftSeconds === 'number' && Number.isFinite(metrics.ttftSeconds) ? metrics.ttftSeconds : null,
    modelSeconds: typeof metrics.modelSeconds === 'number' && Number.isFinite(metrics.modelSeconds) ? metrics.modelSeconds : null,
    streamingSeconds: typeof metrics.streamingSeconds === 'number' && Number.isFinite(metrics.streamingSeconds) ? metrics.streamingSeconds : null,
  };
}

export function buildConversationStats(raw) {
  const metrics = trajectoryMetrics(raw || {});
  const summary = buildConversationSummary(metrics);
  const trajectory = raw?.trajectory || {};
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps : [];
  const generators = Array.isArray(trajectory.generatorMetadata) ? trajectory.generatorMetadata : [];

  // Identify turn boundaries from USER_INPUT steps.
  const turnStarts = [];
  for (let i = 0; i < steps.length; i++) {
    if (/USER_INPUT/.test(String(steps[i]?.type || ''))) {
      turnStarts.push(i);
    }
  }

  // Build deduplicated model request items in chronological order.
  const seenIds = new Set();
  const reqItems = [];
  for (let gIdx = 0; gIdx < generators.length; gIdx++) {
    const gen = generators[gIdx];
    const chat = gen?.chatModel;
    const usage = chat?.usage;
    if (!usage) continue;

    const reqId = usage.responseId
      ? `response:${usage.apiProvider || ''}:${usage.responseId}`
      : usage.messageId
        ? `message:${usage.messageId}`
        : `index:${gIdx}`;
    if (seenIds.has(reqId)) continue;
    seenIds.add(reqId);

    const indices = Array.isArray(gen.stepIndices)
      ? gen.stepIndices.filter(i => Number.isInteger(i) && i >= 0 && i < steps.length)
      : [];
    const firstStepIdx = indices.length ? Math.min(...indices) : -1;
    const lastStepIdx = indices.length ? Math.max(...indices) : -1;

    const linkedSteps = indices.map(i => steps[i]).filter(Boolean);
    const planners = linkedSteps.filter(s => /PLANNER_RESPONSE/.test(String(s?.type || '')));

    const output = tokenCount(usage.outputTokens) ?? 0;
    const visible = tokenCount(usage.responseOutputTokens);
    const thinking = tokenCount(usage.thinkingOutputTokens);
    const responseTokens = visible ?? (thinking !== null ? Math.max(0, output - thinking) : output);

    const cache = requestCacheMetrics(usage);
    const inputTokens = cache
      ? cache.inputTokens
      : (tokenCount(usage.inputTokens) ?? 0) +
        (tokenCount(usage.cacheReadTokens) ?? 0) +
        (tokenCount(usage.cacheWriteTokens) ?? 0);
    const cachedTokens = cache ? cache.cachedTokens : (tokenCount(usage.cacheReadTokens) ?? 0);
    const cacheHitRate = inputTokens > 0 ? cachedTokens / inputTokens : null;

    const ctxUsed = tokenCount(chat.chatStartMetadata?.contextWindowMetadata?.estimatedTokensUsed);
    const contextTokens = ctxUsed !== null && ctxUsed > 0 ? ctxUsed : inputTokens > 0 ? inputTokens : null;

    const ttft = seconds(chat.timeToFirstToken);
    const streaming = seconds(chat.streamingDuration);
    const modelSec = ttft !== null || streaming !== null ? (ttft ?? 0) + (streaming ?? 0) : null;
    // Output TPS strictly excludes TTFT (uses streamingDuration only).
    const rawTps =
      responseTokens > 0 && streaming !== null && streaming > 0
        ? responseTokens / streaming
        : null;
    const reasons = [];
    if (
      ['outputTokens', 'responseOutputTokens', 'thinkingOutputTokens'].some(
        key => usage[key] !== undefined && tokenCount(usage[key]) === null
      ) ||
      (visible !== null && visible > output) ||
      (thinking !== null && thinking > output) ||
      (visible !== null && thinking !== null && visible + thinking > output)
    ) {
      reasons.push('token-scope');
    }
    const attempts = (Array.isArray(chat.retryInfos) ? chat.retryInfos : []).filter(info => info?.usage);
    if (
      attempts.length > 1 &&
      attempts.some(info =>
        ['outputTokens', 'responseOutputTokens', 'thinkingOutputTokens'].some(
          key => tokenCount(info.usage[key]) !== tokenCount(usage[key])
        )
      )
    ) {
      reasons.push('retry-scope');
    }
    const toolOnly =
      planners.length > 0 &&
      planners.every(
        step => step.plannerResponse?.toolCalls?.length > 0 && !String(step.plannerResponse?.response || '').trim()
      );
    const basis = visible !== null || thinking !== null ? 'response' : 'all-output';
    const rateSample = {
      responseTokens,
      duration: streaming,
      ttft,
      reasons,
      toolOnly,
      tps: rawTps,
      model: chat.modelDisplayName || chat.responseModel || String(chat.model || usage.model || ''),
      basis,
      profile: JSON.stringify([
        usage.apiProvider || '',
        chat.responseModel || usage.model || chat.model || chat.modelDisplayName || '',
        basis,
      ]),
    };

    // Determine timestamps for this step.
    let startMs = parseStamp(chat.chatStartMetadata?.createdAt);
    let endMs = null;
    for (const s of linkedSteps) {
      const ts = stepTimestamps(s);
      if (ts.start !== null && (startMs === null || ts.start < startMs)) startMs = ts.start;
      if (ts.end !== null && (endMs === null || ts.end > endMs)) endMs = ts.end;
    }

    // Collect tool names, argument snippets, and response preview from plannerResponse.
    const tools = [];
    const toolEntries = [];
    let responsePreview = '';
    for (const p of planners) {
      const tc = p?.plannerResponse?.toolCalls;
      if (Array.isArray(tc)) {
        for (const call of tc) {
          const name = shortToolName(call?.name);
          if (name) {
            tools.push(name);
            const rawArgs = typeof call?.argumentsJson === 'string' ? call.argumentsJson : typeof call?.arguments === 'string' ? call.arguments : '';
            const sum = extractToolSummary(name, rawArgs);
            toolEntries.push({ name, short: sum.short, full: sum.full });
          }
        }
      }
      if (!responsePreview && typeof p?.plannerResponse?.response === 'string') {
        responsePreview = cleanSnippet(p.plannerResponse.response, 72);
      }
    }
    if (!tools.length) {
      for (const s of linkedSteps) {
        const tc = s?.metadata?.toolCall;
        const name = shortToolName(tc?.name);
        if (name) {
          tools.push(name);
          const rawArgs = typeof tc?.argumentsJson === 'string' ? tc.argumentsJson : typeof tc?.arguments === 'string' ? tc.arguments : '';
          const fb = s?.runCommand?.commandLine || s?.viewFile?.absolutePathUri || '';
          const sum = extractToolSummary(name, rawArgs, fb);
          toolEntries.push({ name, short: sum.short, full: sum.full });
        }
      }
    }

    reqItems.push({
      gIdx,
      firstStepIdx,
      lastStepIdx,
      startMs,
      endMs,
      model: cleanSnippet(chat.modelDisplayName || chat.responseModel || usage.model || chat.model || '', 48),
      contextTokens,
      inputTokens,
      cachedTokens,
      outputTokens: output,
      responseTokens,
      cacheHitRate,
      ttftSeconds: ttft,
      streamingSeconds: streaming,
      modelSeconds: modelSec,
      rateSample,
      tools,
      toolEntries,
      responsePreview,
    });
  }

  // Classify per-step speed samples with the same quality rules as summary.tps.
  classifyRates(reqItems.map(item => item.rateSample));
  for (const item of reqItems) {
    const s = item.rateSample;
    item.tpsStatus = s.status;
    item.tpsUnreliable = s.status === 'unreliable';
    item.tpsReasons = s.reasons;
    item.tps =
      s.status === 'ok' && typeof s.tps === 'number' && Number.isFinite(s.tps) && s.tps > 0
        ? Math.round(s.tps * 10) / 10
        : null;
  }

  // Group requests into turns based on USER_INPUT step indices.
  const turnBuckets = new Map(); // turnIdx -> { turnIndex, startStepIdx, endStepIdx, trigger, startedAtMs, items }
  const ensureTurn = turnNumber => {
    let bucket = turnBuckets.get(turnNumber);
    if (!bucket) {
      const startStepIdx = turnNumber >= 1 && turnNumber <= turnStarts.length ? turnStarts[turnNumber - 1] : -1;
      const nextStartIdx = turnNumber >= 1 && turnNumber < turnStarts.length ? turnStarts[turnNumber] : steps.length;
      const userStep = startStepIdx >= 0 ? steps[startStepIdx] : null;
      bucket = {
        index: turnNumber,
        startStepIdx,
        endStepIdx: nextStartIdx - 1,
        trigger: userStep ? extractUserTrigger(userStep) : '',
        startedAtMs: userStep ? stepTimestamps(userStep).start : null,
        items: [],
      };
      turnBuckets.set(turnNumber, bucket);
    }
    return bucket;
  };

  // Pre-create turns for all USER_INPUT steps so empty/in-progress turns are still represented.
  for (let t = 1; t <= turnStarts.length; t++) {
    ensureTurn(t);
  }

  for (const item of reqItems) {
    let turnNumber = 1;
    if (turnStarts.length && item.firstStepIdx >= 0) {
      turnNumber = 1;
      for (let i = 0; i < turnStarts.length; i++) {
        if (turnStarts[i] <= item.firstStepIdx) turnNumber = i + 1;
        else break;
      }
    } else if (turnStarts.length) {
      turnNumber = turnStarts.length;
    }
    ensureTurn(turnNumber).items.push(item);
  }

  const turns = [];
  let grandTotalSeconds = 0;

  const sortedTurnKeys = [...turnBuckets.keys()].sort((a, b) => a - b);
  for (const key of sortedTurnKeys) {
    const bucket = turnBuckets.get(key);
    if (!bucket.items.length && !bucket.trigger) continue;

    // Also inspect non-planner steps in this turn to get accurate total wall time and tool fallback names.
    let turnMinMs = bucket.startedAtMs;
    let turnMaxMs = bucket.startedAtMs;
    if (bucket.startStepIdx >= 0) {
      for (let sIdx = bucket.startStepIdx; sIdx <= bucket.endStepIdx && sIdx < steps.length; sIdx++) {
        const ts = stepTimestamps(steps[sIdx]);
        if (ts.start !== null && (turnMinMs === null || ts.start < turnMinMs)) turnMinMs = ts.start;
        if (ts.end !== null && (turnMaxMs === null || ts.end > turnMaxMs)) turnMaxMs = ts.end;
      }
    }

    const toolCountMap = new Map();
    let turnInput = 0;
    let turnCached = 0;
    let turnOutput = 0;
    let turnResponseTokens = 0;
    let turnTtft = 0;
    let hasTurnTtft = false;
    let turnModelSec = 0;
    let hasTurnModelSec = false;
    let turnStreamingSec = 0;
    let turnContext = null;
    let turnResponsePreview = '';

    const formattedSteps = bucket.items.map((item, idx) => {
      const nextItem = bucket.items[idx + 1] || null;

      // Compute step wall time (from step start to next step start or step end), bounded below by modelSeconds.
      let stepEndMs = item.endMs;
      if (item.firstStepIdx >= 0) {
        const rangeEnd = nextItem && nextItem.firstStepIdx > item.firstStepIdx
          ? nextItem.firstStepIdx - 1
          : bucket.endStepIdx;
        for (let sIdx = item.firstStepIdx; sIdx <= rangeEnd && sIdx < steps.length; sIdx++) {
          const ts = stepTimestamps(steps[sIdx]);
          if (ts.end !== null && (stepEndMs === null || ts.end > stepEndMs)) stepEndMs = ts.end;
          if (!item.tools.length) {
            const st = steps[sIdx];
            const stType = String(st?.type || '');
            if (/SEARCH_WEB|BROWSE|RUN_COMMAND|COMMAND|READ|WRITE|EDIT|CODE_ACTION|TOOL|MCP|LIST|GREP|VIEW|FIND|TERMINAL|INVOKE_SUBAGENT/i.test(stType)) {
              const tc = st?.metadata?.toolCall;
              const tName = shortToolName(tc?.name || stType);
              if (tName) {
                item.tools.push(tName);
                const rawArgs = typeof tc?.argumentsJson === 'string' ? tc.argumentsJson : typeof tc?.arguments === 'string' ? tc.arguments : '';
                const fb = st?.runCommand?.commandLine || st?.viewFile?.absolutePathUri || '';
                const sum = extractToolSummary(tName, rawArgs, fb);
                item.toolEntries.push({ name: tName, short: sum.short, full: sum.full });
              }
            }
          }
        }
      }

      const wallSec =
        item.startMs !== null && stepEndMs !== null && stepEndMs >= item.startMs
          ? (stepEndMs - item.startMs) / 1000
          : null;
      const totalSeconds =
        wallSec !== null && item.modelSeconds !== null
          ? Math.max(wallSec, item.modelSeconds)
          : wallSec ?? item.modelSeconds;

      if (item.startMs !== null && (turnMinMs === null || item.startMs < turnMinMs)) turnMinMs = item.startMs;
      if (stepEndMs !== null && (turnMaxMs === null || stepEndMs > turnMaxMs)) turnMaxMs = stepEndMs;

      for (const tName of item.tools) {
        toolCountMap.set(tName, (toolCountMap.get(tName) || 0) + 1);
      }
      if (item.responsePreview) turnResponsePreview = item.responsePreview;

      turnInput += item.inputTokens;
      turnCached += item.cachedTokens;
      turnOutput += item.outputTokens;
      if (item.tpsStatus === 'ok' && item.streamingSeconds !== null && item.streamingSeconds > 0 && item.responseTokens > 0) {
        turnResponseTokens += item.responseTokens;
        turnStreamingSec += item.streamingSeconds;
      }
      if (item.ttftSeconds !== null) {
        turnTtft += item.ttftSeconds;
        hasTurnTtft = true;
      }
      if (item.modelSeconds !== null) {
        turnModelSec += item.modelSeconds;
        hasTurnModelSec = true;
      }
      if (item.contextTokens !== null) {
        turnContext = item.contextTokens;
      }

      const uniqueTools = [...new Set(item.tools)];
      const formattedTool = formatToolAction(item.toolEntries);
      const actionLabel = uniqueTools.length
        ? formattedTool.actionLabel ||
          (uniqueTools.slice(0, 2).join(' · ') + (uniqueTools.length > 2 ? ` +${uniqueTools.length - 2}` : ''))
        : item.responsePreview
          ? `回答 · ${item.responsePreview}`
          : '模型响应';
      const actionTitle = uniqueTools.length
        ? formattedTool.actionTitle || actionLabel
        : item.responsePreview
          ? `回答 · ${item.responsePreview}`
          : '模型响应';

      return {
        index: idx + 1,
        startedAt: item.startMs !== null ? new Date(item.startMs).toISOString() : null,
        actionKind: uniqueTools.length ? 'tool' : 'response',
        tools: uniqueTools,
        actionLabel,
        actionTitle,
        contextTokens: item.contextTokens,
        outputTokens: item.outputTokens,
        cacheHitRate: item.cacheHitRate,
        cacheMiss: item.inputTokens > 0 && item.cacheHitRate !== null && item.cacheHitRate < 0.5,
        ttftSeconds: item.ttftSeconds,
        modelSeconds: item.modelSeconds,
        tps: item.tps,
        tpsStatus: item.tpsStatus,
        tpsUnreliable: item.tpsUnreliable,
        totalSeconds,
      };
    });

    const sumStepTotal = formattedSteps.reduce((acc, s) => acc + (s.totalSeconds ?? 0), 0);
    const turnWallSec =
      turnMinMs !== null && turnMaxMs !== null && turnMaxMs >= turnMinMs
        ? (turnMaxMs - turnMinMs) / 1000
        : null;
    const turnTotalSeconds =
      turnWallSec !== null && hasTurnModelSec
        ? Math.max(turnWallSec, turnModelSec)
        : turnWallSec ?? (sumStepTotal > 0 ? sumStepTotal : hasTurnModelSec ? turnModelSec : null);

    if (turnTotalSeconds !== null) grandTotalSeconds += turnTotalSeconds;

    const toolCounts = [...toolCountMap.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ name, count }));

    const turnTps =
      turnStreamingSec > 0 && turnResponseTokens > 0
        ? Math.round((turnResponseTokens / turnStreamingSec) * 10) / 10
        : null;

    turns.push({
      index: bucket.index,
      startedAt: turnMinMs !== null ? new Date(turnMinMs).toISOString() : null,
      trigger: bucket.trigger || `第 ${bucket.index} 轮`,
      toolCounts,
      responsePreview: turnResponsePreview,
      stepCount: formattedSteps.length,
      contextTokens: turnContext,
      outputTokens: turnOutput,
      cacheHitRate: turnInput > 0 ? turnCached / turnInput : null,
      ttftSeconds: hasTurnTtft ? turnTtft : null,
      modelSeconds: hasTurnModelSec ? turnModelSec : null,
      tps: turnTps,
      totalSeconds: turnTotalSeconds,
      steps: formattedSteps,
    });
  }

  const totalTtftSeconds = turns.reduce((acc, t) => acc + (t.ttftSeconds ?? 0), 0);
  const hasAnyTtft = turns.some(t => t.ttftSeconds !== null);
  const latestContextTokens = [...turns].reverse().find(t => t.contextTokens !== null)?.contextTokens ?? null;

  return {
    summary: {
      ...summary,
      rounds: turns.length || summary.rounds,
      steps: reqItems.length || summary.steps,
      totalSeconds: grandTotalSeconds > 0 ? grandTotalSeconds : summary.modelSeconds,
      totalTtftSeconds: hasAnyTtft ? totalTtftSeconds : null,
      latestContextTokens,
    },
    turns,
  };
}
