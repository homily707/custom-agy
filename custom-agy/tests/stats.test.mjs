import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrajectoryJson } from '../sidecars/picker/vendor/trajectory-json.mjs';
import { buildConversationStats } from '../sidecars/picker/stats.mjs';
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
