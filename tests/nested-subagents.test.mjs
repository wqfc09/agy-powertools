import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, clean: () => rmSync(dir, { recursive: true, force: true }) };
}
import {
  SUBAGENT_ADAPTER_FILENAME,
  validateSubagentAdapterManifest
} from '../lib/companion-mods.mjs';
import {
  clearCompanionAdapterCaches,
  runCompanionAdapterExec
} from '../lib/companion-adapter-bridge.mjs';
import { createExternalAgentService } from '../lib/external-agent.mjs';

test('Subagent Adapter manifest parses optional capabilities.nestedAgents with false default', () => {
  const { dir, clean } = makeTempDir('nested-manifest-');
  try {
    const realDir = realpathSync(dir);
    writeFileSync(join(realDir, 'adapter.mjs'), 'export {};\n', 'utf8');

    const v1 = validateSubagentAdapterManifest({
      schemaVersion: 1,
      id: 'plain-mod',
      displayName: 'Plain Mod',
      runtime: 'node',
      entry: 'adapter.mjs',
      capabilities: { streaming: true, resume: true, permissions: ['read-only'] }
    }, { realModRoot: realDir });
    assert.equal(v1.ok, true);
    assert.equal(v1.adapter.capabilities.nestedAgents, false);

    const nested = validateSubagentAdapterManifest({
      schemaVersion: 1,
      id: 'nested-mod',
      displayName: 'Nested Mod',
      runtime: 'node',
      entry: 'adapter.mjs',
      capabilities: { streaming: true, resume: true, nestedAgents: true, permissions: ['read-only'] }
    }, { realModRoot: realDir });
    assert.equal(nested.ok, true);
    assert.equal(nested.adapter.capabilities.nestedAgents, true);
  } finally {
    clean();
  }
});

test('nested subagent protocol isolates child steps, usage, touchedFiles, coalesces thinking, and converges orphans', async () => {
  const { dir, clean } = makeTempDir('nested-bridge-');
  try {
    const realDir = realpathSync(dir);
    const entryPath = join(realDir, 'adapter.mjs');
    writeFileSync(entryPath, `
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { raw += d; });
process.stdin.on('end', () => {
  const req = JSON.parse(raw || '{}');
  if (req.nestedAgents !== true) {
    emit({ type: 'error', message: 'missing nestedAgents handshake' });
    process.exit(1);
  }
  emit({ type: 'init', sessionId: 'root_thr_1', model: 'gpt-6.2-sol' });
  emit({ type: 'thinking', text: 'root ' });
  emit({ type: 'thinking', text: 'plan' });
  emit({ type: 'usage', inputTokens: 1000, outputTokens: 100, cachedInputTokens: 200, totalTokens: 1100, contextWindow: 570000 });

  emit({ type: 'child_agent', childId: 'child_1', nickname: 'Hooke', role: 'explorer', path: '/root/a', model: 'gpt-6-luna', reasoningEffort: 'low', status: 'running', prompt: 'Check auth' });
  emit({ type: 'thinking', childId: 'child_1', text: 'child ' });
  emit({ type: 'thinking', childId: 'child_1', text: 'thought' });
  emit({ type: 'tool_start', childId: 'child_1', id: 'ct1', name: 'edit_file', path: 'src/child.js' });
  emit({ type: 'tool_end', childId: 'child_1', id: 'ct1', name: 'edit_file', ok: true, path: 'src/child.js', added: 5, removed: 1 });
  emit({ type: 'usage', childId: 'child_1', inputTokens: 5000, outputTokens: 250, cachedInputTokens: 2000, totalTokens: 5250, contextWindow: 380000 });
  emit({ type: 'delta', childId: 'child_1', text: 'Child 1 result' });
  emit({ type: 'child_agent', childId: 'child_1', status: 'completed', summary: 'Auth checked', durationMs: 3200 });

  // Second child stays running when root finishes -> must converge cleanly.
  emit({ type: 'child_agent', childId: 'child_2', role: 'verifier', status: 'running' });

  emit({ type: 'done', sessionId: 'root_thr_1', model: 'gpt-6.2-sol', text: 'Root final answer' });
  process.exit(0);
});
`, 'utf8');

    const res = await runCompanionAdapterExec({
      adapter: {
        id: 'nested-demo',
        modId: 'agy-powertools-mods-nested-demo',
        entryPath,
        capabilities: { streaming: true, resume: true, nestedAgents: true, permissions: ['read-only'] }
      },
      prompt: 'Inspect repo',
      cwd: realDir,
      permission: 'read-only',
      permissionCeiling: 'read-only',
      model: 'gpt-6.2-sol'
    });

    // Root stats stay strictly isolated from child stats.
    assert.equal(res.text, 'Root final answer');
    assert.equal(res.usage.totalTokens, 1100);
    assert.equal(res.touchedFiles.length, 0);
    const rootThinking = res.steps.filter(s => typeof s.thinking === 'string');
    assert.equal(rootThinking.length, 1);
    assert.equal(rootThinking[0].thinking, 'root plan');

    assert.equal(Array.isArray(res.childAgents), true);
    assert.equal(res.childAgents.length, 2);

    const c1 = res.childAgents.find(c => c.childId === 'child_1');
    assert.ok(c1);
    assert.equal(c1.nickname, 'Hooke');
    assert.equal(c1.model, 'gpt-6-luna');
    assert.equal(c1.reasoningEffort, 'low');
    assert.equal(c1.status, 'completed');
    assert.equal(c1.usage.totalTokens, 5250);
    assert.equal(c1.contextWindow.maxTokens, 380000);
    assert.equal(c1.touchedFiles.length, 1);
    assert.equal(c1.touchedFiles[0].path, 'src/child.js');
    assert.equal(c1.finalText, 'Child 1 result');
    const c1Thinking = c1.steps.filter(s => typeof s.thinking === 'string');
    assert.equal(c1Thinking.length, 1);
    assert.equal(c1Thinking[0].thinking, 'child thought');

    const c2 = res.childAgents.find(c => c.childId === 'child_2');
    assert.ok(c2);
    assert.equal(c2.status, 'completed');
    assert.equal(c2.model, undefined);
  } finally {
    clean();
  }
});

