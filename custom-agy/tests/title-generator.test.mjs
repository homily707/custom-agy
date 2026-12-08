import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractAllUserPrompts,
  formatPromptsForTitle,
  maskApiKey,
  normalizeTitle,
  SessionTitleManager,
} from '../sidecars/picker/title-generator.mjs';

test('extractAllUserPrompts collects text across text, userResponse, and items', () => {
  const prompts = extractAllUserPrompts([
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: '  hello   world ' }, metadata: { createdAt: '2026-12-06T10:00:00Z' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'ignored' } },
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'follow up' } },
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'part1' }, { text: 'part2' }] } },
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: '   ' } },
  ]);

  assert.deepEqual(
    prompts.map(p => p.text),
    ['hello world', 'follow up', 'part1 part2']
  );
  assert.equal(prompts[0].at, Date.parse('2026-12-06T10:00:00Z'));
});

test('formatPromptsForTitle keeps first prompt plus most recent tail within limits', () => {
  const prompts = [
    { text: 'initial goal' },
    { text: 'second' },
    { text: 'third' },
    { text: 'fourth' },
    { text: 'fifth' },
  ];
  const formatted = formatPromptsForTitle(prompts, { maxPrompts: 3, maxPromptChars: 20, maxTotalPromptChars: 500 });
  assert.equal(formatted, '1. initial goal\n2. fourth\n3. fifth');
});

test('normalizeTitle strips wrappers, control chars, and truncates on UTF-8 boundaries', () => {
  assert.equal(normalizeTitle('Title: "\x1b[31mFix auth bug\x1b[0m"'), 'Fix auth bug');
  assert.equal(normalizeTitle('标题：实现会话标题生成器'), '实现会话标题生成器');
  const truncated = normalizeTitle('实现会话标题生成器', 12);
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= 12);
  assert.equal(truncated, '实现会话');
});

