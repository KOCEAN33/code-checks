// Behaviour tests for the Rust checks of run.mjs. Each runs cargo, Clippy, and cargo-deny on a
// temporary repository, so they need cargo, the network, and this directory's npm packages.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const RUN = resolve(import.meta.dir, 'run.mjs');
const hasClippy = spawnSync('cargo', ['clippy', '--version']).status === 0;
const TIMEOUT = 300_000;

let root;
const path = (rel) => join(root, rel);
const put = (rel, text) => {
  mkdirSync(dirname(path(rel)), { recursive: true });
  writeFileSync(path(rel), text);
};

function exec(cmd, args, cwd = root) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

function commit() {
  exec('git', ['add', '-A']);
  const r = exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'change']);
  if (r.code !== 0) throw new Error(r.out);
}

// The counts of the newest run, as { 'tool rule': count }.
function counts() {
  const rows = readFileSync(path('docs/checks/counts.tsv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t'));
  const last = rows.at(-1)[1];
  return Object.fromEntries(rows.filter((r) => r[1] === last).map(([, , tool, rule, count]) => [tool + ' ' + rule, Number(count)]));
}

// Takes the plan lines of the run before, so each run is read alone.
function takePlanLines() {
  if (!existsSync(path('docs/plans'))) return [];
  const lines = readdirSync(path('docs/plans')).flatMap((f) => readFileSync(path('docs/plans/' + f), 'utf8').split('\n'));
  rmSync(path('docs/plans'), { recursive: true });
  return lines;
}

const takeItems = () => takePlanLines().filter((l) => l.startsWith('- '));

const LIB = `pub fn first(x: Option<u32>) -> u32 {
    x.unwrap()
}

pub fn drop_error() {
    let _ = std::fs::remove_file("a");
}

pub fn lose_cause(s: &str) -> Result<u32, String> {
    return s.parse::<u32>().map_err(|_| "bad".to_string());
}

#[expect(clippy::panic, reason = "the caller checked the state")]
pub fn stop() {
    panic!("stop")
}

#[cfg(test)]
mod tests {
    #[test]
    fn unwraps() {
        Some(1).unwrap();
    }
}
`;

beforeAll(() => {
  if (!hasClippy) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'periodic-checks-')));
  put('.gitignore', 'target/\n');
  put('.github/periodic-checks.json', JSON.stringify({ rust: { dir: 'svc' }, exclude: ['svc/src/generated.rs'] }));
  // time 0.1.43 has the vulnerability RUSTSEC-2020-0071. The lint levels here and in
  // the source, the denied warnings, and clippy.toml, where an unknown key is an error, stand for a
  // repository's own CI settings. None of them may change the result.
  put(
    'svc/Cargo.toml',
    `[package]
name = "svc"
version = "0.1.0"
edition = "2024"
publish = false

[dependencies]
time = "=0.1.43"

[lints.clippy]
unwrap_used = "deny"
map_err_ignore = "allow"
needless_return = "deny"
missing_docs_in_private_items = "deny"
`,
  );
  put('svc/clippy.toml', 'no-such-key = true\n');
  put('svc/.cargo/config.toml', '[build]\nwarnings = "deny"\n');
  put('svc/src/lib.rs', 'pub mod generated;\n' + LIB);
  put('svc/src/generated.rs', 'pub fn generated(x: Option<u32>) -> u32 {\n    x.unwrap()\n}\n');
  // The binary compiles the module a second time.
  put('svc/src/main.rs', 'mod generated;\nmod shared;\nfn main() {\n    println!("{} {}", generated::generated(Some(1)), shared::shared(Some(1)));\n}\n');
  put('svc/src/shared.rs', '#![deny(clippy::expect_used)]\npub fn shared(x: Option<u32>) -> u32 {\n    x.expect("set")\n}\n');
  appendFileSync(path('svc/src/lib.rs'), 'pub mod shared;\n');
  exec('git', ['init', '-q']);
  const lock = exec('cargo', ['generate-lockfile'], path('svc'));
  if (lock.code !== 0) throw new Error(lock.out);
  commit();
}, TIMEOUT);

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

test.skipIf(!hasClippy)('the first run counts the fixed rules and reports only the advisory', () => {
  const r = exec('node', [RUN, 'run']);
  expect(r.out).toContain('languages: rust');
  expect(r.code).toBe(0);
  const got = counts();
  expect(got).toMatchObject({
    'clippy clippy::unwrap_used': 1,
    'clippy clippy::expect_used': 1,
    'clippy clippy::let_underscore_must_use': 1,
    'clippy clippy::map_err_ignore': 1,
    'clippy clippy::panic': 0,
    'cargo-deny vulnerability': 1,
    'cargo-deny yanked': 0,
  });
  expect(Object.keys(got)).not.toContain('clippy clippy::needless_return');
  expect(Object.keys(got)).not.toContain('clippy clippy::missing_docs_in_private_items');
  expect(existsSync(path('docs/NEXT.md'))).toBe(false);
  const lines = takePlanLines();
  expect(lines.slice(0, 2)).toEqual(['# Periodic checks ' + new Date().toISOString().slice(0, 10), 'Status: queued']);
  const items = lines.filter((l) => l.startsWith('- '));
  expect(items).toHaveLength(1);
  expect(items[0]).toContain('cargo-deny, RUSTSEC-2020-0071, `svc/Cargo.lock`, time@0.1.43');
}, TIMEOUT);

test.skipIf(!hasClippy)('a later run reports a new finding with the message of an old one, and not the moved old one', () => {
  put('svc/src/lib.rs', '\npub fn second(y: Option<u32>) -> u32 {\n    y.unwrap()\n}\n' + readFileSync(path('svc/src/lib.rs'), 'utf8'));
  commit();
  expect(exec('node', [RUN, 'run']).code).toBe(0);
  expect(counts()['clippy clippy::unwrap_used']).toBe(2);
  const items = takeItems().filter((l) => l.startsWith('- clippy'));
  expect(items).toHaveLength(1);
  expect(items[0]).toContain('clippy::unwrap_used, `svc/src/lib.rs:3`');
}, TIMEOUT);

test.skipIf(!hasClippy)('an advisory ignored in deny.toml is no work item', () => {
  put('svc/deny.toml', '[advisories]\nignore = [{ id = "RUSTSEC-2020-0071", reason = "no local time is read" }]\n');
  commit();
  expect(exec('node', [RUN, 'run']).code).toBe(0);
  expect(counts()['cargo-deny vulnerability']).toBe(0);
  expect(takeItems()).toEqual([]);
}, TIMEOUT);

// cargo-deny exits 1 both when it finds an advisory and when it cannot run.
test.skipIf(!hasClippy)('a cargo-deny that cannot run fails the run', () => {
  put('svc/deny.toml', '[advisories]\nno-such-key = 1\n');
  commit();
  const r = exec('node', [RUN, 'run']);
  expect(r.code).not.toBe(0);
  expect(r.out).toContain('no-such-key');
}, TIMEOUT);