test('external-agent persists childAgents for drawer detail without leaking them to MCP worker returns', async () => {
  const { dir, clean } = makeTempDir('nested-service-');
  try {
    const realDir = realpathSync(dir);
    const dataDir = join(realDir, 'data');
    const pluginsDir = join(realDir, 'plugins');
    const workspace = join(realDir, 'ws');
    const modDir = join(pluginsDir, 'agy-powertools-mods-nested-demo');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(modDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    writeFileSync(join(modDir, 'plugin.json'), JSON.stringify({
      name: 'agy-powertools-mods-nested-demo',
      version: '0.1.0',
      description: 'Nested subagent fixture'
    }), 'utf8');
    writeFileSync(join(modDir, 'adapter.mjs'), `
const action = process.argv[2];
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { raw += d; });
process.stdin.on('end', () => {
  if (action === 'probe') {
    emit({ available: true, version: '1.0.0', defaultModel: 'root-m', models: [{ model: 'root-m' }] });
    process.exit(0);
  }
  emit({ type: 'init', sessionId: 'root_s1', model: 'root-m' });
  emit({ type: 'child_agent', childId: 'sub_1', role: 'helper', model: 'child-m', status: 'completed', summary: 'Helper done' });
  emit({ type: 'done', sessionId: 'root_s1', model: 'root-m', text: 'All done' });
  process.exit(0);
});
`, 'utf8');
    writeFileSync(join(modDir, SUBAGENT_ADAPTER_FILENAME), JSON.stringify({
      schemaVersion: 1,
      id: 'nested-demo',
      displayName: 'Nested Demo',
      runtime: 'node',
      entry: 'adapter.mjs',
      defaultModel: 'root-m',
      capabilities: {
        streaming: true,
        resume: true,
        nestedAgents: true,
        permissions: ['read-only']
      }
    }), 'utf8');
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'mod:nested-demo::root-m',
      externalPermission: 'read-only',
      trustedCompanionAdapters: ['agy-powertools-mods-nested-demo']
    }), 'utf8');

    clearCompanionAdapterCaches();
    const service = createExternalAgentService({ dataDir, pluginsDir });

    const listed = await service.listWorkers({ includeCompanionCatalog: true, forceCompanionCatalog: true });
    const entry = (listed.companions || []).find(c => c.id === 'nested-demo');
    assert.ok(entry);
    assert.equal(entry.capabilities.nestedAgents, true);

    const runRes = await service.runWorker({
      prompt: 'Run nested task',
      cwd: workspace,
      permission: 'read-only',
      parentConversationId: 'conv_nested_1'
    });
    assert.equal(runRes.status, 'completed');
    assert.equal(runRes.text, 'All done');
    // MCP-facing worker return must NOT leak childAgents.
    assert.equal(Object.hasOwn(runRes, 'childAgents'), false);

    // Drawer session detail DOES include childAgents.
    const detail = service.getSessionDetail({ sessionId: runRes.sessionId });
    assert.equal(Array.isArray(detail?.session?.childAgents), true);
    assert.equal(detail.session.childAgents.length, 1);
    assert.equal(detail.session.childAgents[0].childId, 'sub_1');
    assert.equal(detail.session.childAgents[0].model, 'child-m');
  } finally {
    clearCompanionAdapterCaches();
    clean();
  }
});

