import { spawn } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearCodexCaches, dispatchCodexExecution } from '../lib/codex-bridge.mjs';
import { createExternalAgentService } from '../lib/external-agent.mjs';
import { createWorkerInputBroker } from '../lib/worker-input-broker.mjs';
import { MCP_APP_CARD_URI, MCP_APP_MIME_TYPE } from '../lib/mcp-app-card.mjs';
import { createExternalAgentMcpServer } from '../scripts/external-agent-mcp.mjs';
import { createOrUpdateBatch, evaluateBatchWakeup } from '../lib/external-wakeup.mjs';

test('worker-input-broker suspends pending question, resolves on reply, and cleans up on timeout', async () => {
  const broker = createWorkerInputBroker();
  const waitPromise = broker.register('codex_ask_1', {
    requestId: 'req_q1',
    kind: 'select',
    prompt: 'Keep local migration?',
    options: ['Keep local', 'Use remote']
  }, { timeoutMs: 5000 });

  assert.equal(broker.getPending('codex_ask_1')?.requestId, 'req_q1');
  const reply = broker.resolveInput('codex_ask_1', 'Keep local');
  assert.equal(reply.ok, true);
  const res = await waitPromise;
  assert.equal(res.ok, true);
  assert.equal(res.answer, 'Keep local');
  assert.equal(broker.getPending('codex_ask_1'), null);

  // Timeout auto-cleans
  const timedOut = await broker.register('codex_ask_2', {
    requestId: 'req_q2',
    prompt: 'Will expire'
  }, { timeoutMs: 40 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, 'input-timeout');
  assert.equal(broker.getPending('codex_ask_2'), null);
});

test('evaluateBatchWakeup treats needs_input as wake-eligible so parent agent is notified immediately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wake-needs-input-'));
  try {
    createOrUpdateBatch({
      dataDir: dir,
      batchId: 'batch_q1',
      members: [{ sessionId: 'codex_q1', runId: 'run_q1' }],
      until: 'all',
      ownerConversationId: 'conv_1',
      ownerVerified: true,
      notifyOnComplete: true
    });
    const evalRes = evaluateBatchWakeup({
      dataDir: dir,
      batchId: 'batch_q1',
      memberStatuses: {
        codex_q1: { sessionId: 'codex_q1', runId: 'run_q1', status: 'needs_input', role: 'Backend' }
      }
    });
    assert.equal(evalRes.shouldDispatch, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('End-to-end bidirectional needs_input: Codex app-server requestUserInput yields needs_input immediately over MCP and resumes on follow-up prompt', async () => {
  clearCodexCaches();
  const dir = mkdtempSync(join(tmpdir(), 'agy-e2e-needs-input-'));
  try {
    const dataDir = join(dir, 'data');
    const ws = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'codex::default',
      externalPermission: 'workspace-write'
    }), 'utf8');

    const fakeCodex = join(dir, 'fake-codex-input.mjs');
    writeFileSync(fakeCodex, `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'codex', version: '0.170.0' } } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'thr_bidir_1', sessionId: 'thr_bidir_1' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn_bidir_1', status: 'inProgress' } } });
    send({
      id: 77,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thr_bidir_1',
        turnId: 'turn_bidir_1',
        autoResolutionMs: 15000,
        questions: [{
          id: 'mig_mode',
          question: 'Choose migration strategy',
          options: [{ label: 'safe-blue-green' }, { label: 'in-place' }]
        }]
      }
    });
  } else if (msg.id === 77) {
    const picked = msg.result?.answers?.mig_mode?.answers?.[0] || 'none';
    send({ method: 'item/completed', params: {
      threadId: 'thr_bidir_1',
      item: { id: 'm1', type: 'agentMessage', text: 'Migration completed with ' + picked }
    }});
    send({ method: 'turn/completed', params: { threadId: 'thr_bidir_1', turn: { status: 'completed' } } });
  }
});
`, 'utf8');
    chmodSync(fakeCodex, 0o755);

    const service = createExternalAgentService({
      dataDir,
      listCodexModelsFn: async () => ({
        available: true,
        path: fakeCodex,
        fromPath: false,
        defaultModel: 'gpt-6.2-sol',
        models: []
      }),
      runCodexExecFn: opts => dispatchCodexExecution({
        ...opts,
        spawnFn: (_bin, args, spawnOpts) => spawn(process.execPath, [fakeCodex, ...args], spawnOpts)
      })
    });

    const mcp = createExternalAgentMcpServer({ service, dataDir });

    // 1. Launch with normal waitMs: yields IMMEDIATELY when Codex asks requestUserInput (does not block 30s)
    const startMs = Date.now();
    const firstCall = await mcp.handleToolCall({
      name: 'external_worker_run',
      arguments: { prompt: 'Run DB migration', cwd: ws, waitMs: 30_000 }
    });
    const firstPayload = JSON.parse(firstCall.content[0].text);
    assert.equal(firstPayload.ok, true);
    assert.equal(firstPayload.status, 'needs_input');
    assert.equal(firstPayload.stillRunning, true);
    assert.ok(Date.now() - startMs < 5000, 'should yield immediately on needs_input rather than waiting full waitMs');
    assert.equal(firstPayload.liveSnapshot?.pendingInput?.prompt, 'Choose migration strategy');
    assert.deepEqual(firstPayload.liveSnapshot?.pendingInput?.options, ['safe-blue-green', 'in-place']);

    // 2. Reply via external_worker_run({ sessionId, prompt }) -> broker delivers answer to live app-server -> turn completes
    const secondCall = await mcp.handleToolCall({
      name: 'external_worker_run',
      arguments: { sessionId: firstPayload.sessionId, prompt: 'safe-blue-green', cwd: ws, waitMs: 10_000 }
    });
    const secondPayload = JSON.parse(secondCall.content[0].text);
    assert.equal(secondPayload.ok, true);
    assert.equal(secondPayload.status, 'completed');
    assert.equal(secondPayload.text, 'Migration completed with safe-blue-green');

    await mcp.shutdown({ abortActive: false });
  } finally {
    clearCodexCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP server exposes MCP Apps card resource and app-only hidden tools only when client advertises io.modelcontextprotocol/ui', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-apps-'));
  try {
    // 1. Non-UI client: must NOT receive _meta.ui or app-only hidden tools
    const plainResponses = [];
    const plainServer = createExternalAgentMcpServer({
      dataDir: dir,
      writeMessage: msg => plainResponses.push(msg),
      service: {
        listWorkers: async () => ({ ok: true, enabled: true, activeWorkers: [], recentWorkers: [] }),
        getWorkerStatus: () => ({ found: true, worker: { sessionId: 'codex_ui1', status: 'running', phase: 'tool', lastMessage: 'Testing card' } }),
        abortWorker: ({ sessionId }) => ({ ok: true, aborted: true, sessionId })
      }
    });
    await plainServer.dispatchMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {} }
    });
    await plainServer.dispatchMessage({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} });
    const plainList = plainResponses.find(r => r.id === 11);
    const plainRunTool = plainList.result.tools.find(t => t.name === 'external_worker_run');
    assert.equal(plainRunTool._meta, undefined);
    assert.equal(plainList.result.tools.find(t => t.name === 'ui_get_worker_snapshot'), undefined);
    await plainServer.shutdown({ abortActive: false });

    // 2. UI-capable client (Antigravity MCP Apps): exposes card resource and hidden app tools
    const responses = [];
    const server = createExternalAgentMcpServer({
      dataDir: dir,
      writeMessage: msg => responses.push(msg),
      service: {
        listWorkers: async () => ({ ok: true, enabled: true, activeWorkers: [], recentWorkers: [] }),
        getWorkerStatus: () => ({ found: true, worker: { sessionId: 'codex_ui1', status: 'running', phase: 'tool', lastMessage: 'Testing card' } }),
        abortWorker: ({ sessionId }) => ({ ok: true, aborted: true, sessionId })
      }
    });

    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } }
      }
    });
    await server.dispatchMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    await server.dispatchMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} });
    await server.dispatchMessage({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: MCP_APP_CARD_URI } });
    await server.dispatchMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ui_get_worker_snapshot', arguments: { sessionId: 'codex_ui1' } } });

    const initRes = responses.find(r => r.id === 1);
    assert.ok(initRes.result.capabilities.resources);

    const listRes = responses.find(r => r.id === 2);
    const workerTool = listRes.result.tools.find(t => t.name === 'external_worker_run');
    assert.equal(workerTool._meta.ui.resourceUri, MCP_APP_CARD_URI);
    const hiddenSnap = listRes.result.tools.find(t => t.name === 'ui_get_worker_snapshot');
    assert.deepEqual(hiddenSnap._meta.ui.visibility, ['app']);

    const readRes = responses.find(r => r.id === 4);
    assert.equal(readRes.result.contents[0].mimeType, MCP_APP_MIME_TYPE);
    assert.ok(readRes.result.contents[0].text.includes('ui/initialize'));
    assert.ok(readRes.result.contents[0].text.includes('ui_get_worker_snapshot'));

    const snapCall = responses.find(r => r.id === 5);
    const parsed = JSON.parse(snapCall.result.content[0].text);
    assert.equal(parsed.liveSnapshot.lastMessage, 'Testing card');

    await server.shutdown({ abortActive: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
