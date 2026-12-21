import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrajectoryJson } from '../sidecars/picker/vendor/trajectory-json.mjs';
import { buildConversationStats, classifyBashCommand, sumUsageRowsCostUsd } from '../sidecars/picker/stats.mjs';
import { QuotaWindowCache } from '../sidecars/picker/collector.mjs';

test('TrajectoryJson retains bounded user/response snippets and tool call names/args', () => {
  const sample = {
    status: 'CASCADE_RUN_STATUS_IDLE',
    trajectory: {
      cascadeId: '11111111-1111-1111-1111-111111111111',
      steps: [
        {
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          metadata: { createdAt: '2026-12-02T10:00:00.000Z' },
          userInput: { text: 'radix server 现在的 helm workflow 怎么配置的？' + 'x'.repeat(600) },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: { startedAt: '2026-12-02T10:00:01.000Z', completedAt: '2026-12-02T10:00:13.000Z' },
          plannerResponse: {
            response: '',
            toolCalls: [
              {
                name: 'view_file',
                id: 'tc1',
                argumentsJson: JSON.stringify({
                  AbsolutePath: '/Users/dev/project/charts/radix/values.yaml',
                  ExtraPadding: 'p'.repeat(1000),
                }),
              },
            ],
          },
        },
      ],
      generatorMetadata: [],
    },
  };

  const parser = new TrajectoryJson();
  parser.write(JSON.stringify(sample));
  const projected = parser.end();

  assert.ok(projected.trajectory.steps[0].userInput.text.startsWith('radix server'));
  assert.ok(projected.trajectory.steps[0].userInput.text.length <= 128);
  assert.equal(projected.trajectory.steps[1].plannerResponse.toolCalls[0].name, 'view_file');
  assert.ok(projected.trajectory.steps[1].plannerResponse.toolCalls[0].argumentsJson.includes('values.yaml'));
});

test('buildConversationStats computes post-TTFT TPS, excludes short-tool-window outliers, and aggregates turns', () => {
  const raw = {
    status: 'CASCADE_RUN_STATUS_IDLE',
    trajectory: {
      cascadeId: '22222222-2222-2222-2222-222222222222',
      steps: [
        {
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          metadata: { createdAt: '2026-12-02T10:00:00.000Z' },
          userInput: { text: '帮我检查一下配置文件并跑一下测试' },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: { startedAt: '2026-12-02T10:00:01.000Z', completedAt: '2026-12-02T10:00:13.000Z' },
          plannerResponse: {
            response: '',
            toolCalls: [{ name: 'view_file', id: 'c1', argumentsJson: '{"AbsolutePath":"/repo/src/app.mjs"}' }],
          },
        },
        // Short tool-only window (ttft=6s, streaming=0.05s => ratio 120 >= 20): should be flagged unreliable
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: { startedAt: '2026-12-02T10:00:13.000Z', completedAt: '2026-12-02T10:00:19.050Z' },
          plannerResponse: {
            response: '',
            toolCalls: [{ name: 'run_command', id: 'c2', argumentsJson: '{"CommandLine":"npm test"}' }],
          },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: { startedAt: '2026-12-02T10:00:20.000Z', completedAt: '2026-12-02T10:00:30.000Z' },
          plannerResponse: {
            response: '测试全部通过，配置没有问题。',
            toolCalls: [],
          },
        },
      ],
      generatorMetadata: [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 2.5 Pro',
            timeToFirstToken: { seconds: 10, nanos: 0 },
            streamingDuration: { seconds: 2, nanos: 0 },
            chatStartMetadata: {
              createdAt: '2026-12-02T10:00:01.000Z',
              contextWindowMetadata: { estimatedTokensUsed: 100000, maxContextTokens: 1000000 },
            },
            usage: {
              apiProvider: 'GOOGLE_GEMINI',
              responseId: 'r1',
              inputTokens: 1000,
              cacheReadTokens: 99000,
              cacheWriteTokens: 0,
              outputTokens: 600,
              responseOutputTokens: 400,
              thinkingOutputTokens: 200,
            },
          },
        },
        {
          stepIndices: [2],
          chatModel: {
            modelDisplayName: 'Gemini 2.5 Pro',
            timeToFirstToken: { seconds: 6, nanos: 0 },
            streamingDuration: { seconds: 0, nanos: 50000000 }, // 0.05s
            chatStartMetadata: {
              createdAt: '2026-12-02T10:00:13.000Z',
              contextWindowMetadata: { estimatedTokensUsed: 102000, maxContextTokens: 1000000 },
            },
            usage: {
              apiProvider: 'GOOGLE_GEMINI',
              responseId: 'r2',
              inputTokens: 2000,
              cacheReadTokens: 100000,
              cacheWriteTokens: 0,
              outputTokens: 150,
              responseOutputTokens: 150,
              thinkingOutputTokens: 0,
            },
          },
        },
        {
          stepIndices: [3],
          chatModel: {
            modelDisplayName: 'Gemini 2.5 Pro',
            timeToFirstToken: { seconds: 8, nanos: 0 },
            streamingDuration: { seconds: 2, nanos: 0 },
            chatStartMetadata: {
              createdAt: '2026-12-02T10:00:20.000Z',
              contextWindowMetadata: { estimatedTokensUsed: 105000, maxContextTokens: 1000000 },
            },
            usage: {
              apiProvider: 'GOOGLE_GEMINI',
              responseId: 'r3',
              inputTokens: 80000,
              cacheReadTokens: 20000,
              cacheWriteTokens: 0,
              outputTokens: 500,
              responseOutputTokens: 500,
              thinkingOutputTokens: 0,
            },
          },
        },
      ],
    },
  };

  const stats = buildConversationStats(raw);
  assert.equal(stats.summary.rounds, 1);
  assert.equal(stats.summary.steps, 3);

  const turn = stats.turns[0];
  assert.equal(turn.steps.length, 3);
  // Step 1: 400 / 2s = 200 tok/s
  assert.equal(turn.steps[0].tps, 200);
  assert.equal(turn.steps[0].tpsUnreliable, false);
  assert.equal(turn.steps[0].actionLabel, 'read · app.mjs');
  // Step 2: short-tool-window outlier -> unreliable, excluded from turn & summary TPS
  assert.equal(turn.steps[1].tpsUnreliable, true);
  assert.equal(turn.steps[1].tps, null);
  assert.equal(turn.steps[1].actionLabel, 'bash · npm test');
  // Step 3: 500 / 2s = 250 tok/s, cache hit = 20% => cacheMiss = true
  assert.equal(turn.steps[2].tps, 250);
  assert.equal(turn.steps[2].cacheMiss, true);

  // Turn & summary TPS match: (400 + 500) / (2 + 2) = 225 tok/s (unreliable step excluded)
  assert.equal(turn.tps, 225);
  assert.equal(stats.summary.tps, 225);
  assert.equal(stats.summary.totalTtftSeconds, 24);
  assert.equal(stats.summary.latestContextTokens, 105000);
  assert.deepEqual(
    turn.toolCounts.map(t => `${t.name}:${t.count}`),
    ['bash:1', 'read:1']
  );
});