test('nested subagent tracker preserves root phase, honors child lastUsage, converges orphan tools, and handles re-activation', async () => {
  const { dir, clean } = makeTempDir('nested-regression-');
  try {
    const realDir = realpathSync(dir);
    const entryPath = join(realDir, 'adapter.mjs');
    writeFileSync(entryPath, `
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { raw += d; });
process.stdin.on('end', () => {
  emit({ type: 'init', sessionId: 'root_thr_2', model: 'gpt-6.2-sol' });
  emit({ type: 'tool_start', id: 'rt1', name: 'subagent' });
  emit({ type: 'child_agent', childId: 'c_react', nickname: 'Alpha', status: 'starting', model: 'gpt-6-luna' });
  emit({ type: 'thinking', childId: 'c_react', text: 'first ' });
  emit({ type: 'thinking', childId: 'c_react', text: 'thought' });
  emit({ type: 'tool_start', childId: 'c_react', id: 't1', name: 'edit_file', path: 'a.js' });
  emit({ type: 'tool_end', childId: 'c_react', id: 't1', name: 'edit_file', ok: true, path: 'a.js', added: 7, removed: 2, summary: 'updated a.js' });
  emit({
    type: 'usage',
    childId: 'c_react',
    inputTokens: 90000,
    outputTokens: 1200,
    cachedInputTokens: 60000,
    totalTokens: 91200,
    lastUsage: { inputTokens: 20000, outputTokens: 300, cachedInputTokens: 15000, totalTokens: 20300 },
    contextWindow: 400000
  });
  emit({ type: 'child_agent', childId: 'c_react', status: 'completed', durationMs: 1200 });
  // Re-activate completed child
  emit({ type: 'child_agent', childId: 'c_react', status: 'running' });
  emit({ type: 'tool_start', childId: 'c_react', id: 't2', name: 'shell' });
  // Leave t2 running when root finishes -> orphan tool and child must converge
  emit({ type: 'tool_end', id: 'rt1', name: 'subagent', ok: true });
  emit({ type: 'done', sessionId: 'root_thr_2', model: 'gpt-6.2-sol', text: 'Root done' });
  process.exit(0);
});
`, 'utf8');

    const phasesDuringChild = [];
    const res = await runCompanionAdapterExec({
      adapter: {
        id: 'nested-reg',
        modId: 'agy-powertools-mods-nested-reg',
        entryPath,
        capabilities: { streaming: true, resume: true, nestedAgents: true, permissions: ['read-only'] }
      },
      prompt: 'Run nested regression',
      cwd: realDir,
      permission: 'read-only',
      permissionCeiling: 'read-only',
      model: 'gpt-6.2-sol',
      onProgress: snap => {
        if (snap.eventType === 'child_agent' || (snap.childAgents?.length && snap.eventType === 'usage')) {
          phasesDuringChild.push(snap.phase);
        }
      }
    });

    // Root was in 'tool' phase during child events; child events must NOT overwrite root phase to 'thinking'.
    assert.ok(phasesDuringChild.length > 0);
    assert.ok(phasesDuringChild.every(p => p === 'tool'), `Expected root phase to stay 'tool', got: ${JSON.stringify(phasesDuringChild)}`);

    const ch = res.childAgents.find(c => c.childId === 'c_react');
    assert.ok(ch);
    // Context window must reflect lastUsage.inputTokens (20000), not cumulative input+output (91200).
    assert.equal(ch.contextWindow.usedTokens, 20000);
    assert.equal(ch.contextWindow.cachedTokens, 15000);
    assert.equal(ch.contextWindow.newInputTokens, 5000);
    assert.equal(ch.contextWindow.cacheHitPercent, 75);
    assert.equal(ch.contextWindow.maxTokens, 400000);
    // Cumulative usage stays intact.
    assert.equal(ch.usage.totalTokens, 91200);
    // Tool diff stats and summary are preserved on child tool step.
    const t1 = ch.steps.flatMap(s => s.toolCalls || []).find(t => t.id === 't1');
    assert.equal(t1.added, 7);
    assert.equal(t1.removed, 2);
    assert.equal(t1.summary, 'updated a.js');
    // Re-activated orphan child and its orphan running tool must both converge cleanly.
    assert.equal(ch.status, 'completed');
    const t2 = ch.steps.flatMap(s => s.toolCalls || []).find(t => t.id === 't2');
    assert.equal(t2.status, 'completed');
    assert.equal(t2.ok, true);
  } finally {
    clean();
  }
});

