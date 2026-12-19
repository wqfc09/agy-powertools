#!/usr/bin/env node
// Synchronize or verify all 7 version spots across 6 files for fork releases.
// Usage:
//   node scripts/fork-version.mjs --set 2.21.0-beta.16.fork.1
//   node scripts/fork-version.mjs --check 2.21.0-beta.16.fork.1

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const TARGETS = [
  { path: 'package.json', kind: 'json-version' },
  { path: 'plugin.json', kind: 'json-version' },
  { path: 'package-lock.json', kind: 'lock-version' },
  { path: 'sidecars/inspector/sidecar.json', kind: 'sidecar-env' },
  { path: 'lib/native-client.js', kind: 'js-const', re: /(const version\s*=\s*['"])([^'"]+)(['"])/ },
  { path: 'lib/native-ui.js', kind: 'js-const', re: /(const version\s*=\s*['"])([^'"]+)(['"])/ }
];

function readCurrentVersion() {
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
}

function checkVersion(expected) {
  const mismatches = [];
  for (const t of TARGETS) {
    const abs = join(ROOT, t.path);
    const raw = readFileSync(abs, 'utf8');
    if (t.kind === 'json-version') {
      const v = JSON.parse(raw).version;
      if (v !== expected) mismatches.push(`${t.path}: expected ${expected}, got ${v}`);
    } else if (t.kind === 'lock-version') {
      const parsed = JSON.parse(raw);
      if (parsed.version !== expected) mismatches.push(`${t.path} (top): expected ${expected}, got ${parsed.version}`);
      if (parsed.packages?.['']?.version !== expected) {
        mismatches.push(`${t.path} (packages[""]): expected ${expected}, got ${parsed.packages?.['']?.version}`);
      }
    } else if (t.kind === 'sidecar-env') {
      const v = JSON.parse(raw)?.env?.AGY_POWERTOOLS_VERSION;
      if (v !== expected) mismatches.push(`${t.path} (AGY_POWERTOOLS_VERSION): expected ${expected}, got ${v}`);
    } else if (t.kind === 'js-const') {
      const m = t.re.exec(raw);
      if (!m || m[2] !== expected) mismatches.push(`${t.path}: expected ${expected}, got ${m?.[2] || '<missing>'}`);
    }
  }
  return mismatches;
}

function setVersion(nextVersion) {
  if (!SEMVER_RE.test(nextVersion)) {
    throw new Error(`Invalid SemVer version: ${nextVersion}`);
  }
  for (const t of TARGETS) {
    const abs = join(ROOT, t.path);
    const raw = readFileSync(abs, 'utf8');
    if (t.kind === 'json-version') {
      const next = raw.replace(/("version"\s*:\s*")([^"]+)(")/, `$1${nextVersion}$3`);
      if (next === raw && JSON.parse(raw).version !== nextVersion) throw new Error(`Failed to patch ${t.path}`);
      writeFileSync(abs, next, 'utf8');
    } else if (t.kind === 'lock-version') {
      const parsed = JSON.parse(raw);
      const oldVer = parsed.version;
      let count = 0;
      const next = raw.replace(new RegExp(`("version"\\s*:\\s*")${oldVer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(")`, 'g'), (m, p1, p2) => {
        if (count < 2) {
          count += 1;
          return `${p1}${nextVersion}${p2}`;
        }
        return m;
      });
      if (count !== 2) throw new Error(`Expected 2 top-level version spots in ${t.path}, patched ${count}`);
      writeFileSync(abs, next, 'utf8');
    } else if (t.kind === 'sidecar-env') {
      const next = raw.replace(/("AGY_POWERTOOLS_VERSION"\s*:\s*")([^"]+)(")/, `$1${nextVersion}$3`);
      if (next === raw && JSON.parse(raw)?.env?.AGY_POWERTOOLS_VERSION !== nextVersion) {
        throw new Error(`Failed to patch ${t.path}`);
      }
      writeFileSync(abs, next, 'utf8');
    } else if (t.kind === 'js-const') {
      if (!t.re.test(raw)) throw new Error(`Missing PLUGIN_VERSION constant in ${t.path}`);
      const next = raw.replace(t.re, `$1${nextVersion}$3`);
      writeFileSync(abs, next, 'utf8');
    }
  }
  const verify = checkVersion(nextVersion);
  if (verify.length > 0) throw new Error(`Post-patch verification failed:\n${verify.join('\n')}`);
}

const args = process.argv.slice(2);
const mode = args[0];
const value = args[1] || '';

if (mode === '--set' && value) {
  setVersion(value.replace(/^v/, ''));
  console.log(`Updated all 7 version spots to ${value.replace(/^v/, '')}`);
} else if (mode === '--check') {
  const expected = (value || readCurrentVersion()).replace(/^v/, '');
  const mismatches = checkVersion(expected);
  if (mismatches.length > 0) {
    console.error(mismatches.join('\n'));
    process.exit(1);
  }
  console.log(`OK: all 7 version spots match ${expected}`);
} else {
  console.log(`Current version: ${readCurrentVersion()}`);
  console.log('Usage: node scripts/fork-version.mjs --set <version> | --check [version]');
  process.exit(mode ? 1 : 0);
}
