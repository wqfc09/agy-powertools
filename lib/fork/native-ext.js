// Fork-exclusive renderer extensions loaded before native-panels.js and native-ui.js.
// Keeps upstream native-panels.js and native-ui.js down to minimal 1-3 line optional hooks.
(() => {
  const FORK_CSS_ID = 'pt-fork-ext-css';
  const FORK_CSS = `
    .pt-subws-head-left{position:relative;display:flex;align-items:center;gap:4px;min-width:0;flex:1}
    .pt-subws-child-back{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent!important;color:var(--muted-foreground);cursor:pointer;flex:none;transition:background-color 120ms ease,color 120ms ease}
    .pt-subws-child-back:hover{background:color-mix(in srgb,var(--foreground) 7%,transparent)!important;color:var(--foreground)}
    .pt-subws-child-back:focus-visible{outline:1.5px solid var(--primary);outline-offset:-1px}
    .pt-subws-child-btn{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%;height:28px;padding:0 7px 0 6px;margin-left:-4px;border:0;border-radius:7px;background:transparent!important;color:var(--foreground);font:inherit;font-size:13.5px;font-weight:var(--agy-fw-medium,500);cursor:pointer;transition:background-color 120ms ease}
    .pt-subws-child-btn:hover,.pt-subws-child-btn[aria-expanded="true"]{background:color-mix(in srgb,var(--foreground) 6%,transparent)!important}
    .pt-subws-child-btn:focus-visible{outline:1.5px solid var(--primary);outline-offset:-1px}
    .pt-subws-child-count{display:inline-flex;align-items:center;justify-content:center;min-width:17px;height:17px;padding:0 5px;border-radius:999px;background:color-mix(in srgb,var(--foreground) 7%,transparent);color:var(--muted-foreground);font-size:11px;font-weight:var(--agy-fw-medium,500);font-variant-numeric:tabular-nums;flex:none}
    .pt-subws-child-menu{min-width:228px;max-width:300px;max-height:min(55vh,320px);overflow-y:auto;overscroll-behavior:contain;padding:5px!important;border-radius:10px;border:1px solid var(--border);background:var(--popover,var(--card,var(--background)));box-shadow:0 8px 24px rgba(0,0,0,.12);z-index:50;display:flex;flex-direction:column;gap:2px}
    .pt-subws-child-menu-abs{position:absolute;top:calc(100% + 4px);left:0}
    .pt-subws-child-sep{height:1px;margin:3px 6px;background:var(--border);flex:none}
    .pt-subws-child-item{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0!important;border-radius:7px;background:transparent!important;box-shadow:none!important;color:var(--foreground);font:inherit;font-size:12.5px;font-weight:var(--agy-fw-normal,400);text-align:left;cursor:pointer;transition:background-color 120ms ease;flex:none}
    .pt-subws-child-item:hover{background:color-mix(in srgb,var(--foreground) 6%,transparent)!important}
    .pt-subws-child-item[data-active="true"]{background:color-mix(in srgb,var(--primary) 10%,transparent)!important;color:var(--foreground);font-weight:var(--agy-fw-medium,500)}
    .pt-subws-child-item:focus-visible{outline:1.5px solid var(--primary);outline-offset:-1px}
    .pt-subws-child-meta{font-size:11px;color:var(--muted-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:92px;flex:none}
  `;

  function ensureForkCss() {
    if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') return;
    if (document.getElementById(FORK_CSS_ID)) return;
    const style = document.createElement('style');
    style.id = FORK_CSS_ID;
    style.textContent = FORK_CSS;
    document.head.appendChild(style);
  }

  function normalizeChildAgents(session) {
    return Array.isArray(session?.childAgents)
      ? session.childAgents
          .filter(c => c && typeof (c.childId || c.threadId) === 'string' && (c.childId || c.threadId))
          .map(c => ({ ...c, childId: String(c.childId || c.threadId) }))
      : [];
  }

  function effectiveChildStatus(ch, isParentRunning, parentStatus) {
    const raw = String(ch?.status || 'completed');
    if (['running', 'starting', 'needs_input'].includes(raw) && !isParentRunning) {
      return parentStatus === 'completed' ? 'completed' : (parentStatus || 'aborted');
    }
    return raw;
  }

  function childDisplayLabel(ch, text) {
    return String(ch?.nickname || ch?.role || ch?.path || ch?.childId || '').trim() || text('孙代理', 'Nested agent');
  }

  function resolveSubagentViewModel({
    session, activeChild, turns, selectedId, isSelectedRunning, nowMs,
    text, subLabel, subagentModelLabel, codexServiceTierToken,
    resolveSubagentContext, subagentTokenTotal, formatSubagentDuration, stripTrailingZero
  }) {
    ensureForkCss();
    const isChild = Boolean(activeChild);
    const childKey = isChild ? String(activeChild.childId || activeChild.threadId || '') : '';
    const viewScopeId = isChild ? `${selectedId}:${childKey}` : selectedId;
    const childEffStatus = isChild ? effectiveChildStatus(activeChild, isSelectedRunning, session?.status) : '';
    const isChildRunning = Boolean(isChild && ['running', 'starting', 'needs_input'].includes(childEffStatus) && isSelectedRunning);
    const isViewRunning = isChild ? isChildRunning : isSelectedRunning;
    const viewTarget = isChild ? { ...activeChild, status: childEffStatus } : session;
    const rootModelLabel = subagentModelLabel(session);
    const modelLabel = isChild
      ? (typeof activeChild?.model === 'string' ? activeChild.model.trim() : '')
      : rootModelLabel;
    const roleTitle = String(session?.role || '').trim() || rootModelLabel || text('子智能体 (Powertools)', 'Subagents (Powertools)');
    const effortLabel = isChild
      ? (typeof activeChild?.reasoningEffort === 'string' ? activeChild.reasoningEffort.trim() : '')
      : (typeof session?.reasoningEffort === 'string' ? session.reasoningEffort.trim() : '');
    const serviceTierLabel = isChild ? '' : codexServiceTierToken(session?.serviceTier);
    const resumeCmd = isChild ? '' : (typeof session?.resumeCommand === 'string' ? session.resumeCommand.trim() : '');
    const backendLabel = session?.backend === 'claude'
      ? 'Claude Code'
      : (session?.backend === 'codex'
          ? 'Codex'
          : (session?.backend === 'companion'
              ? (session?.providerName || session?.adapterId || text('伴生插件', 'Companion mod'))
              : (session ? 'API' : '')));
    const sessionCw = resolveSubagentContext(viewTarget);
    const cumInput = isChild
      ? (Number(activeChild?.usage?.inputTokens) || 0)
      : ((Number(session?.usage?.inputTokens) || 0) || turns.reduce((acc, tr) => acc + (Number(tr?.usage?.inputTokens) || 0), 0));
    const cumOutput = isChild
      ? (Number(activeChild?.usage?.outputTokens) || 0)
      : ((Number(session?.usage?.outputTokens) || 0) || turns.reduce((acc, tr) => acc + (Number(tr?.usage?.outputTokens) || 0), 0));
    const totalTokens = isChild
      ? subagentTokenTotal(activeChild?.usage)
      : (subagentTokenTotal(session?.usage) || (turns.reduce((acc, tr) => acc + subagentTokenTotal(tr?.usage), 0)));
    const totalSteps = isChild
      ? (Array.isArray(activeChild?.steps) ? activeChild.steps.length : 0)
      : (turns.reduce((acc, tr) => acc + (Array.isArray(tr?.steps) ? tr.steps.length : 0), 0) || Number(session?.step) || 0);
    const turnCount = isChild ? 1 : (turns.length || Number(session?.turnCount) || (totalSteps > 0 ? 1 : 0));
    const totalDurMs = isChild
      ? (isChildRunning && activeChild?.startedAt
          ? Math.max(Number(activeChild.durationMs) || 0, nowMs - Number(activeChild.startedAt))
          : (Number(activeChild?.durationMs) || (activeChild?.startedAt && activeChild?.finishedAt ? Math.max(0, Number(activeChild.finishedAt) - Number(activeChild.startedAt)) : 0)))
      : (isSelectedRunning && session?.startedAt
          ? Math.max(Number(session.durationMs) || 0, nowMs - Number(session.startedAt))
          : (Number(session?.durationMs) || turns.reduce((acc, tr) => acc + (Number(tr?.durationMs) || 0), 0)));
    const durText = formatSubagentDuration(totalDurMs);
    const rawSpeed = Number(viewTarget?.speedTps);
    const speedVal = Number.isFinite(rawSpeed) && rawSpeed > 0 ? rawSpeed : null;
    const speedText = speedVal != null ? `${stripTrailingZero(speedVal.toFixed(1))} tok/s` : '';
    const viewStatus = isChild ? childEffStatus : session?.status;
    const statusText = viewStatus === 'stale'
      ? subLabel('已失联', 'Stale')
      : viewStatus === 'needs_input'
        ? subLabel('等待回复', 'Waiting for reply')
        : viewStatus === 'aborted'
          ? text('已中止', 'Aborted')
          : viewStatus === 'timeout'
            ? text('已超时', 'Timed out')
            : viewStatus === 'failed'
              ? text('失败', 'Failed')
              : '';
    const hasTurnFiles = isChild
      ? Boolean(Array.isArray(activeChild?.touchedFiles) && activeChild.touchedFiles.length > 0)
      : turns.some(tr => Array.isArray(tr?.touchedFiles) && tr.touchedFiles.length > 0);
    const sessionFiles = !isChild && !hasTurnFiles && Array.isArray(session?.touchedFiles) ? session.touchedFiles : [];
    return {
      isChild, viewScopeId, isChildRunning, isViewRunning, viewTarget,
      modelLabel, roleTitle, effortLabel, serviceTierLabel, resumeCmd, backendLabel,
      sessionCw, cumInput, cumOutput, totalTokens, totalSteps, turnCount,
      totalDurMs, durText, speedVal, speedText, viewStatus, statusText,
      hasTurnFiles, sessionFiles,
      canStop: !isChild && isSelectedRunning
    };
  }

  function resolveViewTurns(isChild, activeChild, turns, isParentRunning = true, parentStatus = '') {
    if (!isChild || !activeChild) return turns;
    const effStatus = effectiveChildStatus(activeChild, isParentRunning, parentStatus);
    return [{
      id: `child-${activeChild.childId}`,
      prompt: String(activeChild?.prompt || '').trim(),
      steps: Array.isArray(activeChild?.steps) ? activeChild.steps : [],
      finalText: String(activeChild?.finalText || activeChild?.summary || '').trim(),
      status: effStatus || 'completed',
      startedAt: Number(activeChild?.startedAt) || 0,
      finishedAt: activeChild?.finishedAt ?? null,
      durationMs: Number(activeChild?.durationMs) || 0,
      usage: activeChild?.usage || null,
      touchedFiles: Array.isArray(activeChild?.touchedFiles) ? activeChild.touchedFiles : []
    }];
  }

  function renderChildHeader({
    R, h, HC, IC, JC, icon, text, subagentStatusIcon,
    roleTitle, allChildAgents, activeChild, childMenuOpen,
    isSelectedRunning = true, sessionStatus = '',
    setActiveChildId, setChildMenuOpen, setPermPopoverOpen
  }) {
    ensureForkCss();
    if (!allChildAgents.length) {
      return h('h1', { className: 'pt-subws-title', 'data-testid': 'agy-subws-title', 'data-pt-tip': roleTitle, 'data-pt-tip-place': 'bottom' }, roleTitle);
    }
    const renderChildIcon = rawSt => {
      const eff = effectiveChildStatus({ status: rawSt }, isSelectedRunning, sessionStatus);
      if (eff === 'starting') return subagentStatusIcon('running');
      if (eff === 'needs_input') return icon('help', 14, { style: { color: 'var(--warning, var(--primary))', flexShrink: 0 } });
      return subagentStatusIcon(eff || 'completed');
    };
    const curTitle = activeChild ? childDisplayLabel(activeChild, text) : roleTitle;
    const backBtn = activeChild && h('button', {
      type: 'button',
      className: 'pt-subws-child-back',
      'aria-label': text('返回主代理', 'Back to main agent'),
      'data-pt-tip': text('返回主代理', 'Back to main agent'),
      'data-pt-tip-place': 'bottom',
      'data-testid': 'agy-subws-child-back',
      onClick: () => { setActiveChildId(''); setChildMenuOpen(false); }
    }, icon('arrow_back', 15, { 'aria-hidden': true }));

    const triggerBtn = h('button', {
      type: 'button',
      className: 'pt-subws-child-btn',
      'aria-expanded': childMenuOpen,
      'aria-label': text('切换查看子代理', 'Switch subagent view'),
      'data-testid': 'agy-subws-child-toggle',
      onClick: typeof HC === 'function' ? undefined : () => setChildMenuOpen(v => !v)
    },
      activeChild && icon('account_tree', 14, { style: { color: 'var(--primary,var(--muted-foreground))', flexShrink: 0 } }),
      h('span', { className: 'pt-subws-title', 'data-testid': 'agy-subws-title', 'data-pt-tip': curTitle, 'data-pt-tip-place': 'bottom' }, curTitle),
      !activeChild && h('span', { className: 'pt-subws-child-count', translate: 'no' }, `${allChildAgents.length}`),
      icon('expand_more', 15, { style: { color: 'var(--muted-foreground)', flexShrink: 0, transform: childMenuOpen ? 'rotate(180deg)' : 'none', transition: 'transform .14s ease' }, 'aria-hidden': true }));

    const menuBody = h('div', { role: 'menu', 'data-testid': 'agy-subws-child-menu', style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
      h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'pt-subws-child-item',
        'data-active': !activeChild ? 'true' : undefined,
        'data-testid': 'agy-subws-child-item-root',
        onClick: () => { setActiveChildId(''); setChildMenuOpen(false); }
      },
        icon('hub', 14, { style: { color: !activeChild ? 'var(--primary,var(--foreground))' : 'var(--muted-foreground)', flexShrink: 0 } }),
        h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, text('主代理', 'Main agent')),
        !activeChild && icon('check', 14, { style: { color: 'var(--primary,var(--foreground))', flexShrink: 0 } })),
      h('div', { className: 'pt-subws-child-sep' }),
      ...allChildAgents.map(ch => {
        const isCur = activeChild?.childId === ch.childId;
        const label = childDisplayLabel(ch, text);
        const subMeta = ch.role && ch.nickname && ch.role !== ch.nickname
          ? ch.role
          : (typeof ch.model === 'string' && ch.model.trim() ? ch.model.trim().split('/').pop() : '');
        const indentStyle = ch.parentChildId ? { paddingLeft: '20px' } : undefined;
        return h('button', {
          key: ch.childId,
          type: 'button',
          role: 'menuitem',
          className: 'pt-subws-child-item',
          style: indentStyle,
          'data-active': isCur ? 'true' : undefined,
          'data-testid': `agy-subws-child-item-${ch.childId}`,
          onClick: () => { setActiveChildId(ch.childId); setChildMenuOpen(false); setPermPopoverOpen(false); }
        },
          icon('account_tree', 14, { style: { color: isCur ? 'var(--primary,var(--foreground))' : 'var(--muted-foreground)', flexShrink: 0 } }),
          h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
          subMeta && h('span', { className: 'pt-subws-child-meta', translate: 'no' }, subMeta),
          renderChildIcon(ch.status || 'completed'),
          isCur && icon('check', 14, { style: { color: 'var(--primary,var(--foreground))', flexShrink: 0 } }));
      }));

    const selector = typeof HC === 'function'
      ? h(HC, { open: childMenuOpen, onOpenChange: next => setChildMenuOpen(Boolean(next)), placement: 'bottom-start', disableMobileSheet: true },
          h(IC, { asChild: true }, triggerBtn),
          h(JC, { className: 'pt-subws-child-menu pt-popover-card' }, menuBody))
      : h(R.Fragment, null,
          triggerBtn,
          childMenuOpen && h('div', { className: 'pt-subws-child-menu pt-subws-child-menu-abs' }, menuBody));

    return h(R.Fragment, null, backBtn, selector);
  }

  const WAKE_INT_PRESETS = [0, 60, 180, 240, 300, 600];

  function WakeupSettingsSection({ R, h, Select, text, activeOpts, applySettingPatch }) {
    const rawWakeIntOpt = Number(activeOpts?.externalWakeupIntervalSec);
    const currentWakeInt = (Number.isFinite(rawWakeIntOpt) && rawWakeIntOpt > 0)
      ? Math.min(3600, Math.max(60, Math.round(rawWakeIntOpt)))
      : 0;
    const [wakeCustomOpen, setWakeCustomOpen] = R.useState(() => currentWakeInt > 0 && !WAKE_INT_PRESETS.includes(currentWakeInt));
    const [wakeDraft, setWakeDraft] = R.useState(() => String(currentWakeInt || 120));
    R.useEffect(() => {
      if (currentWakeInt > 0 && !WAKE_INT_PRESETS.includes(currentWakeInt)) {
        setWakeCustomOpen(true);
        setWakeDraft(String(currentWakeInt));
      } else {
        setWakeDraft(String(currentWakeInt || 120));
      }
    }, [currentWakeInt]);

    const wakeMode = activeOpts?.externalWakeupMode === 'agent-timer'
      ? 'agent-timer'
      : (activeOpts?.externalWakeupMode === 'hybrid' ? 'hybrid' : 'push');
    const wakeInt = currentWakeInt;
    const wakeModeLabel = text('后台唤醒方式', 'Background wakeup mode');
    const wakeModeDesc = wakeMode === 'agent-timer'
      ? text('不主动推送，由主代理自行挂原生定时器决定回查间隔', 'Disable automatic push and let the main agent schedule its own check-in timer')
      : (wakeMode === 'hybrid'
          ? text('完工立刻推送，允许主代理自挂更短计时器；超时未回查则按兜底秒数强制唤醒', 'Push on completion, let main agent set a shorter timer, and force-wake if it exceeds the fallback ceiling')
          : text('任务完成时自动推送唤醒，可叠加定时进度唤醒保活提示词缓存', 'Push on completion, with optional periodic progress wakeup to keep prompt cache warm'));
    const wakeIntLabel = wakeMode === 'hybrid'
      ? text('兜底强制唤醒（秒）', 'Fallback wakeup ceiling (sec)')
      : text('定时进度唤醒（秒）', 'Periodic progress wakeup (sec)');
    const wakeIntDesc = wakeMode === 'hybrid'
      ? text('设为 0 仅完工推送；设 60–3600 秒在主代理未挂计时器或更慢时强制兜底唤醒', 'Set 0 for completion push only, or 60-3600s to force-wake if the main agent timer is omitted or slower')
      : text('设为 0 仅在任务结束后唤醒；设 60–3600 秒可按周期推送进度（推荐 240 秒保缓存）', 'Set 0 to wake only on completion, or 60-3600s for periodic progress push (240s recommended for cache)');
    const isCustomWake = wakeCustomOpen || (wakeInt > 0 && !WAKE_INT_PRESETS.includes(wakeInt));
    const wakeSelectValue = isCustomWake ? 'custom' : String(wakeInt);
    const wakeIntPresets = [
      ['0', text('0（仅结束后唤醒）', '0 (On completion only)')],
      ['60', text('60 秒（1 分钟）', '60s (1m)')],
      ['180', text('180 秒（3 分钟）', '180s (3m)')],
      ['240', text('240 秒（4 分钟，保缓存）', '240s (4m, cache)')],
      ['300', text('300 秒（5 分钟）', '300s (5m)')],
      ['600', text('600 秒（10 分钟）', '600s (10m)')],
      ['custom', text('自定义…', 'Custom…')]
    ];
    const commitWakeDraft = rawStr => {
      const raw = Number(String(rawStr || '').trim());
      const clamped = (Number.isFinite(raw) && raw > 0) ? Math.min(3600, Math.max(60, Math.round(raw))) : 0;
      setWakeDraft(String(clamped));
      if (WAKE_INT_PRESETS.includes(clamped)) setWakeCustomOpen(false);
      if (clamped !== wakeInt) void applySettingPatch({ externalWakeupIntervalSec: clamped });
    };

    return h(R.Fragment, null,
      h('div', { className: 'pt-bubble-head pt-beam-subrow pt-sub-toggle-row', 'data-testid': 'agy-setting-row-externalWakeupMode' },
        h('div', { className: 'pt-bubble-meta' },
          h('div', { className: 'pt-bubble-title' }, wakeModeLabel),
          h('div', { className: 'pt-muted', id: 'agy-setting-description-externalWakeupMode' }, wakeModeDesc)),
        h(Select, {
          value: wakeMode,
          onChange: val => {
            const nextMode = val === 'agent-timer' ? 'agent-timer' : (val === 'hybrid' ? 'hybrid' : 'push');
            void applySettingPatch({ externalWakeupMode: nextMode });
          },
          label: wakeModeLabel,
          testId: 'agy-setting-externalWakeupMode',
          items: [
            ['push', text('定时 / 完工推送唤醒', 'Push on interval / completion')],
            ['hybrid', text('主代理计时 + 推送兜底', 'Agent timer + push fallback')],
            ['agent-timer', text('由主代理自行挂计时器', 'Let main agent set timer')]
          ]
        })),
      wakeMode !== 'agent-timer' && h('div', { className: 'pt-bubble-head pt-beam-subrow pt-sub-toggle-row', 'data-testid': 'agy-setting-row-externalWakeupIntervalSec' },
        h('div', { className: 'pt-bubble-meta' },
          h('div', { className: 'pt-bubble-title' }, wakeIntLabel),
          h('div', { className: 'pt-muted', id: 'agy-setting-description-externalWakeupIntervalSec' }, wakeIntDesc)),
        h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 } },
          h(Select, {
            value: wakeSelectValue,
            onChange: val => {
              if (val === 'custom') {
                setWakeCustomOpen(true);
                setWakeDraft(String(wakeInt || 120));
                return;
              }
              const nVal = Number(val);
              const clamped = nVal > 0 ? Math.min(3600, Math.max(60, Math.round(nVal))) : 0;
              setWakeCustomOpen(false);
              setWakeDraft(String(clamped || 120));
              void applySettingPatch({ externalWakeupIntervalSec: clamped });
            },
            label: wakeIntLabel,
            testId: 'agy-setting-externalWakeupIntervalSec',
            items: wakeIntPresets
          }),
          isCustomWake && h('div', { style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
            h('input', {
              type: 'text',
              inputMode: 'numeric',
              className: 'pt-acct-input tabular-nums',
              style: { width: 92, height: 34, padding: '0 30px 0 10px', borderRadius: 8, textAlign: 'right' },
              value: wakeDraft,
              placeholder: '60-3600',
              'aria-label': text('自定义唤醒秒数', 'Custom wakeup interval seconds'),
              'data-testid': 'agy-setting-externalWakeupIntervalSec-input',
              onChange: e => {
                const digits = String(e?.target?.value || '').replace(/[^\d]/g, '').slice(0, 4);
                setWakeDraft(digits);
              },
              onBlur: () => commitWakeDraft(wakeDraft),
              onKeyDown: e => {
                if (e?.key === 'Enter') {
                  e.preventDefault?.();
                  commitWakeDraft(wakeDraft);
                  e.currentTarget?.blur?.();
                } else if (e?.key === 'Escape') {
                  setWakeDraft(String(wakeInt || 120));
                  if (WAKE_INT_PRESETS.includes(wakeInt)) setWakeCustomOpen(false);
                  e.currentTarget?.blur?.();
                }
              }
            }),
            h('span', { style: { position: 'absolute', right: 10, fontSize: 12, color: 'var(--muted-foreground)', pointerEvents: 'none' } }, text('秒', 'sec'))))));
  }

  let pendingChildFocus = null;
  function setPendingChildFocus(sessionId, childId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    const cid = typeof childId === 'string' ? childId.trim() : '';
    if (!sid || !cid || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(cid)) {
      pendingChildFocus = null;
      return;
    }
    pendingChildFocus = { sessionId: sid, childId: cid, ts: Date.now() };
    try {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('agy-fork:focus-child', { detail: { sessionId: sid, childId: cid } }));
      }
    } catch {}
  }

  function consumePendingChildFocus(sessionId) {
    if (!pendingChildFocus) return '';
    if (Date.now() - pendingChildFocus.ts > 15_000) {
      pendingChildFocus = null;
      return '';
    }
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid || pendingChildFocus.sessionId !== sid) return '';
    const cid = pendingChildFocus.childId;
    pendingChildFocus = null;
    return cid;
  }

  function installMcpCardBridge({ openExternalSubagent, signal } = {}) {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const readMcpCardTypography = () => {
      const root = document.documentElement;
      const bodyEl = document.querySelector?.('[data-testid="agent-response"]') || document.body || root;
      const stepEl = document.querySelector?.('[data-testid="worked-for"]')
        || document.querySelector?.('[data-testid="cascade-system-message-toolbar"] button')
        || document.querySelector?.('[data-testid="agent-response"] button[aria-expanded]');
      const rootStyle = typeof getComputedStyle === 'function' ? getComputedStyle(root) : null;
      const bodyStyle = typeof getComputedStyle === 'function' && bodyEl ? getComputedStyle(bodyEl) : rootStyle;
      const stepStyle = typeof getComputedStyle === 'function' && stepEl ? getComputedStyle(stepEl) : null;
      return {
        baseFontSize: parseFloat(bodyStyle?.fontSize) || 0,
        stepFontSize: stepStyle ? (parseFloat(stepStyle.fontSize) || 0) : 0,
        stepLineHeight: stepStyle ? (parseFloat(stepStyle.lineHeight) || 0) : 0,
        stepFontWeight: stepStyle ? (parseFloat(stepStyle.fontWeight) || 0) : 0,
        stepColor: String(stepStyle?.color || '').trim(),
        fontFamily: String(bodyStyle?.fontFamily || ''),
        monoFontFamily: String(rootStyle?.getPropertyValue?.('--font-mono') || '').trim(),
        compact: Boolean(root?.hasAttribute?.('data-agy-compact'))
      };
    };
    window.addEventListener('message', event => {
      const data = event?.data;
      if (!data || typeof data !== 'object' || data.type !== 'agy-powertools:card-request') return;
      const src = event.source;
      const frames = typeof document?.querySelectorAll === 'function' ? Array.from(document.querySelectorAll('iframe')) : [];
      if (!src || !frames.some(frame => frame?.contentWindow === src)) return;
      const origin = String(event.origin || '');
      const allowedOrigin = /^https:\/\/[a-z0-9-]+\.scf\.usercontent\.goog$/i.test(origin)
        || origin.startsWith('agy-mcp-app://')
        || (typeof location !== 'undefined' && origin === location.origin);
      if (!allowedOrigin) return;
      const requestId = typeof data.requestId === 'string' ? data.requestId.slice(0, 64) : '';
      if (data.action === 'typography') {
        try { src.postMessage({ type: 'agy-powertools:card-response', requestId, ok: true, typography: readMcpCardTypography() }, origin); } catch {}
        return;
      }
      if (data.action === 'focus') {
        const sid = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/.test(sid)) return;
        const cid = typeof data.childId === 'string' ? data.childId.trim() : '';
        setPendingChildFocus(sid, cid);
        if (typeof openExternalSubagent === 'function') openExternalSubagent(sid);
        try { src.postMessage({ type: 'agy-powertools:card-response', requestId, ok: true }, origin); } catch {}
      }
    }, signal ? { signal } : undefined);
  }

  function useChildFocusSync(R, selectedId, setActiveChildId, setChildMenuOpen) {
    R.useEffect(() => {
      if (!selectedId) return;
      const pendingCid = consumePendingChildFocus(selectedId);
      if (pendingCid) { setActiveChildId(pendingCid); setChildMenuOpen(false); }
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
      const onFocusChild = ev => {
        const det = ev?.detail;
        if (det && det.sessionId === selectedId && typeof det.childId === 'string' && det.childId) {
          consumePendingChildFocus(selectedId);
          setActiveChildId(det.childId);
          setChildMenuOpen(false);
        }
      };
      window.addEventListener('agy-fork:focus-child', onFocusChild);
      return () => { window.removeEventListener?.('agy-fork:focus-child', onFocusChild); };
    }, [selectedId]);
  }

  globalThis.__agyForkExt = {
    normalizeChildAgents,
    resolveSubagentViewModel,
    resolveViewTurns,
    renderChildHeader,
    WakeupSettingsSection,
    installMcpCardBridge,
    consumePendingChildFocus,
    useChildFocusSync
  };
})();
