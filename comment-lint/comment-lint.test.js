// Behaviour tests for comment-lint.mjs.
// Most cases are comments taken from real repositories and labeled by hand.
import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { lintComments } from './comment-lint.mjs';

const at = (file, line, text) => ({ file, line, text });
const rules = (comments) => lintComments(comments).map((v) => `${v.rule} ${v.file}:${v.line}`);

test('a comment that cites a doc section fails', () => {
  expect(rules([at('src/units/hooks.ts', 5, '// docs/design.md § 5.9.')])).toEqual(['cites-path src/units/hooks.ts:5']);
});

test('a section sign with no path fails', () => {
  expect(rules([at('test/units/write.test.ts', 12, '// Design § 4.2: add takes --basis.')])).toEqual(['cites-path test/units/write.test.ts:12']);
});

test('a comment that cites a repo file path fails', () => {
  const text = "// Matches the API's job reason length (backend/savetube/web/api.py _REASON_CHARS).";
  expect(rules([at('frontend/src/components/sources-waiting-card.tsx', 11, text)])).toEqual([
    'cites-path frontend/src/components/sources-waiting-card.tsx:11',
  ]);
});

test('the corrected comment that names the symbol passes', () => {
  expect(rules([at('frontend/src/components/sources-waiting-card.tsx', 11, "// Matches the API's job reason length, `_REASON_CHARS`.")])).toEqual([]);
});

test('an external URL passes', () => {
  expect(rules([at('a.py', 1, '# Problem details: https://www.rfc-editor.org/rfc/rfc9457.html')])).toEqual([]);
});

test('prose with a slash or a decimal passes', () => {
  expect(rules([at('a.py', 1, '# Retries on a read and/or write timeout, at a 1.5 ratio.')])).toEqual([]);
});

test('a path violation message says what to write instead', () => {
  const [v] = lintComments([at('a.go', 3, '// See internal/store/tx.go.')]);
  expect(v.message).toContain('symbol');
});

const LOGS = '# Every module of the package logs as `savetube.jobs`.';

test('one sentence of 35 or more characters in two files fails in both', () => {
  const got = rules([at('jobs/archive.py', 28, LOGS), at('jobs/dispatcher.py', 28, LOGS)]);
  expect(got.sort()).toEqual(['duplicate-sentence jobs/archive.py:28', 'duplicate-sentence jobs/dispatcher.py:28']);
});

test('the same sentence twice in one file passes', () => {
  expect(rules([at('jobs/archive.py', 28, LOGS), at('jobs/archive.py', 90, LOGS)])).toEqual([]);
});

test('a sentence under 35 characters in two files passes', () => {
  const short = '# Best effort: a miss is fine.';
  expect(rules([at('a.py', 1, short), at('b.py', 1, short)])).toEqual([]);
});

test('a sentence split over adjacent comment lines counts as one sentence', () => {
  const a = [at('a.py', 4, '# The scheduler has no auth, so it stays'), at('a.py', 5, '# a ClusterIP Service.')];
  const b = [at('b.py', 9, '# The scheduler has no auth, so it stays a ClusterIP Service.')];
  expect(rules([...a, ...b]).sort()).toEqual(['duplicate-sentence a.py:4', 'duplicate-sentence b.py:9']);
});

test('a duplicate message names the other file', () => {
  const [v] = lintComments([at('jobs/archive.py', 28, LOGS), at('jobs/dispatcher.py', 28, LOGS)]).filter((x) => x.file === 'jobs/archive.py');
  expect(v.message).toContain('jobs/dispatcher.py');
});

const bare = [
  ['a.py', '# noqa: E402'],
  ['a.py', '# type: ignore[assignment]'],
  ['a.sh', '# shellcheck disable=SC1090'],
  ['a.ts', '// oxlint-disable-next-line no-console'],
  ['a.ts', '// eslint-disable-next-line no-console'],
  ['a.ts', '// @ts-expect-error'],
  ['a.go', '//nolint:errcheck'],
];
for (const [file, text] of bare) {
  test(`a suppression with no reason fails: ${text}`, () => {
    expect(rules([at(file, 7, text)])).toEqual([`suppression-reason ${file}:7`]);
  });
}

const reasoned = [
  ['a.py', '# noqa: E402 -- the path insert above must run first'],
  ['a.py', '# type: ignore[assignment] -- the stub types this as str'],
  ['a.py', '# noqa: BLE001 - any failure is data here'],
  ['a.sh', '# shellcheck disable=SC2154  # base comes from instance.env'],
  ['a.ts', '// oxlint-disable-next-line no-console -- the CLI prints its result'],
  ['a.ts', '// @ts-expect-error the fixture passes a wrong type on purpose'],
  ['a.go', '//nolint:errcheck // Close on a read-only file cannot lose data'],
];
for (const [file, text] of reasoned) {
  test(`a suppression with a reason passes: ${text}`, () => {
    expect(rules([at(file, 7, text)])).toEqual([]);
  });
}

