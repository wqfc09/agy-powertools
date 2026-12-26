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
  maxThinkingChars = 24 * 1024,
  allowedPhases,
  isValidSessionId,
  isValidModel,
  isValidEffort,
  sanitizeLabel,
  normalizeRelativeWorkspacePath,
  normalizeUsageFields,
  extractContextUsage,
  hasNonZeroUsage,
  estimateModelContextWindow
}) {
  const childAgents = new Map();
  const isNonZero = typeof hasNonZeroUsage === 'function'
    ? hasNonZeroUsage
    : (u => Boolean(u && (u.inputTokens > 0 || u.outputTokens > 0 || u.cachedInputTokens > 0 || u.totalTokens > 0)));
  const readLastUsage = typeof extractContextUsage === 'function'
    ? extractContextUsage
    : (evt => {
        if (!evt || typeof evt !== 'object') return null;
        const src = evt.lastUsage && typeof evt.lastUsage === 'object' && !Array.isArray(evt.lastUsage)
          ? evt.lastUsage
          : null;
        if (!src) return null;
        const norm = normalizeUsageFields(src);
        return isNonZero(norm) ? norm : null;
      });

  const appendScopeStep = (targetSteps, step, maxCap = 0) => {
    if (maxCap > 0 && targetSteps.length >= maxCap) return;
    targetSteps.push({ index: targetSteps.length + 1, startedAt: now(), ...step });
  };

  const appendScopeThinking = (targetSteps, thought, ts, maxCap = 0) => {
    const prev = targetSteps[targetSteps.length - 1];
    if (prev && typeof prev.thinking === 'string' && !prev.toolCalls && !prev.text) {
      if (prev.thinking.length < maxThinkingChars) {
        prev.thinking = `${prev.thinking}${thought}`.slice(0, maxThinkingChars);
      }
      prev.thinkingDurationMs = Math.max(0, ts - (Number(prev.startedAt) || ts));
      return true;
    }
    appendScopeStep(targetSteps, {
      thinking: thought.slice(0, maxThinkingChars),
      thinkingDurationMs: 0,
      startedAt: ts
    }, maxCap);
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
      nextEmitAt: 0,
      sawToolSinceDelta: false,
      streamedChars: 0,
      runtimeContextWindow: 0,
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
      lastUsage: null,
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
        } else {
          // Re-activating a previously finished child clears terminal freeze markers.
          child.finishedAt = null;
          if (!Number.isFinite(Number(event.durationMs))) child.durationMs = 0;
          if (!allowedPhases.has(child.phase)) {
            child.phase = rawStatus === 'starting' ? 'starting' : 'thinking';
          }
        }
      }
      if (typeof event.phase === 'string' && allowedPhases.has(event.phase.trim())) {
        child.phase = event.phase.trim();
      }
      const explicitDur = Number(event.durationMs);
      if (Number.isFinite(explicitDur) && explicitDur >= 0) {
        child.durationMs = Math.floor(explicitDur);
      }
      if (event.usage && typeof event.usage === 'object' && !Array.isArray(event.usage)) {
        const nextUsage = normalizeUsageFields(event.usage);
        if (isNonZero(nextUsage)) child.usage = nextUsage;
      }
      const nextLast = readLastUsage(event);
      if (nextLast) child.lastUsage = nextLast;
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
      if (child.status === 'starting') child.status = 'running';
      child.firstOutputAt ??= ts;
      if (child.text.length < 64 * 1024) {
        const sep = child.sawToolSinceDelta && child.text.length > 0 && !child.text.endsWith('\n') ? '\n\n' : '';
        child.text = `${child.text}${sep}${chunk}`.slice(0, 64 * 1024);
      }
      child.sawToolSinceDelta = false;
      child.streamedChars += chunk.length;
      child.phase = 'answering';
      if (ts < child.nextEmitAt) return false;
      child.nextEmitAt = ts + 250;
      return true;
    }
    if (type === 'thinking') {
      const thought = typeof event.text === 'string' ? event.text : '';
      if (child.status === 'starting') child.status = 'running';
      child.phase = 'thinking';
      if (!thought) return false;
      child.firstOutputAt ??= ts;
      child.streamedChars += thought.length;
      const coalesced = appendScopeThinking(child.steps, thought, ts, COMPANION_MAX_CHILD_STEPS);
      if (coalesced && ts < child.nextEmitAt) return false;
      if (coalesced) child.nextEmitAt = ts + 250;
      return true;
    }
    if (type === 'tool_start') {
      if (child.status === 'starting') child.status = 'running';
      child.phase = 'tool';
      child.sawToolSinceDelta = true;
      const toolId = typeof event.id === 'string' && event.id.trim()
        ? event.id.trim().slice(0, 64)
        : `ctool_${child.steps.length + 1}`;
      const toolName = sanitizeLabel(event.name || 'tool', 64) || 'tool';
      const relPath = normalizeRelativeWorkspacePath(cwd, event.path);
      const summary = sanitizeLabel(event.summary || '', 240);
      const tool = {
        id: toolId,
        name: toolName,
        startedAt: ts,
        status: 'running',
        ...(relPath ? { path: relPath, args: { path: relPath } } : {}),
        ...(summary ? { summary } : {})
      };
      child.tools.set(toolId, tool);
      appendScopeStep(child.steps, { toolCalls: [tool] }, COMPANION_MAX_CHILD_STEPS);
      return true;
    }
    if (type === 'tool_end') {
      child.phase = 'tool';
      child.sawToolSinceDelta = true;
      const toolId = typeof event.id === 'string' && event.id.trim() ? event.id.trim().slice(0, 64) : '';
      const existing = toolId ? child.tools.get(toolId) : null;
      const ok = event.ok !== false;
      const relPath = normalizeRelativeWorkspacePath(cwd, event.path || existing?.path || '');
      const added = Math.max(0, Math.floor(Number(event.added) || 0));
      const removed = Math.max(0, Math.floor(Number(event.removed) || 0));
      const summary = sanitizeLabel(event.summary || '', 240);
      if (existing) {
        existing.status = ok ? 'completed' : 'failed';
        existing.ok = ok;
        existing.durationMs = Math.max(0, ts - existing.startedAt);
        if (typeof event.output === 'string' && event.output) {
          existing.output = event.output.slice(0, maxDiagnostic);
        }
        if (summary && !existing.summary) existing.summary = summary;
        if (relPath && !existing.path) {
          existing.path = relPath;
          if (!existing.args) existing.args = { path: relPath };
        }
        if (added > 0) existing.added = (Number(existing.added) || 0) + added;
        if (removed > 0) existing.removed = (Number(existing.removed) || 0) + removed;
      } else {
        const tool = {
          id: toolId || `ctool_${child.steps.length + 1}`,
          name: sanitizeLabel(event.name || 'tool', 64) || 'tool',
          startedAt: ts,
          status: ok ? 'completed' : 'failed',
          ok,
          ...(relPath ? { path: relPath, args: { path: relPath } } : {}),
          ...(summary ? { summary } : {}),
          ...(added > 0 ? { added } : {}),
          ...(removed > 0 ? { removed } : {}),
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
      const aggregateSource = event.usage && typeof event.usage === 'object' && !Array.isArray(event.usage)
        ? event.usage
        : event;
      const nextUsage = normalizeUsageFields(aggregateSource);
      if (isNonZero(nextUsage)) {
        child.usage = nextUsage;
      }
      const nextLast = readLastUsage(event);
      if (nextLast) {
        child.lastUsage = nextLast;
      }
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
        const contextUsage = c.lastUsage || c.usage;
        const usedTokens = contextUsage.inputTokens > 0 ? contextUsage.inputTokens : contextUsage.totalTokens;
        const cachedTokens = usedTokens > 0 ? Math.min(usedTokens, contextUsage.cachedInputTokens) : 0;
        const newInputTokens = Math.max(0, usedTokens - cachedTokens);
        const cacheHitPercent = usedTokens > 0 ? Math.round(cachedTokens / usedTokens * 1000) / 10 : 0;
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
          ...(c.lastUsage ? { lastUsage: { ...c.lastUsage } } : {}),
          contextWindow: maxTokens > 0 || usedTokens > 0
            ? {
                usedTokens,
                maxTokens,
                cachedTokens,
                newInputTokens,
                cacheHitPercent,
                usedPercent: maxTokens > 0 ? Math.min(100, Math.round(usedTokens / maxTokens * 1000) / 10) : 0,
                maxSource: c.runtimeContextWindow ? 'runtime' : 'estimate',
                usageSource: usedTokens > 0 ? 'reported' : 'estimate'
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
      const toolOk = fallbackStatus === 'completed';
      for (const c of childAgents.values()) {
        for (const step of c.steps) {
          if (!Array.isArray(step?.toolCalls)) continue;
          for (const tc of step.toolCalls) {
            if (tc && tc.status === 'running') {
              tc.status = toolOk ? 'completed' : 'failed';
              tc.ok = toolOk;
              tc.durationMs = Math.max(0, ts - (Number(tc.startedAt) || ts));
            }
          }
        }
        if (!ACTIVE_CHILD_STATUSES.has(c.status)) continue;
        c.status = fallbackStatus;
        c.phase = fallbackStatus;
        c.finishedAt ??= ts;
        if (!c.durationMs) c.durationMs = Math.max(0, c.finishedAt - c.startedAt);
      }
    }
  };
}
