// Fork-exclusive MCP Apps (SEP-1865) host integration.
// Extracted from scripts/external-agent-mcp.mjs to keep upstream merge surface minimal.

import { MCP_APP_CARD_HTML, MCP_APP_CARD_URI, MCP_APP_MIME_TYPE } from '../mcp-app-card.mjs';
import { resolveMcpCardEnv } from '../mcp-app-kit.mjs';
import { buildMcpCardSpec } from '../mcp-app-spec.mjs';

const UI_CARD_TOOLS = new Set([
  'external_list_workers',
  'external_ask',
  'external_worker_run',
  'external_wait_workers',
  'external_stop_worker',
  'external_steer_worker',
  'external_worktree_action'
]);

function extractBoundedCardChildren(diskSession) {
  const rawList = Array.isArray(diskSession?.childAgents) ? diskSession.childAgents : [];
  if (!rawList.length) return [];
  const parentStatus = String(diskSession?.status || '');
  const parentRunning = parentStatus === 'running' || parentStatus === 'starting';
  const isActiveChild = c => c && ['running', 'starting', 'needs_input'].includes(String(c.status || ''));
  const selected = rawList.length <= 16
    ? rawList
    : [
        ...rawList.filter(c => !isActiveChild(c)),
        ...rawList.filter(isActiveChild)
      ].slice(-16);
  const out = [];
  for (const c of selected) {
    if (!c || typeof c !== 'object') continue;
    const cid = String(c.childId || c.threadId || c.id || '').trim();
    if (!cid) continue;
    let activeTool = '';
    const rawStatus = String(c.status || 'running');
    const effectiveStatus = (!parentRunning && ['running', 'starting', 'needs_input'].includes(rawStatus))
      ? (parentStatus === 'completed' ? 'completed' : (parentStatus || 'aborted'))
      : rawStatus;
    if (parentRunning && Array.isArray(c.steps) && c.steps.length > 0) {
      const lastStep = c.steps[c.steps.length - 1];
      const calls = Array.isArray(lastStep?.toolCalls) ? lastStep.toolCalls : [];
      const runningCall = [...calls].reverse().find(tc => tc?.status === 'running');
      if (runningCall?.name) activeTool = String(runningCall.name).slice(0, 48);
    }
    out.push({
      childId: cid,
      ...(typeof c.nickname === 'string' && c.nickname.trim() ? { nickname: c.nickname.trim().slice(0, 64) } : {}),
      ...(typeof c.role === 'string' && c.role.trim() ? { role: c.role.trim().slice(0, 64) } : {}),
      ...(typeof c.model === 'string' && c.model.trim() ? { model: c.model.trim().slice(0, 80) } : {}),
      status: effectiveStatus,
      ...(activeTool ? { currentTool: activeTool } : {})
    });
  }
  return out;
}

function withBoundedCardChildren(basePayload, diskSession) {
  const children = extractBoundedCardChildren(diskSession);
  if (!children.length) return basePayload;
  return { ...basePayload, childAgents: children };
}

