// Fork-exclusive nested subagent telemetry tracker.
// Extracted from lib/companion-adapter-bridge.mjs to minimize upstream merge surface.

export const COMPANION_MAX_CHILD_AGENTS = 32;
export const COMPANION_MAX_CHILD_STEPS = 80;

const VALID_CHILD_STATUSES = new Set(['starting', 'running', 'needs_input', 'completed', 'failed', 'timeout', 'aborted']);
const ACTIVE_CHILD_STATUSES = new Set(['starting', 'running', 'needs_input']);

export function createNestedAgentsTracker({
  cwd,
  now,
  maxDiagnostic = 4000,
  allowedPhases,
  isValidSessionId,
  isValidModel,
  isValidEffort,
  sanitizeLabel,
  normalizeRelativeWorkspacePath,
  normalizeUsageFields,
  estimateModelContextWindow
}) {
  const childAgents = new Map();
  let nextChildEmitAt = now();

  const appendScopeStep = (targetSteps, step, maxCap = 0) => {
    if (maxCap > 0 && targetSteps.length >= maxCap) return;
    targetSteps.push({ index: targetSteps.length + 1, startedAt: now(), ...step });
  };

  const appendScopeThinking = (targetSteps, thought, maxCap = 0) => {
    const prev = targetSteps[targetSteps.length - 1];
    if (prev && typeof prev.thinking === 'string' && !prev.toolCalls && !prev.text) {
      if (prev.thinking.length < maxDiagnostic) {
        prev.thinking = `${prev.thinking}${thought}`.slice(0, maxDiagnostic);
      }
      return true;
    }
    appendScopeStep(targetSteps, { thinking: thought.slice(0, maxDiagnostic) }, maxCap);
    return false;
  };

  const getOrCreateChild = (rawChildId, ts = now()) => {
    const cid = typeof rawChildId === 'string' ? rawChildId.trim() : '';
    if (!cid || !isValidSessionId(cid)) return null;
    const existing = childAgents.get(cid);
    if (existing) return existing;
    if (childAgents.size >= COMPANION_MAX_CHILD_AGENTS) return null;
    const entry = {
      childId: cid,
      parentChildId: '',
      nickname: '',
      role: '',
      path: '',
      model: '',
      reasoningEffort: '',
      status: 'running',
      phase: 'starting',
      prompt: '',
      summary: '',
      startedAt: ts,
      finishedAt: null,
      durationMs: 0,
      firstOutputAt: null,
      streamedChars: 0,
      runtimeContextWindow: 0,
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
      touched: new Map(),
      tools: new Map(),
      steps: [],
      text: ''
    };
    childAgents.set(cid, entry);
    return entry;
  };

  const handleChildEvent = (type, event, child) => {
    const ts = now();
    if (isValidModel(event.model) && event.model !== 'default') {
      child.model = event.model.trim();
    }
    const cwCandidate = Number(event.contextWindow);
    if (Number.isFinite(cwCandidate) && cwCandidate >= 1024 && cwCandidate <= 100_000_000) {
      child.runtimeContextWindow = Math.floor(cwCandidate);
    }

    if (type === 'child_agent') {
      if (typeof event.parentChildId === 'string' && isValidSessionId(event.parentChildId.trim())) {
        child.parentChildId = event.parentChildId.trim();
      }
      const nick = sanitizeLabel(event.nickname || '', 80);
      if (nick) child.nickname = nick;
      const roleLabel = sanitizeLabel(event.role || '', 80);
      if (roleLabel) child.role = roleLabel;
      const agentPath = sanitizeLabel(event.path || '', 120);
      if (agentPath) child.path = agentPath;
      if (typeof event.reasoningEffort === 'string' && isValidEffort(event.reasoningEffort)) {
        child.reasoningEffort = event.reasoningEffort.trim();
      }
      const promptSnippet = sanitizeLabel(event.prompt || '', 320);
      if (promptSnippet) child.prompt = promptSnippet;
      const summarySnippet = sanitizeLabel(event.summary || '', 500);
      if (summarySnippet) child.summary = summarySnippet;
      const rawStatus = typeof event.status === 'string' ? event.status.trim().toLowerCase() : '';
      if (VALID_CHILD_STATUSES.has(rawStatus)) {
        child.status = rawStatus;
        if (!ACTIVE_CHILD_STATUSES.has(rawStatus)) {
          child.finishedAt ??= ts;
          child.phase = rawStatus;
        }
      }
      if (typeof event.phase === 'string' && allowedPhases.has(event.phase.trim())) {
        child.phase = event.phase.trim();
      }
      const explicitDur = Number(event.durationMs);
      if (Number.isFinite(explicitDur) && explicitDur >= 0) {
        child.durationMs = Math.floor(explicitDur);
      }
      if (event.usage && typeof event.usage === 'object') {
        child.usage = normalizeUsageFields(event.usage);
      }
      return true;
    }

    if (type === 'phase') {
      const requestedPhase = typeof event.phase === 'string' ? event.phase.trim() : '';
      if (allowedPhases.has(requestedPhase)) child.phase = requestedPhase;
      return true;
    }
    if (type === 'delta') {
      const chunk = typeof event.text === 'string' ? event.text : '';
      if (!chunk) return false;
      child.firstOutputAt ??= ts;
      if (child.text.length < 64 * 1024) {
        child.text = `${child.text}${chunk}`.slice(0, 64 * 1024);
      }
      child.streamedChars += chunk.length;
      child.phase = 'answering';
      if (ts < nextChildEmitAt) return false;
      nextChildEmitAt = ts + 250;
      return true;
    }
    if (type === 'thinking') {
      const thought = typeof event.text === 'string' ? event.text : '';
      child.phase = 'thinking';
      if (!thought) return false;
      child.firstOutputAt ??= ts;
      const coalesced = appendScopeThinking(child.steps, thought, COMPANION_MAX_CHILD_STEPS);
      if (coalesced && ts < nextChildEmitAt) return false;
      if (coalesced) nextChildEmitAt = ts + 250;
      return true;
    }
    if (type === 'tool_start') {
      child.phase = 'tool';
      const toolId = typeof event.id === 'string' && event.id.trim()
        ? event.id.trim().slice(0, 64)
        : `ctool_${child.steps.length + 1}`;
      const toolName = sanitizeLabel(event.name || 'tool', 64) || 'tool';
      const relPath = normalizeRelativeWorkspacePath(cwd, event.path);
      const tool = {
        id: toolId,
        name: toolName,
        startedAt: ts,
        status: 'running',
        ...(relPath ? { path: relPath, args: { path: relPath } } : {})
      };
      child.tools.set(toolId, tool);
      appendScopeStep(child.steps, { toolCalls: [tool] }, COMPANION_MAX_CHILD_STEPS);
      return true;
    }
    if (type === 'tool_end') {
      child.phase = 'tool';
      const toolId = typeof event.id === 'string' && event.id.trim() ? event.id.trim().slice(0, 64) : '';
      const existing = toolId ? child.tools.get(toolId) : null;
      const ok = event.ok !== false;
      const relPath = normalizeRelativeWorkspacePath(cwd, event.path || existing?.path || '');
      const added = Math.max(0, Math.floor(Number(event.added) || 0));
      const removed = Math.max(0, Math.floor(Number(event.removed) || 0));
      if (existing) {
        existing.status = ok ? 'completed' : 'failed';
        existing.ok = ok;
        existing.durationMs = Math.max(0, ts - existing.startedAt);
        if (typeof event.output === 'string' && event.output) {
          existing.output = event.output.slice(0, maxDiagnostic);
        }
        if (relPath && !existing.path) existing.path = relPath;
      } else {
        const tool = {
          id: toolId || `ctool_${child.steps.length + 1}`,
          name: sanitizeLabel(event.name || 'tool', 64) || 'tool',
          startedAt: ts,
          status: ok ? 'completed' : 'failed',
          ok,
          ...(relPath ? { path: relPath } : {}),
          ...(typeof event.output === 'string' && event.output ? { output: event.output.slice(0, maxDiagnostic) } : {})
        };
        appendScopeStep(child.steps, { toolCalls: [tool] }, COMPANION_MAX_CHILD_STEPS);
      }
      if (ok && relPath) {
        const prev = child.touched.get(relPath) || { path: relPath, added: 0, removed: 0 };
        prev.added += added;
        prev.removed += removed;
        child.touched.set(relPath, prev);
      }
      return true;
    }
    if (type === 'usage') {
      child.usage = normalizeUsageFields(event);
      return true;
    }
    return false;
  };

  return {
    handleEvent(type, event, onEmit) {
      const rawChildId = typeof event.childId === 'string' ? event.childId.trim() : '';
      if (type !== 'child_agent' && !rawChildId) return false;
      const child = getOrCreateChild(rawChildId);
      if (child && handleChildEvent(type, event, child)) {
        onEmit?.();
      }
      return true;
    },
    serialize() {
      if (childAgents.size === 0) return [];
      const ts = now();
      return [...childAgents.values()].map(c => {
        const usedTokens = c.usage.inputTokens + c.usage.outputTokens;
        const maxTokens = c.runtimeContextWindow || (c.model ? estimateModelContextWindow(c.model) : 0);
        const dur = c.durationMs || Math.max(0, (c.finishedAt ?? ts) - c.startedAt);
        const outDur = Math.max(0, (c.finishedAt ?? ts) - (c.firstOutputAt ?? c.startedAt));
        const spdDur = outDur || dur;
        const spdTok = Math.max(c.usage.outputTokens, Math.ceil(c.streamedChars / 4));
        return {
          childId: c.childId,
          ...(c.parentChildId ? { parentChildId: c.parentChildId } : {}),
          ...(c.nickname ? { nickname: c.nickname } : {}),
          ...(c.role ? { role: c.role } : {}),
          ...(c.path ? { path: c.path } : {}),
          ...(c.model ? { model: c.model } : {}),
          ...(c.reasoningEffort ? { reasoningEffort: c.reasoningEffort } : {}),
          status: c.status,
          phase: c.phase,
          ...(c.prompt ? { prompt: c.prompt } : {}),
          ...(c.summary ? { summary: c.summary } : {}),
          startedAt: c.startedAt,
          finishedAt: c.finishedAt,
          durationMs: dur,
          usage: { ...c.usage },
          contextWindow: maxTokens > 0 || usedTokens > 0
            ? {
                usedTokens,
                maxTokens,
                cachedTokens: c.usage.cachedInputTokens,
                usedPercent: maxTokens > 0 ? Math.min(100, Math.round(usedTokens / maxTokens * 1000) / 10) : 0,
                maxSource: c.runtimeContextWindow ? 'runtime' : 'estimate',
                usageSource: c.usage.totalTokens > 0 ? 'reported' : 'estimate'
              }
            : null,
          speedTps: spdDur > 0 && spdTok > 0 ? Math.round(spdTok * 10_000 / spdDur) / 10 : null,
          touchedFiles: [...c.touched.values()].map(item => ({ ...item })),
          steps: c.steps.map(step => ({ ...step, ...(step.toolCalls ? { toolCalls: step.toolCalls.map(t => ({ ...t })) } : {}) })),
          ...(c.text ? { finalText: c.text } : {})
        };
      });
    },
    convergeOrphans(terminalStatus) {
      const ts = now();
      const fallbackStatus = terminalStatus === 'completed' ? 'completed' : 'aborted';
      for (const c of childAgents.values()) {
        if (!ACTIVE_CHILD_STATUSES.has(c.status)) continue;
        c.status = fallbackStatus;
        c.phase = fallbackStatus;
        c.finishedAt ??= ts;
        if (!c.durationMs) c.durationMs = Math.max(0, c.finishedAt - c.startedAt);
      }
    }
  };
}