test('QuotaWindowCache persists usage across reloads and prunes on cycle rollover', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'custom-agy-cache-'));
  try {
    const cache = new QuotaWindowCache(dir);
    await cache.load();

    const base = Date.parse('2026-12-02T10:00:00.000Z');
    const spec1 = {
      id: 'gemini:5h',
      startAt: base - 5 * 3600 * 1000,
      endAt: base,
      resetMinute: Math.round(base / 60000),
    };

    cache.upsert('acct-1', spec1, 'req-1', { at: base - 3600 * 1000, total: 50000, costUsd: 0.12 });
    cache.upsert('acct-1', spec1, 'req-2', { at: base - 1800 * 1000, total: 30000, costUsd: 0.08 });
    // Out-of-window request should be ignored
    cache.upsert('acct-1', spec1, 'req-old', { at: base - 6 * 3600 * 1000, total: 99999, costUsd: 9.99 });

    const sum1 = cache.summarize('acct-1', spec1);
    assert.equal(sum1.requests, 2);
    assert.equal(sum1.observedTokens, 80000);
    assert.ok(Math.abs(sum1.observedCostUsd - 0.2) < 1e-6);

    await cache.flush();

    // Reload from disk in a fresh instance
    const reloaded = new QuotaWindowCache(dir);
    await reloaded.load();
    const sumReloaded = reloaded.summarize('acct-1', spec1);
    assert.equal(sumReloaded.requests, 2);
    assert.equal(sumReloaded.observedTokens, 80000);

    // Roll over to a new 5h window: old requests should be pruned
    const nextEnd = base + 5 * 3600 * 1000;
    const spec2 = {
      id: 'gemini:5h',
      startAt: base + 1000,
      endAt: nextEnd,
      resetMinute: Math.round(nextEnd / 60000),
    };
    const sumAfterRollover = reloaded.summarize('acct-1', spec2);
    assert.equal(sumAfterRollover.requests, 0);
    assert.equal(sumAfterRollover.observedTokens, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildConversationStats builds phase storyline, touched files, context deltas, intent labels, and pattern tags', () => {
  const mkGen = (stepIdx, id, ctx, ttft, stream, startIso) => ({
    stepIndices: [stepIdx],
    chatModel: {
      modelDisplayName: 'Claude Sonnet 4',
      timeToFirstToken: { seconds: ttft, nanos: 0 },
      streamingDuration: { seconds: stream, nanos: 0 },
      chatStartMetadata: {
        createdAt: startIso,
        contextWindowMetadata: { estimatedTokensUsed: ctx, maxContextTokens: 200000 },
      },
      usage: {
        apiProvider: 'ANTHROPIC',
        responseId: id,
        inputTokens: 1000,
        cacheReadTokens: ctx - 1000,
        cacheWriteTokens: 0,
        outputTokens: 300,
        responseOutputTokens: 300,
        thinkingOutputTokens: 0,
      },
    },
  });

  const raw = {
    status: 'CASCADE_RUN_STATUS_IDLE',
    trajectory: {
      cascadeId: '33333333-3333-3333-3333-333333333333',
      steps: [
        {
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          metadata: { createdAt: '2026-12-03T01:00:00.000Z' },
          userInput: { text: '修复侧边栏并补单测' },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: { startedAt: '2026-12-03T01:00:01.000Z', completedAt: '2026-12-03T01:00:05.000Z' },
          plannerResponse: {
            response: '',
            toolCalls: [{ name: 'view_file', id: 't1', argumentsJson: JSON.stringify({ AbsolutePath: '/repo/injected.js', explanation: '查看侧边栏样式' }) }],
          },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: { startedAt: '2026-12-03T01:00:05.000Z', completedAt: '2026-12-03T01:00:09.000Z' },
          plannerResponse: {
            response: '',
            toolCalls: [{ name: 'replace_file_content', id: 't2', argumentsJson: JSON.stringify({ TargetFile: '/repo/injected.js', explanation: '调整侧边栏顶部偏移' }) }],
          },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: { startedAt: '2026-12-03T01:00:09.000Z', completedAt: '2026-12-03T01:00:25.000Z' },
          plannerResponse: {
            response: '',
            toolCalls: [{ name: 'run_command', id: 't3', argumentsJson: JSON.stringify({ CommandLine: 'node --test', intent: '运行单元测试验证' }) }],
          },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: { startedAt: '2026-12-03T01:00:25.000Z', completedAt: '2026-12-03T01:00:29.000Z' },
          plannerResponse: {
            response: '',
            toolCalls: [{ name: 'replace_file_content', id: 't4', argumentsJson: JSON.stringify({ TargetFile: '/repo/injected.js' }) }],
          },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: { startedAt: '2026-12-03T01:00:29.000Z', completedAt: '2026-12-03T01:00:33.000Z' },
          plannerResponse: {
            response: '已完成修复并通过全部测试。',
            toolCalls: [],
          },
        },
      ],
      generatorMetadata: [
        mkGen(1, 'g1', 50000, 2, 2, '2026-12-03T01:00:01.000Z'),
        mkGen(2, 'g2', 75000, 2, 2, '2026-12-03T01:00:05.000Z'),
        mkGen(3, 'g3', 78000, 3, 2, '2026-12-03T01:00:09.000Z'),
        mkGen(4, 'g4', 80000, 2, 2, '2026-12-03T01:00:25.000Z'),
        mkGen(5, 'g5', 81000, 2, 2, '2026-12-03T01:00:29.000Z'),
      ],
    },
  };

  const stats = buildConversationStats(raw);
  const turn = stats.turns[0];

  assert.deepEqual(
    turn.phases.map(p => `${p.kind}:${p.count}`),
    ['explore:1', 'edit:1', 'verify:1', 'edit:1', 'reply:1']
  );
  assert.equal(turn.steps[0].actionLabel, '查看侧边栏样式');
  assert.equal(turn.steps[2].actionLabel, '运行单元测试验证');
  assert.equal(turn.steps[1].contextDelta, 25000);
  assert.equal(turn.steps[1].contextSpike, true);
  assert.equal(turn.steps[2].isSlowest, true);
  assert.equal(turn.touchedFiles.length, 1);
  assert.equal(turn.touchedFiles[0].name, 'injected.js');
  assert.equal(turn.touchedFiles[0].reads, 1);
  assert.equal(turn.touchedFiles[0].edits, 2);
  const tagKinds = turn.tags.map(t => t.kind);
  assert.ok(tagKinds.includes('loop'));
  assert.ok(tagKinds.includes('ctx-spike'));
});

