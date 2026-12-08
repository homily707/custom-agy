import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatTrajectoryForSummary,
  SessionSummaryManager,
  SUMMARY_SYSTEM_PROMPT,
} from '../sidecars/picker/summary-generator.mjs';

test('formatTrajectoryForSummary captures user prompts, assistant replies, tool calls, and outputs', () => {
  const steps = [
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      userInput: { text: 'Fix the failing test in auth.js' },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      plannerResponse: {
        response: 'I will inspect auth.js and run the test suite.',
        toolCalls: [
          { name: 'view_file', argumentsJson: '{"AbsolutePath":"/repo/auth.js"}' },
        ],
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_ERROR',
      runCommand: {
        commandLine: 'npm test',
        output: 'FAIL auth.test.js\nExpected 200, got 401',
      },
    },
  ];

  const out = formatTrajectoryForSummary(steps);
  assert.equal(out.stepCount, 3);
  assert.equal(out.truncated, false);
  assert.match(out.text, /Fix the failing test in auth\.js/);
  assert.match(out.text, /view_file/);
  assert.match(out.text, /npm test/);
  assert.match(out.text, /Expected 200, got 401/);
});

test('formatTrajectoryForSummary truncates oversized trajectories while preserving user prompts', () => {
  const bigOutput = 'x'.repeat(1500);
  const steps = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'First user goal' } },
    ...Array.from({ length: 20 }, (_, i) => ({
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      runCommand: { commandLine: `cmd-${i}`, output: bigOutput },
    })),
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'Latest user instruction' } },
  ];

  const out = formatTrajectoryForSummary(steps, { maxTotalChars: 4000 });
  assert.equal(out.truncated, true);
  assert.ok(out.charCount <= 4000);
  assert.match(out.text, /First user goal/);
  assert.match(out.text, /Latest user instruction/);
});

test('SessionSummaryManager reuses shared provider config even when sessionTitle.enabled is false and overwrites persisted summary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'custom-agy-sum-'));
  const configPath = join(dir, 'custom-agy.json');
  const statePath = join(dir, 'summaries.json');

  writeFileSync(
    configPath,
    JSON.stringify({
      sessionTitle: {
        enabled: false,
        provider: 'openai',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKey: 'secret-key',
        model: 'group/deepseek',
      },
    }),
  );

  let callCount = 0;
  let capturedBody = null;
  const mockClient = {
    async trajectory() {
      return {
        trajectory: {
          steps: [
            { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'Summarize this session' } },
            { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'Done.' } },
          ],
        },
      };
    },
  };
  const mockFetch = async (_url, opts) => {
    callCount++;
    capturedBody = JSON.parse(opts.body);
    return {
      ok: true,
      async json() {
        return {
          choices: [{ message: { content: `Summary v${callCount}` } }],
        };
      },
    };
  };

  const convId = '11111111-2222-3333-4444-555555555555';
  const mgr = new SessionSummaryManager({
    client: mockClient,
    configPath,
    statePath,
    fetchImpl: mockFetch,
    now: () => 1700000000000 + callCount,
  });

  try {
    const initial = await mgr.getSummary(convId);
    assert.equal(initial.record, null);

    const first = await mgr.generateSummary(convId);
    assert.equal(first.ok, true);
    assert.equal(first.record.summary, 'Summary v1');
    assert.equal(capturedBody.messages[0].content, SUMMARY_SYSTEM_PROMPT);

    const second = await mgr.generateSummary(convId);
    assert.equal(second.record.summary, 'Summary v2');

    // Reload from disk to verify persistence & overwrite
    const mgr2 = new SessionSummaryManager({ client: mockClient, configPath, statePath, fetchImpl: mockFetch });
    const persisted = await mgr2.getSummary(convId);
    assert.equal(persisted.record?.summary, 'Summary v2');
    assert.equal(persisted.record?.model, 'group/deepseek');
  } finally {
    mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