test('a suppression message gives the form of the reason', () => {
  const [v] = lintComments([at('a.py', 7, '# noqa: E402')]);
  expect(v.message).toContain('--');
});

test('a comment that only mentions noqa in prose passes', () => {
  expect(rules([at('a.py', 1, '# The loader strips noqa markers before it hashes a line.')])).toEqual([]);
});

const LINT = resolve(import.meta.dir, 'comment-lint.mjs');
const hasAstGrep = spawnSync('ast-grep', ['--version']).status === 0;

// Runs the lint script over a temporary repo holding the given files.
function lintRepo(files, lint = LINT, args = []) {
  const root = mkdtempSync(join(tmpdir(), 'comment-lint-'));
  try {
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    const run = spawnSync('node', [lint, ...args], { cwd: root, encoding: 'utf8' });
    return { code: run.status, out: run.stdout + run.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test.skipIf(!hasAstGrep)('a workflow comment under the hidden .github folder is linted', () => {
  const r = lintRepo({ '.github/workflows/release.yml': '# Releases: docs/design.md.\non: push\n' });
  expect(r.code).toBe(1);
  expect(r.out).toContain('.github/workflows/release.yml:1');
});

test.skipIf(!hasAstGrep)('the lint runs when its path goes through a symlink', () => {
  const dir = mkdtempSync(join(tmpdir(), 'comment-lint-link-'));
  try {
    symlinkSync(import.meta.dir, join(dir, 'link'));
    const r = lintRepo({ 'a.py': '# See docs/design.md.\n' }, join(dir, 'link', 'comment-lint.mjs'));
    expect(r.code).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!hasAstGrep)('a Python docstring that cites a path fails', () => {
  const r = lintRepo({ 'app/staging.py': '"""Batch moves (docs/plan/storage.md, Staging)."""\n\ndef move():\n    """Moves one video, see docs/plan/storage.md."""\n' });
  expect(r.code).toBe(1);
  expect(r.out).toContain('app/staging.py:1');
  expect(r.out).toContain('app/staging.py:4');
});

test.skipIf(!hasAstGrep)('a Python string that is not a docstring is not linted', () => {
  expect(lintRepo({ 'app/paths.py': 'import os\nPLAN = "docs/plan/storage.md"\n' }).code).toBe(0);
});

test.skipIf(!hasAstGrep)('comments inside .git are not linted', () => {
  expect(lintRepo({ '.git/hooks/pre-push.sh': '# See docs/design.md.\nexit 0\n' }).code).toBe(0);
});

test.skipIf(!hasAstGrep)('a folder named by --exclude is not linted and its sibling still is', () => {
  const files = { 'gen/api.rs': '// Mirrors docs/api.md.\n', 'src/lib.rs': '// Mirrors docs/lib.md.\n' };
  const r = lintRepo(files, LINT, ['--exclude', 'gen']);
  expect(r.code).toBe(1);
  expect(r.out).not.toContain('gen/api.rs');
  expect(r.out).toContain('src/lib.rs:1');
});

test.skipIf(!hasAstGrep)('every Rust comment form that cites a path fails', () => {
  const r = lintRepo({
    'src/lib.rs': [
      '//! Policy crate, see docs/policy.md.',
      '',
      '/// Reads the rules of docs/rules.md.',
      'pub fn read() {} // Mirrors backend/app/read.py.',
      '/* Order of src/order.rs. */',
      '/** Limits of docs/limits.md. */',
      'pub fn limit() {}',
      '',
    ].join('\n'),
  });
  expect(r.code).toBe(1);
  for (const line of [1, 3, 4, 5, 6]) expect(r.out).toContain(`src/lib.rs:${line}: [cites-path]`);
});

test.skipIf(!hasAstGrep)('a sentence wrapped over Rust doc comment lines is one sentence', () => {
  const r = lintRepo({
    'src/a.rs': '//! The signer holds the only key,\n//! so it runs in its own pod.\n',
    'src/b.rs': '/// The signer holds the only key, so it\n/// runs in its own pod.\npub fn b() {}\n',
    'src/c.rs': '// The signer holds the only key, so it runs in its own pod.\npub fn c() {}\n',
  });
  expect(r.code).toBe(1);
  for (const file of ['a', 'b', 'c']) expect(r.out).toContain(`src/${file}.rs:1: [duplicate-sentence]`);
});

test.skipIf(!hasAstGrep)('a Rust string that holds a path is not linted', () => {
  expect(lintRepo({ 'src/lib.rs': 'pub const PLAN: &str = "docs/plan/storage.md";\n' }).code).toBe(0);
});