test('classifyBashCommand distinguishes readonly explore, verify, git mutate, file mutate, and exec', () => {
  assert.equal(classifyBashCommand('git status -s && ls -la'), 'explore');
  assert.equal(classifyBashCommand('git -C /repo log -n 5 --oneline | head -n 3'), 'explore');
  assert.equal(classifyBashCommand('rg "foo" src/'), 'explore');
  assert.equal(classifyBashCommand('sed -n "1,20p" app.js'), 'explore');
  assert.equal(classifyBashCommand('sed -i "" "s/a/b/" app.js'), 'edit');
  assert.equal(classifyBashCommand('mv hover-model-picker custom-agy'), 'edit');
  assert.equal(classifyBashCommand('export PATH="/opt/homebrew/bin:$PATH" && node --check a.mjs && node --test'), 'verify');
  assert.equal(classifyBashCommand('npm run lint'), 'verify');
  assert.equal(classifyBashCommand('git add -A && git commit -m "feat"'), 'git');
  assert.equal(classifyBashCommand('node --check a.mjs && git commit -m "ok"'), 'git');
  assert.equal(classifyBashCommand('npm install lodash'), 'exec');
});

test('buildConversationStats and sumUsageRowsCostUsd compute session costUsd for priced models and null for unpriced', () => {
  const raw = {
    status: 'CASCADE_RUN_STATUS_IDLE',
    trajectory: {
      cascadeId: 'cost-1',
      steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: '2026-12-08T10:00:00.000Z' }, userInput: { items: [{ text: 'hi' }] } },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { createdAt: '2026-12-08T10:00:01.000Z' }, plannerResponse: { response: 'ok' } },
      ],
      generatorMetadata: [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 4 Hydrogen (Medium)',
            chatStartMetadata: { createdAt: '2026-12-08T10:00:00.000Z' },
            timeToFirstToken: '1s',
            streamingDuration: '1s',
            usage: {
              responseId: 'resp-cost-1',
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              inputTokens: 100000,
              cacheReadTokens: 1000000,
              cacheWriteTokens: 0,
              outputTokens: 10000,
            },
          },
        },
      ],
    },
  };

  const stats = buildConversationStats(raw);
  assert.equal(stats.summary.costUsd, 0.3);

  assert.equal(
    sumUsageRowsCostUsd([{ at: Date.parse('2026-12-08T10:00:00.000Z'), model: 'Unknown-Model-X', uncached: 1000, cacheRead: 0, cacheWrite: 0, output: 500 }]),
    null
  );
});

