import { createRequire } from 'node:module';
import { requestCacheMetrics, seconds, tokenCount, trajectoryMetrics } from './vendor/metrics.mjs';
import { classifyRates } from './vendor/rate-quality.mjs';

const require = createRequire(import.meta.url);
const pricing = require('./vendor/pricing.cjs')();

const dateFormatters = new Map();

export function dateKey(ms, timeZone = 'Asia/Shanghai') {
  if (!Number.isFinite(ms)) return new Date().toISOString().slice(0, 10);
  try {
    let fmt = dateFormatters.get(timeZone);
    if (!fmt) {
      fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      dateFormatters.set(timeZone, fmt);
    }
    const parts = fmt.formatToParts(ms);
    const get = key => parts.find(p => p.type === key)?.value || '00';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

export function sumUsageRowsCostUsd(rows, { timeZone = 'Asia/Shanghai', aliases = null } = {}) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const resolvedAliases = aliases || pricing.buildShortAliases(rows.map(r => r?.model).filter(Boolean));
  const fallbackDay = dateKey(Date.now(), timeZone);
  let totalCost = 0;
  let hasPriced = false;
  for (const row of rows) {
    if (!row) continue;
    const day = typeof row.at === 'number' && Number.isFinite(row.at) ? dateKey(row.at, timeZone) : fallbackDay;
    const cost = pricing.requestCostUsd(row, day, resolvedAliases);
    if (typeof cost === 'number' && Number.isFinite(cost)) {
      totalCost += cost;
      hasPriced = true;
    }
  }
  return hasPriced ? Number(totalCost.toFixed(6)) : null;
}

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

const INTENT_ARG_KEYS = ['intent', 'explanation', 'Description', 'description', 'toolSummary', 'Action'];
const PATH_ARG_KEYS = ['Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'DirectoryPath', 'SearchPath', 'path', 'file', 'uri', 'absolutePathUri'];
const CMD_ARG_KEYS = ['CommandLine', 'commandLine', 'command', 'cmd'];
const TEXT_ARG_KEYS = ['Query', 'query', 'Pattern', 'pattern', 'focus', 'Role', 'Url', 'url', 'Prompt'];

const EXPLORE_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'web', 'browse']);
const EDIT_TOOLS = new Set(['edit', 'write']);

const PHASE_LABELS = {
  explore: '探索',
  edit: '修改',
  verify: '验证',
  git: 'Git',
  exec: '执行',
  reply: '回复',
};

const SETUP_BINS = new Set(['export', 'cd', 'set', 'unset', 'true', 'false', 'source', '.']);
const READONLY_BINS = new Set([
  'ls', 'll', 'la', 'cat', 'head', 'tail', 'less', 'more', 'wc', 'file', 'stat', 'tree',
  'find', 'fd', 'rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'awk', 'cut', 'sort', 'uniq',
  'tr', 'jq', 'yq', 'pwd', 'which', 'whereis', 'type', 'env', 'printenv', 'echo', 'printf',
  'uname', 'whoami', 'id', 'df', 'du', 'ps', 'lsof', 'readlink', 'realpath', 'basename', 'dirname',
]);
const FILE_MUTATE_BINS = new Set(['mv', 'cp', 'rm', 'mkdir', 'rmdir', 'touch', 'ln', 'chmod', 'chown', 'tee']);
const VERIFY_BINS = new Set([
  'pytest', 'vitest', 'jest', 'mocha', 'ava', 'tap', 'tsc', 'eslint', 'biome',
  'ruff', 'flake8', 'mypy', 'pyright', 'golangci-lint', 'shellcheck', 'phpunit', 'rspec',
]);
const GIT_READONLY_SUB = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'remote', 'rev-parse', 'describe', 'ls-files', 'blame', 'shortlog', 'reflog',
]);
const GIT_MUTATE_SUB = new Set([
  'add', 'commit', 'push', 'pull', 'fetch', 'checkout', 'switch', 'merge', 'rebase',
  'cherry-pick', 'reset', 'revert', 'stash', 'tag', 'mv', 'rm', 'clone', 'init', 'restore',
]);

