import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FORK_REQUIRED_FILES } from '../lib/fork/manifest.mjs';
import { FORK_WAVE4_LANGUAGES, forkWave4Entries } from '../lib/fork/locales-wave4.mjs';
import { githubRepository, projectInfo } from '../lib/updates.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/u;

test('FORK_REQUIRED_FILES all exist on disk, match lib/package.mjs, and contain zero forbidden middle dots', () => {
  assert.ok(FORK_REQUIRED_FILES.length >= 8);
  const pkgSrc = readFileSync(join(ROOT, 'lib/package.mjs'), 'utf8');
  for (const rel of FORK_REQUIRED_FILES) {
    const abs = join(ROOT, rel);
    assert.equal(existsSync(abs), true, `Missing fork required file: ${rel}`);
    assert.equal(pkgSrc.includes(`'${rel}'`), true, `lib/package.mjs must list ${rel}`);
    const content = readFileSync(abs, 'utf8');
    assert.equal(FORBIDDEN_DOT_RE.test(content), false, `Forbidden middle dot in ${rel}`);
  }
});

test('lib/fork/native-ext.js static text(zh, en) strings are covered across all 10 wave4 locale packs', () => {
  const src = readFileSync(join(ROOT, 'lib/fork/native-ext.js'), 'utf8');
  const enKeys = new Set();
  for (const m of src.matchAll(/\btext\(\s*'[^']*'\s*,\s*'([^']+)'\s*\)/g)) {
    enKeys.add(m[1]);
  }
  assert.ok(enKeys.size >= 20, `Expected fork UI text() keys, found ${enKeys.size}`);
  // Filter to keys owned by fork modules (exclude upstream keys reused inside resolveSubagentViewModel).
  const upstreamShared = new Set(['Subagents (Powertools)', 'Companion mod', 'Aborted', 'Timed out', 'Failed']);
  const forkOwned = [...enKeys].filter(k => !upstreamShared.has(k));
  assert.equal(FORK_WAVE4_LANGUAGES.length, 10);
  for (const lang of FORK_WAVE4_LANGUAGES) {
    const pack = forkWave4Entries(lang);
    for (const key of forkOwned) {
      assert.equal(typeof pack[key], 'string', `Missing ${lang} translation for "${key}"`);
      assert.ok(pack[key].trim().length > 0, `Empty ${lang} translation for "${key}"`);
      assert.equal(FORBIDDEN_DOT_RE.test(pack[key]), false, `Forbidden dot in ${lang} translation for "${key}"`);
    }
  }
});

test('lib/fork/native-ext.js exposes child view model helpers and public fork project.json resolves cleanly', () => {
  const extSrc = readFileSync(join(ROOT, 'lib/fork/native-ext.js'), 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(extSrc, sandbox);
  const ext = sandbox.__agyForkExt;
  assert.equal(typeof ext.normalizeChildAgents, 'function');
  assert.equal(typeof ext.resolveSubagentViewModel, 'function');
  assert.equal(typeof ext.resolveViewTurns, 'function');
  assert.equal(typeof ext.renderChildHeader, 'function');
  assert.equal(typeof ext.WakeupSettingsSection, 'function');
  assert.equal(typeof ext.installMcpCardBridge, 'function');

  const normalized = JSON.parse(JSON.stringify(ext.normalizeChildAgents({ childAgents: [{ threadId: 'child_a', nickname: 'Hooke' }] })));
  assert.deepEqual(normalized, [{ threadId: 'child_a', childId: 'child_a', nickname: 'Hooke' }]);

  const childTurns = JSON.parse(JSON.stringify(ext.resolveViewTurns(true, { childId: 'child_a', prompt: 'Inspect', steps: [{ index: 1 }], finalText: 'Done', status: 'completed' }, [])));
  assert.equal(childTurns.length, 1);
  assert.equal(childTurns[0].id, 'child-child_a');
  assert.equal(childTurns[0].finalText, 'Done');

  // When parent is no longer running, stale running child converges in viewTurns and viewModel.
  const staleChildTurns = JSON.parse(JSON.stringify(ext.resolveViewTurns(true, { childId: 'child_b', status: 'running', steps: [] }, [], false, 'stale')));
  assert.equal(staleChildTurns[0].status, 'stale');

  // Focus bridge forwards childId and consumePendingChildFocus returns it once for matching session.
  const listeners = new Map();
  const opened = [];
  const dispatched = [];
  const fakeFrame = { contentWindow: { postMessage() {} } };
  const bridgeSandbox = {
    window: {
      addEventListener(type, fn) { listeners.set(type, fn); },
      dispatchEvent(ev) { dispatched.push(ev); }
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    document: { querySelectorAll: () => [fakeFrame] },
    location: { origin: 'https://host.local' }
  };
  bridgeSandbox.globalThis = bridgeSandbox;
  vm.runInNewContext(extSrc, bridgeSandbox);
  bridgeSandbox.__agyForkExt.installMcpCardBridge({ openExternalSubagent: sid => opened.push(sid) });
  listeners.get('message')({
    source: fakeFrame.contentWindow,
    origin: 'agy-mcp-app://card',
    data: { type: 'agy-powertools:card-request', action: 'focus', sessionId: 'sub_1234', childId: 'child_xyz', requestId: 'r1' }
  });
  assert.deepEqual(opened, ['sub_1234']);
  assert.equal(dispatched.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(dispatched[0].detail)), { sessionId: 'sub_1234', childId: 'child_xyz' });
  assert.equal(bridgeSandbox.__agyForkExt.consumePendingChildFocus('sub_other'), '');
  assert.equal(bridgeSandbox.__agyForkExt.consumePendingChildFocus('sub_1234'), 'child_xyz');
  assert.equal(bridgeSandbox.__agyForkExt.consumePendingChildFocus('sub_1234'), '');

  const proj = projectInfo();
  const repo = githubRepository(proj.githubUrl);
  assert.deepEqual(repo, { owner: 'wqfc09', repo: 'agy-powertools' });
});