export function createMcpAppHost({
  dataDir,
  env,
  backgroundJobs,
  readLiveWorker,
  readDiskDetail,
  isBackgroundJobSuperseded,
  attachRunId,
  buildStillRunningPayload,
  normalizeDiskSessionResult,
  normalizeSafeSessionId,
  normalizeConversationId,
  withPendingQuestion
}) {
  let clientSupportsUi = false;

  function handleUiGetWorkerSnapshot(args) {
    const sid = normalizeSafeSessionId(args?.sessionId || '');
    if (!sid) {
      return { ok: false, code: 'invalid-session-id', error: 'Invalid sessionId' };
    }
    const callerConv = normalizeConversationId(env?.ANTIGRAVITY_CONVERSATION_ID || '');
    const live = readLiveWorker(sid);
    let job = backgroundJobs.get(sid) || null;
    const isLiveActive = Boolean(live && (live.status === 'running' || live.status === 'starting'));
    let raw = null;
    let disk = null;
    let ownerCandidate = '';

    if (job?.done) {
      disk = readDiskDetail(sid);
      if (isBackgroundJobSuperseded(sid, job, live, disk)) {
        backgroundJobs.delete(sid);
        job = null;
      }
    }

    if (job?.done && job.result && typeof job.result === 'object') {
      raw = attachRunId(job.result, job.runId);
      ownerCandidate = normalizeConversationId(raw.parentConversationId || job.parentConversationId || '');
    } else if ((job && !job.done) || isLiveActive) {
      raw = buildStillRunningPayload(sid, live, job, null);
      ownerCandidate = normalizeConversationId(live?.parentConversationId || job?.parentConversationId || '');
    } else {
      if (!disk) disk = readDiskDetail(sid, live);
      if (disk || live) {
        raw = normalizeDiskSessionResult(sid, disk, live);
        ownerCandidate = normalizeConversationId(raw.parentConversationId || '');
      }
    }

    if (!raw) {
      return { ok: false, code: 'session-not-found', error: `Session not found: ${sid}` };
    }
    if (callerConv && ownerCandidate && ownerCandidate !== callerConv) {
      return { ok: false, code: 'session-not-found', error: `Session not found: ${sid}` };
    }

    if (!disk) disk = readDiskDetail(sid, live);
    // Keep snapshot payloads bounded to card telemetry (omit full model prose).
    const bounded = withBoundedCardChildren({ ...raw }, disk);
    delete bounded.text;
    delete bounded.finalText;
    delete bounded.pendingQuestion;
    if (live && callerConv && ownerCandidate === callerConv) {
      return withPendingQuestion(bounded, live, callerConv);
    }
    return bounded;
  }

  return {
    negotiateInitialize(params) {
      clientSupportsUi = Boolean(params?.capabilities?.extensions?.['io.modelcontextprotocol/ui']);
      return clientSupportsUi ? { resources: {} } : {};
    },
    isUiTool(name) {
      return clientSupportsUi && name === 'ui_get_worker_snapshot';
    },
    handleUiTool(name, args) {
      if (name === 'ui_get_worker_snapshot') return handleUiGetWorkerSnapshot(args);
      return { ok: false, code: 'unknown-tool', error: `Unknown tool: ${name}` };
    },
    decorateToolResult(name, args, payload) {
      const serialized = JSON.stringify(payload, null, 2);
      if (!clientSupportsUi || !payload || typeof payload !== 'object') {
        return {
          isError: payload?.ok === false,
          content: [{ type: 'text', text: serialized }]
        };
      }
      return resolveMcpCardEnv({ dataDir }).then(cardEnv => {
        const cardPayload = (cardEnv && name === 'external_worker_run' && payload.sessionId && !Array.isArray(payload.childAgents))
          ? withBoundedCardChildren(payload, readDiskDetail(payload.sessionId))
          : payload;
        const cardSpec = cardEnv
          ? buildMcpCardSpec({ toolName: name, args, payload: cardPayload, locale: cardEnv.locale, ui: cardEnv.ui })
          : null;
        return {
          isError: payload?.ok === false,
          content: [{ type: 'text', text: serialized }],
          ...(cardSpec ? { structuredContent: { ...payload, _cardView: cardSpec.view, _cardSpec: cardSpec } } : {})
        };
      });
    },
    decorateToolsList(baseTools) {
      if (!clientSupportsUi) return baseTools;
      const uiTools = baseTools.map(tool => (
        UI_CARD_TOOLS.has(tool.name)
          ? { ...tool, _meta: { ui: { resourceUri: MCP_APP_CARD_URI } } }
          : tool
      ));
      uiTools.push({
        name: 'ui_get_worker_snapshot',
        description: 'Internal read-only MCP App helper to fetch bounded telemetry for an external worker status card.',
        _meta: { ui: { visibility: ['app'] } },
        inputSchema: {
          type: 'object',
          properties: { sessionId: { type: 'string' } },
          required: ['sessionId'],
          additionalProperties: false
        }
      });
      return uiTools;
    },
    handleResourceMethod(method, params, sendResult, sendError, id) {
      if (method === 'resources/list') {
        if (!clientSupportsUi) {
          sendResult(id, { resources: [] });
          return true;
        }
        sendResult(id, {
          resources: [{
            uri: MCP_APP_CARD_URI,
            name: 'External Worker Status Card',
            mimeType: MCP_APP_MIME_TYPE,
            _meta: { ui: { prefersBorder: false } }
          }]
        });
        return true;
      }
      if (method === 'resources/read') {
        if (!clientSupportsUi) {
          sendError(id, -32601, 'MCP Apps UI extension not negotiated');
          return true;
        }
        const uri = typeof params?.uri === 'string' ? params.uri.trim() : '';
        if (uri !== MCP_APP_CARD_URI) {
          sendError(id, -32602, `Unknown resource URI: ${uri}`);
          return true;
        }
        sendResult(id, {
          contents: [{
            uri: MCP_APP_CARD_URI,
            mimeType: MCP_APP_MIME_TYPE,
            text: MCP_APP_CARD_HTML,
            _meta: { ui: { prefersBorder: false } }
          }]
        });
        return true;
      }
      return false;
    }
  };
}