test('reconcileOrphanRunningSession converges stale active childAgents and running child toolCalls on disk', async () => {
  const { createExternalWorkerStore, writeSessionRecord } = await import('../lib/external-worker-store.mjs');
  const { dir, clean } = makeTempDir('nested-stale-');
  try {
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeSessionRecord(dataDir, 'sub_stale_nested_1', {
      version: 2,
      backend: 'companion',
      sessionId: 'sub_stale_nested_1',
      runId: 'run_dead_1',
      role: 'Parent',
      target: 'mod:agent-direct::codex/gpt-6.2',
      model: 'codex/gpt-6.2',
      status: 'running',
      phase: 'tool',
      startedAt: 1000,
      updatedAt: 5000,
      durationMs: 4000,
      turns: [{ id: 'turn-1', prompt: 'hi', status: 'running', startedAt: 1000, steps: [] }],
      childAgents: [{
        childId: 'child_orphan_1',
        nickname: 'Hooke',
        status: 'running',
        phase: 'tool',
        startedAt: 2000,
        finishedAt: null,
        durationMs: 0,
        steps: [{ index: 1, startedAt: 2500, toolCalls: [{ id: 'tc1', name: 'shell', status: 'running', startedAt: 2500 }] }]
      }]
    });

    const store = createExternalWorkerStore({
      dataDir,
      now: () => 9000,
      isInProcessActive: () => false
    });
    const detail = store.getSessionDetail({ sessionId: 'sub_stale_nested_1' });
    assert.equal(detail.ok, true);
    assert.equal(detail.session.status, 'stale');
    assert.equal(detail.session.childAgents[0].status, 'stale');
    assert.equal(detail.session.childAgents[0].phase, 'stale');
    assert.equal(detail.session.childAgents[0].finishedAt, 9000);
    assert.equal(detail.session.childAgents[0].durationMs, 3000);
    assert.equal(detail.session.childAgents[0].steps[0].toolCalls[0].status, 'failed');
    assert.equal(detail.session.childAgents[0].steps[0].toolCalls[0].ok, false);
  } finally {
    clean();
  }
});
