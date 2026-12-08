// Antigravity MCP Apps (SEP-1865) inline task status card resource (`ui://external-worker/card.html`).
// Implements standard MCP Apps bridge (`ui/initialize` -> `ui/notifications/initialized` -> `ui/notifications/tool-result`),
// auto-refreshes while status === 'running', and exposes refresh / abort controls via app-only hidden tools.

export const MCP_APP_CARD_URI = 'ui://external-worker/card.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

export const MCP_APP_CARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Subagent Status</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 10px 12px;
    font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    color: var(--foreground, #111827);
    background: transparent;
  }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .title { display: flex; align-items: center; gap: 6px; font-weight: 600; min-width: 0; }
  .title span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: #64748b; }
  .dot.running { background: #2563eb; }
  .dot.completed { background: #16a34a; }
  .dot.needs_input { background: #d97706; }
  .dot.failed, .dot.timeout, .dot.aborted { background: #dc2626; }
  .meta { font-size: 12px; color: var(--muted-foreground, #64748b); white-space: nowrap; }
  .msg { margin-top: 6px; color: var(--foreground, #1f2937); word-break: break-word; }
  .tool { margin-top: 4px; font: 12px ui-monospace, SFMono-Regular, monospace; color: var(--muted-foreground, #475569); }
  .children { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .pill { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border, rgba(128,128,128,.28)); font-size: 12px; }
  .alert { margin-top: 8px; padding: 6px 8px; border-radius: 6px; background: rgba(220,38,38,.08); color: #b91c1c; font-size: 12px; }
  .prompt { margin-top: 8px; padding: 6px 8px; border-radius: 6px; background: rgba(217,119,6,.1); color: #92400e; font-size: 12px; }
  .actions { display: flex; gap: 6px; margin-top: 8px; }
  button { font: inherit; font-size: 12px; padding: 3px 9px; border-radius: 6px; border: 1px solid var(--border, rgba(128,128,128,.3)); background: transparent; color: inherit; cursor: pointer; }
  button:hover { background: rgba(128,128,128,.12); }
</style>
</head>
<body>
<div id="root">正在读取子代理状态…</div>
<script>
(() => {
  let reqId = 0;
  let currentSessionId = '';
  let pollTimer = null;
  const pending = new Map();
  function rpc(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++reqId;
      pending.set(id, { resolve, reject });
      window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
    });
  }
  function rpcNotify(method, params) {
    window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
  }
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = String(text);
    return n;
  }
  async function fetchSnapshot() {
    if (!currentSessionId) return;
    try {
      const res = await rpc('tools/call', { name: 'ui_get_worker_snapshot', arguments: { sessionId: currentSessionId } });
      const txt = res?.content?.[0]?.text;
      if (txt) render(JSON.parse(txt));
    } catch {}
  }
  function syncAutoPoll(status) {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (currentSessionId && status === 'running') {
      pollTimer = setInterval(fetchSnapshot, 2500);
    }
  }
  function render(data) {
    const root = document.getElementById('root');
    if (!data || typeof data !== 'object') { root.textContent = '暂无状态'; return; }
    if (data.sessionId) currentSessionId = data.sessionId;
    const status = String(data.status || 'running');
    syncAutoPoll(status);
    const snap = data.liveSnapshot || {};
    const head = el('div', 'head');
    const title = el('div', 'title');
    title.append(el('span', 'dot ' + status), el('span', '', data.role || data.model || data.sessionId || 'Subagent'));
    const dur = Number(data.durationMs) > 0 ? Math.round(data.durationMs / 1000) + 's' : '';
    const files = Array.isArray(data.touchedFiles) && data.touchedFiles.length ? (data.touchedFiles.length + ' 文件') : '';
    head.append(title, el('span', 'meta', [status, dur, files].filter(Boolean).join(' · ')));

    const nodes = [head];
    const msgText = snap.lastMessage || data.text || '';
    if (msgText) nodes.push(el('div', 'msg', msgText.slice(0, 220)));
    if (snap.currentTool?.name) {
      const t = snap.currentTool.target ? (snap.currentTool.name + ': ' + snap.currentTool.target) : snap.currentTool.name;
      nodes.push(el('div', 'tool', '执行中 · ' + t));
    }
    if (Array.isArray(snap.activeChildren) && snap.activeChildren.length) {
      const wrap = el('div', 'children');
      for (const ch of snap.activeChildren) {
        const pill = el('span', 'pill');
        pill.append(el('span', 'dot ' + (ch.status || 'running')), el('span', '', ch.nickname + (ch.currentTool ? ' · ' + ch.currentTool : '')));
        wrap.append(pill);
      }
      nodes.push(wrap);
    }
    const promptInfo = snap.pendingInput || data.pendingInput;
    if (promptInfo?.prompt) {
      nodes.push(el('div', 'prompt', '等待回复：' + promptInfo.prompt));
    }
    if (snap.lastAlert?.message || data.error) {
      nodes.push(el('div', 'alert', snap.lastAlert?.message || data.error));
    }
    if (currentSessionId && (status === 'running' || status === 'needs_input')) {
      const act = el('div', 'actions');
      const refreshBtn = el('button', '', '刷新状态');
      refreshBtn.onclick = fetchSnapshot;
      const abortBtn = el('button', '', '中止任务');
      abortBtn.onclick = async () => {
        try {
          await rpc('tools/call', { name: 'ui_abort_worker', arguments: { sessionId: currentSessionId } });
          await fetchSnapshot();
        } catch {}
      };
      act.append(refreshBtn, abortBtn);
      nodes.push(act);
    }
    root.replaceChildren(...nodes);
  }
  window.addEventListener('message', event => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(msg.error); else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'ui/notifications/tool-result') {
      const txt = msg.params?.content?.[0]?.text;
      if (txt) { try { render(JSON.parse(txt)); } catch {} }
    }
  });
  rpc('ui/initialize', { appInfo: { name: 'agy-powertools-subagent-card', version: '1.0.0' }, appCapabilities: {} })
    .then(() => rpcNotify('ui/notifications/initialized', {}))
    .catch(() => {});
})();
</script>
</body>
</html>`;