test('pricing matches unversioned Gemini codename display names and falls back to responseModel', () => {
  const at = Date.parse('2026-12-20T07:00:00.000Z');
  // Gemini Neon (Medium): $3/1M uncached, $0.15/1M cacheRead, $15/1M output
  // 100k * 3 + 1M * 0.15 + 10k * 15 = 0.3 + 0.15 + 0.15 = 0.6
  assert.equal(
    sumUsageRowsCostUsd([
      { at, model: 'Gemini Neon (Medium)', uncached: 100000, cacheRead: 1000000, cacheWrite: 0, output: 10000 },
    ]),
    0.6
  );

  // Gemini Carbon (High) after 2026-12-01: $4/1M uncached, $0.2/1M cacheRead, $20/1M output
  // 100k * 4 + 1M * 0.2 + 10k * 20 = 0.4 + 0.2 + 0.2 = 0.8
  assert.equal(
    sumUsageRowsCostUsd([
      { at, model: 'Gemini Carbon (High)', uncached: 100000, cacheRead: 1000000, cacheWrite: 0, output: 10000 },
    ]),
    0.8
  );

  // Gemini Helium (Medium): $1.5/1M uncached, $0.075/1M cacheRead, $7.5/1M output
  // 100k * 1.5 + 1M * 0.075 + 10k * 7.5 = 0.15 + 0.075 + 0.075 = 0.3
  assert.equal(
    sumUsageRowsCostUsd([
      { at, model: 'Gemini Helium (Medium)', uncached: 100000, cacheRead: 1000000, cacheWrite: 0, output: 10000 },
    ]),
    0.3
  );

  // Fallback to responseModel when display name is renamed to an unknown label
  const raw = {
    status: 'CASCADE_RUN_STATUS_IDLE',
    trajectory: {
      cascadeId: 'cost-fallback-1',
      steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: '2026-12-20T07:00:00.000Z' }, userInput: { items: [{ text: 'hi' }] } },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { createdAt: '2026-12-20T07:00:01.000Z' }, plannerResponse: { response: 'ok' } },
      ],
      generatorMetadata: [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini Future Alias (Medium)',
            responseModel: 'gemini-4-neon',
            chatStartMetadata: { createdAt: '2026-12-20T07:00:00.000Z' },
            timeToFirstToken: '1s',
            streamingDuration: '1s',
            usage: {
              responseId: 'resp-cost-fallback-1',
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              inputTokens: 100000,
              cacheReadTokens: 1000000,
              cacheWriteTokens: 0,
              outputTokens: 10000,
            },
          },
        },
      ],
    },
  };
  const stats = buildConversationStats(raw);
  assert.equal(stats.summary.costUsd, 0.6);
});