test('SessionTitleManager generates, supersedes on new prompt, and respects manual rename', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'custom-agy-title-'));
  const configPath = join(dir, 'custom-agy.json');
  const statePath = join(dir, 'titles.json');
  const convId = '11111111-1111-1111-1111-111111111111';
  const oldConvId = '22222222-2222-2222-2222-222222222222';

  try {
    await writeFile(configPath, JSON.stringify({
      sessionTitle: {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'test-key',
        model: 'test-model',
        debounceMs: 10,
      },
    }), 'utf8');

    const titles = new Map();
    const updates = [];
    const mockClient = {
      async callConversation(method, body) {
        if (method === 'GetConversation') {
          return { id: body.conversationId, annotations: { title: titles.get(body.conversationId) || '' } };
        }
        if (method === 'UpdateConversation') {
          titles.set(body.conversationId, body.annotations.title);
          updates.push({ id: body.conversationId, title: body.annotations.title });
          return { id: body.conversationId, annotations: { title: body.annotations.title } };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
    };

    let fetchCalls = 0;
    const mockFetch = async (_url, opts) => {
      fetchCalls++;
      const payload = JSON.parse(opts.body);
      const userMsg = payload.messages[1].content;
      const title = userMsg.includes('2. add tests') ? 'Custom AGY Title + Tests' : 'Custom AGY Title';
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: title } }] };
        },
      };
    };

    let nowMs = Date.parse('2026-12-06T12:00:00Z');
    const manager = new SessionTitleManager({
      client: mockClient,
      configPath,
      statePath,
      fetchImpl: mockFetch,
      now: () => nowMs,
    });

    // Historical conversation (>2 min old with >1 prompts) should not be backfilled automatically.
    await manager.onTrajectory(oldConvId, {
      trajectory: {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'old 1' }, metadata: { createdAt: '2026-12-01T00:00:00Z' } },
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'old 2' }, metadata: { createdAt: '2026-12-01T00:01:00Z' } },
        ],
      },
    });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(fetchCalls, 0);

    // Active conversation: first prompt generates title.
    await manager.onTrajectory(convId, {
      trajectory: {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'implement title' }, metadata: { createdAt: '2026-12-06T11:59:50Z' } },
        ],
      },
    });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(titles.get(convId), 'Custom AGY Title');
    assert.equal(updates.length, 1);

    // Second prompt updates title using all prompts.
    nowMs += 5000;
    await manager.onTrajectory(convId, {
      trajectory: {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'implement title' }, metadata: { createdAt: '2026-12-06T11:59:50Z' } },
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'add tests' }, metadata: { createdAt: '2026-12-06T12:00:04Z' } },
        ],
      },
    });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(titles.get(convId), 'Custom AGY Title + Tests');
    assert.equal(updates.length, 2);

    // User manually renames conversation: subsequent prompt must NOT overwrite it.
    titles.set(convId, 'User Pinned Title');
    nowMs += 5000;
    await manager.onTrajectory(convId, {
      trajectory: {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'implement title' }, metadata: { createdAt: '2026-12-06T11:59:50Z' } },
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'add tests' }, metadata: { createdAt: '2026-12-06T12:00:04Z' } },
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'polish readme' }, metadata: { createdAt: '2026-12-06T12:00:09Z' } },
        ],
      },
    });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(titles.get(convId), 'User Pinned Title');
    assert.equal(updates.length, 2);

    manager.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('SessionTitleManager overwrites built-in initial title and recovers falsely pinned state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'custom-agy-builtin-title-'));
  const configPath = join(dir, 'custom-agy.json');
  const statePath = join(dir, 'titles.json');
  const convId = '44444444-4444-4444-4444-444444444444';
  const legacyPinnedConvId = '55555555-5555-5555-5555-555555555555';

  try {
    await writeFile(
      configPath,
      JSON.stringify({
        sessionTitle: {
          enabled: true,
          provider: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'test-key',
          model: 'deepseek-chat',
          debounceMs: 10,
        },
      }),
      'utf8',
    );
    await writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        sessions: {
          [legacyPinnedConvId]: {
            lastPromptCount: 1,
            lastPromptHash: 'old-hash',
            lastGeneratedTitle: '',
            pinned: true,
            updatedAt: 1000,
          },
        },
      }),
      'utf8',
    );

    const titles = new Map([
      [convId, 'Built-in Auto Title'],
      [legacyPinnedConvId, 'Built-in Auto Title 2'],
    ]);
    const mockClient = {
      async callConversation(method, body) {
        if (method === 'GetConversation') {
          return { id: body.conversationId, annotations: { title: titles.get(body.conversationId) || '' } };
        }
        if (method === 'UpdateConversation') {
          titles.set(body.conversationId, body.annotations.title);
          return { id: body.conversationId, annotations: { title: body.annotations.title } };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
    };

    let nowMs = Date.parse('2026-12-06T12:00:00Z');
    const mockFetch = async (_url, init) => {
      const payload = JSON.parse(init.body);
      const userMsg = payload.messages[1].content;
      const title = userMsg.includes('legacy follow-up') ? 'Recovered Title' : 'Custom AGY Title';
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: title } }] };
        },
      };
    };

    const manager = new SessionTitleManager({
      client: mockClient,
      configPath,
      statePath,
      fetchImpl: mockFetch,
      now: () => nowMs,
    });

    // New session already has a built-in title before first generation: should overwrite it.
    await manager.onTrajectory(convId, {
      trajectory: {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'first prompt' }, metadata: { createdAt: '2026-12-06T11:59:50Z' } },
        ],
      },
    });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(titles.get(convId), 'Custom AGY Title');

    // Legacy falsely-pinned session (pinned: true with empty lastGeneratedTitle) recovers on next prompt.
    await manager.onTrajectory(legacyPinnedConvId, {
      trajectory: {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'initial' }, metadata: { createdAt: '2026-12-06T11:59:50Z' } },
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'legacy follow-up' }, metadata: { createdAt: '2026-12-06T11:59:55Z' } },
        ],
      },
    });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(titles.get(legacyPinnedConvId), 'Recovered Title');

    manager.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('SessionTitleManager getPublicConfig, saveConfig, and regenerateTitle preserve secrets and existing fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'custom-agy-cfg-'));
  const configPath = join(dir, 'custom-agy.json');
  const statePath = join(dir, 'titles.json');
  const convId = '33333333-3333-3333-3333-333333333333';

  try {
    await writeFile(configPath, JSON.stringify({ unrelatedSetting: 42 }), 'utf8');

    const titles = new Map([[convId, 'User Pinned Title']]);
    const mockClient = {
      async trajectory() {
        return {
          trajectory: {
            steps: [
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'build ui settings' } },
            ],
          },
        };
      },
      async callConversation(method, body) {
        if (method === 'UpdateConversation') {
          titles.set(body.conversationId, body.annotations.title);
          return { id: body.conversationId, annotations: { title: body.annotations.title } };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
    };

    const mockFetch = async () => ({
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'UI Settings Title' } }] };
      },
    });

    const manager = new SessionTitleManager({
      client: mockClient,
      configPath,
      statePath,
      fetchImpl: mockFetch,
    });

    const saved = await manager.saveConfig({
      enabled: true,
      provider: 'openai',
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'sk-1234567890abcdef',
      model: 'deepseek-chat',
    });
    assert.equal(saved.sessionTitle.hasApiKey, true);
    assert.equal(saved.sessionTitle.apiKeyMasked, maskApiKey('sk-1234567890abcdef'));
    assert.equal('apiKey' in saved.sessionTitle, false);

    // Saving without apiKey keeps existing apiKey and unrelated fields intact.
    await manager.saveConfig({ model: 'deepseek-reasoner' });
    const rawOnDisk = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(rawOnDisk.unrelatedSetting, 42);
    assert.equal(rawOnDisk.sessionTitle.apiKey, 'sk-1234567890abcdef');
    assert.equal(rawOnDisk.sessionTitle.model, 'deepseek-reasoner');

    // Manual regenerate overrides previous title and returns updated title.
    const regen = await manager.regenerateTitle(convId);
    assert.equal(regen.ok, true);
    assert.equal(regen.title, 'UI Settings Title');
    assert.equal(titles.get(convId), 'UI Settings Title');

    // Clearing apiKey removes it from disk and public status.
    const cleared = await manager.saveConfig({ clearApiKey: true });
    assert.equal(cleared.sessionTitle.hasApiKey, false);
    assert.equal(cleared.sessionTitle.apiKeyMasked, '');

    manager.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