function stripLeadingWrappers(segment) {
  let s = segment.trim();
  for (let i = 0; i < 6; i++) {
    const envMatch = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/.exec(s);
    if (envMatch) { s = s.slice(envMatch[0].length).trim(); continue; }
    const wrapMatch = /^(?:sudo|time|env|nohup|nice)(?:\s+-[A-Za-z]+)*\s+/.exec(s);
    if (wrapMatch) { s = s.slice(wrapMatch[0].length).trim(); continue; }
    break;
  }
  return s;
}

function classifySingleShellSegment(rawSegment) {
  const pipeFirst = rawSegment.split(/\|(?!\|)/)[0] || '';
  const s = stripLeadingWrappers(pipeFirst);
  if (!s) return null;

  const tokens = s.split(/\s+/);
  let bin = (tokens[0] || '').replace(/^["']|["']$/g, '');
  if (bin.includes('/')) bin = bin.split('/').pop();
  bin = bin.toLowerCase();
  const sub = (tokens[1] || '').toLowerCase();
  const arg2 = (tokens[2] || '').toLowerCase();

  if (!bin || SETUP_BINS.has(bin)) return null;

  if (bin === 'git') {
    let idx = 1;
    while (idx < tokens.length && tokens[idx].startsWith('-')) {
      idx += ['-C', '-c', '--git-dir', '--work-tree'].includes(tokens[idx]) ? 2 : 1;
    }
    const gitSub = (tokens[idx] || '').toLowerCase();
    if (GIT_READONLY_SUB.has(gitSub)) return 'explore';
    if (GIT_MUTATE_SUB.has(gitSub)) return 'git';
    return 'exec';
  }

  if (VERIFY_BINS.has(bin)) return 'verify';

  if (bin === 'node' || bin === 'deno' || bin === 'bun') {
    if (tokens.some(t => t === '--test' || t === '--check' || t === '-c') || sub === 'test' || sub === 'check') {
      return 'verify';
    }
    return 'exec';
  }

  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn') {
    if (['test', 't', 'build', 'lint', 'check', 'typecheck', 'verify'].includes(sub)) return 'verify';
    if (sub === 'run' && /^(?:test|build|lint|check|typecheck|verify)(?:[:_-].*)?$/.test(arg2)) return 'verify';
    return 'exec';
  }

  if (bin === 'go' && ['test', 'vet', 'build'].includes(sub)) return 'verify';
  if (bin === 'cargo' && ['test', 'check', 'build', 'clippy'].includes(sub)) return 'verify';
  if ((bin === 'mvn' || bin === 'gradle' || bin === 'gradlew') && ['test', 'check', 'build', 'verify'].includes(sub)) return 'verify';
  if (bin === 'make' && ['test', 'check', 'build', 'lint'].includes(sub)) return 'verify';
  if ((bin === 'python' || bin === 'python3') && sub === '-m' && ['pytest', 'unittest', 'py_compile', 'mypy', 'flake8'].includes(arg2)) return 'verify';
  if (bin === 'prettier' && tokens.includes('--check')) return 'verify';

  if (bin === 'helm') {
    if (['template', 'lint', 'diff'].includes(sub)) return 'verify';
    if (['list', 'ls', 'status', 'get', 'show', 'search', 'history'].includes(sub)) return 'explore';
    return 'exec';
  }
  if (bin === 'kubectl') {
    if (['get', 'describe', 'logs', 'top', 'explain', 'api-resources'].includes(sub)) return 'explore';
    return 'exec';
  }
  if (bin === 'docker') {
    if (['ps', 'logs', 'images', 'inspect', 'stats', 'info', 'version'].includes(sub)) return 'explore';
    return 'exec';
  }

  if (bin === 'sed') {
    return /(?:^|\s)-i(?:\s|$|['"])/.test(s) ? 'edit' : 'explore';
  }
  if (bin === 'command' && sub === '-v') return 'explore';
  if (FILE_MUTATE_BINS.has(bin)) return 'edit';
  if (READONLY_BINS.has(bin)) return 'explore';

  return 'exec';
}

export function classifyBashCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return 'exec';
  const segments = cmd.split(/&&|\|\||;|\r?\n/);
  const kinds = [];
  for (const seg of segments) {
    const k = classifySingleShellSegment(seg);
    if (k) kinds.push(k);
  }
  if (!kinds.length) return 'exec';
  if (kinds.includes('git')) return 'git';
  if (kinds.includes('verify')) return 'verify';
  if (kinds.includes('edit')) return 'edit';
  if (kinds.includes('exec')) return 'exec';
  if (kinds.every(k => k === 'explore')) return 'explore';
  return 'exec';
}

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
  const intentRaw = extractArgField(rawArgs, INTENT_ARG_KEYS);
  const pathVal = extractArgField(rawArgs, PATH_ARG_KEYS);
  const cmdVal = extractArgField(rawArgs, CMD_ARG_KEYS);
  const textVal = extractArgField(rawArgs, TEXT_ARG_KEYS);

  const intent = intentRaw ? cleanSnippet(intentRaw, 44) : '';
  let filePath = '';
  let fileName = '';
  if (pathVal) {
    filePath = pathVal.replace(/^file:\/\//i, '');
    fileName = formatPathShort(pathVal);
  } else if (stepFallback && (/^file:\/\//i.test(stepFallback) || /^\/[\w.-]/.test(stepFallback))) {
    filePath = stepFallback.replace(/^file:\/\//i, '');
    fileName = formatPathShort(stepFallback);
  }

  const cmd = cmdVal || (!filePath && stepFallback ? stepFallback : '');
  const shortTarget = fileName
    ? cleanSnippet(fileName, 32)
    : cmd
      ? cleanSnippet(cmd, 36)
      : textVal
        ? cleanSnippet(textVal, 36)
        : '';
  const fullTarget = filePath
    ? cleanSnippet(filePath, 160)
    : cmd
      ? cleanSnippet(cmd, 180)
      : textVal
        ? cleanSnippet(textVal, 160)
        : '';

  return {
    intent,
    short: intent || shortTarget,
    target: shortTarget,
    full: fullTarget || intent,
    filePath,
    fileName,
    cmd: cmd ? cleanSnippet(cmd, 180) : '',
  };
}

function formatToolAction(toolEntries) {
  if (!toolEntries.length) return { actionLabel: '', actionTitle: '' };
  const shortParts = [];
  const fullParts = [];
  const seenShort = new Set();
  for (const entry of toolEntries) {
    const sLabel = entry.intent
      ? entry.intent
      : entry.target
        ? `${entry.name} · ${entry.target}`
        : entry.name;
    const fLabel = entry.intent && entry.full && entry.full !== entry.intent
      ? `${entry.name} · ${entry.intent} (${entry.full})`
      : entry.full
        ? `${entry.name} · ${entry.full}`
        : entry.name;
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

function classifyStepPhase(toolEntries, tools) {
  if (!tools.length) return 'reply';
  if (tools.some(t => EDIT_TOOLS.has(t))) return 'edit';
  const bashKinds = toolEntries
    .filter(e => e.name === 'bash' && e.cmd)
    .map(e => classifyBashCommand(e.cmd));
  if (bashKinds.length) {
    if (bashKinds.includes('git')) return 'git';
    if (bashKinds.includes('verify')) return 'verify';
    if (bashKinds.includes('edit')) return 'edit';
    if (bashKinds.includes('exec')) return 'exec';
    if (bashKinds.every(k => k === 'explore') && tools.every(t => t === 'bash' || EXPLORE_TOOLS.has(t))) {
      return 'explore';
    }
    return 'exec';
  }
  if (tools.every(t => EXPLORE_TOOLS.has(t))) return 'explore';
  return 'exec';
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

export function buildConversationSummary(metrics, extra = {}) {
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
  const costUsd =
    typeof extra?.costUsd === 'number' && Number.isFinite(extra.costUsd) && extra.costUsd >= 0
      ? Number(extra.costUsd.toFixed(6))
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
    costUsd,
    ttftSeconds: typeof metrics.ttftSeconds === 'number' && Number.isFinite(metrics.ttftSeconds) ? metrics.ttftSeconds : null,
    modelSeconds: typeof metrics.modelSeconds === 'number' && Number.isFinite(metrics.modelSeconds) ? metrics.modelSeconds : null,
    streamingSeconds: typeof metrics.streamingSeconds === 'number' && Number.isFinite(metrics.streamingSeconds) ? metrics.streamingSeconds : null,
  };
}

export function buildConversationStats(raw, { timeZone = 'Asia/Shanghai', aliases = null } = {}) {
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
            toolEntries.push({ name, ...sum });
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
          toolEntries.push({ name, ...sum });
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
      costRow: {
        at: startMs,
        model: chat.modelDisplayName || chat.responseModel || usage.model || chat.model || '',
        responseModel: chat.responseModel || '',
        uncached: cache?.uncachedTokens ?? tokenCount(usage.inputTokens) ?? 0,
        cacheRead: tokenCount(usage.cacheReadTokens) ?? 0,
        cacheWrite: tokenCount(usage.cacheWriteTokens) ?? 0,
        output,
      },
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
  const turnBuckets = new Map();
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
  let prevStepContext = null;

  const sortedTurnKeys = [...turnBuckets.keys()].sort((a, b) => a - b);
  for (const key of sortedTurnKeys) {
    const bucket = turnBuckets.get(key);
    if (!bucket.items.length && !bucket.trigger) continue;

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
    const touchedFilesMap = new Map(); // normalizedPath -> { name, path, reads, edits, writes }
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
    let hadEditInTurn = false;
    let maxContextDelta = null;
    let hasCacheDrop = false;

    const recordTouchedFile = (toolName, filePath, fileName) => {
      if (!fileName && !filePath) return;
      const normKey = (filePath || fileName).toLowerCase();
      let rec = touchedFilesMap.get(normKey);
      if (!rec) {
        rec = { name: fileName || formatPathShort(filePath), path: filePath || fileName, reads: 0, edits: 0, writes: 0 };
        touchedFilesMap.set(normKey, rec);
      }
      if (toolName === 'edit') rec.edits++;
      else if (toolName === 'write') rec.writes++;
      else if (EXPLORE_TOOLS.has(toolName)) rec.reads++;
    };

    const formattedSteps = bucket.items.map((item, idx) => {
      const nextItem = bucket.items[idx + 1] || null;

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
                item.toolEntries.push({ name: tName, ...sum });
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
      for (const te of item.toolEntries) {
        recordTouchedFile(te.name, te.filePath, te.fileName);
      }
      if (item.responsePreview) turnResponsePreview = item.responsePreview;

      const phase = classifyStepPhase(item.toolEntries, item.tools, hadEditInTurn);
      if (phase === 'edit') hadEditInTurn = true;

      const contextDelta =
        prevStepContext !== null && item.contextTokens !== null
          ? item.contextTokens - prevStepContext
          : null;
      if (item.contextTokens !== null) prevStepContext = item.contextTokens;
      const contextSpike = contextDelta !== null && contextDelta >= 20000;
      if (contextDelta !== null && (maxContextDelta === null || contextDelta > maxContextDelta)) {
        maxContextDelta = contextDelta;
      }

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

      const cacheMiss = item.inputTokens > 0 && item.cacheHitRate !== null && item.cacheHitRate < 0.5;
      if (cacheMiss) hasCacheDrop = true;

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

      const detailItems = item.toolEntries.slice(0, 5).map(te => ({
        tool: te.name,
        intent: te.intent || '',
        target: te.filePath || te.cmd || te.full || '',
      }));

      return {
        index: idx + 1,
        startedAt: item.startMs !== null ? new Date(item.startMs).toISOString() : null,
        phase,
        phaseLabel: PHASE_LABELS[phase] || phase,
        actionKind: uniqueTools.length ? 'tool' : 'response',
        tools: uniqueTools,
        actionLabel,
        actionTitle,
        detailItems,
        responsePreview: item.responsePreview || '',
        model: item.model || '',
        contextTokens: item.contextTokens,
        contextDelta,
        contextSpike,
        outputTokens: item.outputTokens,
        cacheHitRate: item.cacheHitRate,
        cacheMiss,
        ttftSeconds: item.ttftSeconds,
        streamingSeconds: item.streamingSeconds,
        modelSeconds: item.modelSeconds,
        tps: item.tps,
        tpsStatus: item.tpsStatus,
        tpsUnreliable: item.tpsUnreliable,
        totalSeconds,
        isSlowest: false,
      };
    });

    // Identify the bottleneck (slowest) step when a turn has >= 3 steps.
    if (formattedSteps.length >= 3) {
      let maxIdx = -1;
      let maxSec = 0;
      let sumSec = 0;
      let countSec = 0;
      for (let i = 0; i < formattedSteps.length; i++) {
        const s = formattedSteps[i].totalSeconds;
        if (typeof s === 'number' && Number.isFinite(s) && s > 0) {
          sumSec += s;
          countSec++;
          if (s > maxSec) {
            maxSec = s;
            maxIdx = i;
          }
        }
      }
      const avgSec = countSec > 0 ? sumSec / countSec : 0;
      if (maxIdx >= 0 && (maxSec >= 10 || (maxSec >= 3 && maxSec >= avgSec * 1.8))) {
        formattedSteps[maxIdx].isSlowest = true;
      }
    }

    // Build compressed Phase Storyline (merge consecutive identical phases).
    const phases = [];
    for (const st of formattedSteps) {
      const prev = phases[phases.length - 1];
      if (prev && prev.kind === st.phase) {
        prev.count++;
      } else {
        phases.push({ kind: st.phase, label: PHASE_LABELS[st.phase] || st.phase, count: 1 });
      }
    }

    // Detect repeated edit-verify-edit debug loops.
    let editCycles = 0;
    for (let i = 0; i < phases.length - 2; i++) {
      if (phases[i].kind === 'edit' && (phases[i + 1].kind === 'verify' || phases[i + 1].kind === 'exec') && phases[i + 2].kind === 'edit') {
        editCycles++;
      }
    }
    const touchedFiles = [...touchedFilesMap.values()].sort(
      (a, b) => (b.edits + b.writes) - (a.edits + a.writes) || b.reads - a.reads || a.name.localeCompare(b.name)
    );
    const hasHeavyFileReEdit = touchedFiles.some(f => f.edits >= 3);

    const tags = [];
    if (editCycles >= 1 || hasHeavyFileReEdit) {
      tags.push({ kind: 'loop', label: '反复调试' });
    }
    if (maxContextDelta !== null && maxContextDelta >= 20000) {
      tags.push({ kind: 'ctx-spike', label: `上下文 +${Math.round(maxContextDelta / 1000)}K`, delta: maxContextDelta });
    }
    if (hasCacheDrop) {
      tags.push({ kind: 'cache-drop', label: '缓存失效' });
    }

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
      phases,
      tags,
      touchedFiles,
      toolCounts,
      responsePreview: turnResponsePreview,
      stepCount: formattedSteps.length,
      contextTokens: turnContext,
      maxContextDelta,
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
  const costUsd = sumUsageRowsCostUsd(reqItems.map(item => item.costRow), { timeZone, aliases });

  return {
    summary: {
      ...summary,
      rounds: turns.length || summary.rounds,
      steps: reqItems.length || summary.steps,
      costUsd,
      totalSeconds: grandTotalSeconds > 0 ? grandTotalSeconds : summary.modelSeconds,
      totalTtftSeconds: hasAnyTtft ? totalTtftSeconds : null,
      latestContextTokens,
    },
    turns,
  };
}
