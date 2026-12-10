#!/usr/bin/env node
// Weekly periodic checks: fixed rule lists per language, per-rule counts appended to a TSV for the
// trend, and only the findings, import cycles, and Core joins new since the last run written as a
// work item. Rules: the periodic code checks practice in the owner's knowledge vault.
//
// Run it from the root of the repository to check:
//
//   node <this file> skip        prints skip=true when no commit but the bot's own landed since the last run
//   node <this file> languages   prints which languages the repository has and where its Go module and Cargo workspace are
//   node <this file> run         runs every tool and writes the counts, the last outputs, and any work item
//
// The repository's optional CONFIG file sets what differs per repository: excluded globs, the
// Python sources, the directories whose node_modules the type-aware rules read, the Go module
// directory, the Cargo workspace directory, and the language list. The npm tools come from this
// directory's lockfile (npm ci), the Python tools from uvx, the Go tools from go run, and cargo-deny
// from its release archive, at the pins below. Clippy comes from the repository's own Rust toolchain.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = process.cwd();
const BIN = join(HERE, 'node_modules', '.bin');
const DSM_EXTRACT = join(HERE, '..', 'dsm-extract');
const RUFF = 'ruff@0.17.6';
const BANDIT = 'bandit==1.9.4';
const GOLANGCI_LINT = 'github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.15.0';
const GOVULNCHECK = 'golang.org/x/vuln/cmd/govulncheck@v1.10.0';
const CARGO_DENY = {
  version: '0.22.3',
  builds: {
    'linux-x64': { target: 'x86_64-unknown-linux-musl', sha256: 'f035cdae94653ba549241b4ef9e442b35649e9f7f5c1ee462381571763a9ff8c' },
    'linux-arm64': { target: 'aarch64-unknown-linux-musl', sha256: '7058ed596d0c395c793f8b9da2a5f9c1701bcf80988bead0e3774b30fc15b68d' },
    'darwin-arm64': { target: 'aarch64-apple-darwin', sha256: 'be9bf38764d7b87998a27cd1897e507161bd6ac18fca12609cb292b6853ba4c9' },
  },
};
const BOT = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' };

const CONFIG = '.github/periodic-checks.json';
const CHECKS_DIR = 'docs/checks';
const COUNTS = CHECKS_DIR + '/counts.tsv';
const LAST = CHECKS_DIR + '/last';
const NEXT_INDEX = 'docs/NEXT.md';
const COUNTS_HEADER = 'date\tcommit\ttool\trule\tcount';

// Test, vendored, and generated files of any repository, left out of every tool. The check
// outputs would otherwise count as duplication. The repository's CONFIG adds its own globs.
const COMMON_EXCLUDED = [
  CHECKS_DIR + '/**',
  '**/*.test.*',
  '**/*.spec.*',
  '**/test_*.py',
  '**/conftest.py',
  '**/*_test.go',
  '**/testdata/**',
  '**/tests.rs',
  '**/tests/**/*.rs',
  '**/benches/**/*.rs',
  '**/vendor/**',
  '**/dist/**',
  '**/node_modules/**',
  '**/pnpm-lock.yaml',
  '**/package-lock.json',
  '**/uv.lock',
  '**/Cargo.lock',
  '.comment-lint-baseline.json',
];

const LANGUAGES = {
  typescript: /\.[cm]?[jt]sx?$/,
  python: /\.py$/,
};

const OXLINT_RULES = [
  'no-empty',
  'no-useless-catch',
  'typescript/no-floating-promises',
  'typescript/only-throw-error',
  'typescript/no-misused-promises',
  'import/no-cycle',
];
const RUFF_SELECT = ['BLE001', 'E722', 'S110', 'S112', 'TRY'];
const RUFF_FIXED_CODES = RUFF_SELECT.filter((c) => /\d$/.test(c));
const GOLANGCI_LINTERS = ['errcheck', 'nilerr', 'errorlint', 'wrapcheck', 'staticcheck', 'gosec', 'dupl'];
const CLIPPY_RULES = [
  'clippy::expect_used',
  'clippy::let_underscore_must_use',
  'clippy::map_err_ignore',
  'clippy::panic',
  'clippy::undocumented_unsafe_blocks',
  'clippy::unused_result_ok',
  'clippy::unwrap_used',
  'unused_must_use',
];
const CLIPPY_GROUPS = ['clippy::correctness', 'clippy::suspicious'];
// clippy::all leaves these groups out, and a repository may turn on lints of each.
const CLIPPY_OFF = ['clippy::all', 'clippy::cargo', 'clippy::nursery', 'clippy::pedantic', 'clippy::restriction'];
const ADVISORY_CODES = ['notice', 'unmaintained', 'unsound', 'vulnerability', 'yanked'];
const CYCLE_RULE = 'reportImportCycles';
const DUPLICATION_RULE = 'duplicated-lines-percentage';

function readConfig() {
  const config = existsSync(at(CONFIG)) ? JSON.parse(readFileSync(at(CONFIG), 'utf8')) : {};
  return {
    excluded: [...COMMON_EXCLUDED, ...(config.exclude ?? [])],
    languages: config.languages ?? null,
    typescriptInstalled: config.typescript?.installed ?? [],
    pythonSources: config.python?.sources ?? ['.'],
    pythonImportRoot: config.python?.importRoot ?? '.',
    goDir: config.go?.dir ?? '.',
    rustDir: config.rust?.dir ?? '.',
  };
}

function sh(cmd, args, { env = {}, cwd = ROOT } = {}) {
  const started = Date.now();
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1 << 30,
    // Go reads the working directory from PWD when PWD names it, so an inherited PWD through a
    // symlink, such as /tmp on macOS, would differ from the path git prints, and golangci-lint's
    // --new-from-rev would then match no changed line.
    env: { ...process.env, PWD: cwd, ...env },
  });
  if (r.error) throw r.error;
  // Each tool exits 1 when it reports a finding.
  if (r.status !== 0 && r.status !== 1) {
    throw new Error(cmd + ' ' + args.join(' ') + ' exited ' + r.status + '\n' + r.stderr + r.stdout);
  }
  // Ruff, Pyright, and govulncheck print absolute paths. Repository-relative ones compare across machines.
  const relative = (text) => text.split(ROOT + '/').join('');
  return { out: relative(r.stdout), err: relative(r.stderr), ms: Date.now() - started };
}

function git(...args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return { ok: r.status === 0, out: r.stdout.trim() };
}

const at = (p) => join(ROOT, p);
const lastPath = (name) => LAST + '/' + name;
const excludedBy = (globs) => (path) => globs.some((g) => matchesGlob(path, g));

function readLast(name) {
  return existsSync(at(lastPath(name))) ? JSON.parse(readFileSync(at(lastPath(name)), 'utf8')) : null;
}

function writeLast(name, text) {
  mkdirSync(at(LAST), { recursive: true });
  writeFileSync(at(lastPath(name)), text);
}

function readCounts() {
  if (!existsSync(at(COUNTS))) return [];
  return readFileSync(at(COUNTS), 'utf8')
    .split('\n')
    .slice(1)
    .filter(Boolean)
    .map((line) => {
      const [date, commit, tool, rule, count] = line.split('\t');
      return { date, commit, tool, rule, count };
    });
}

const oneLine = (s) => s.replace(/\s*\n\s*/g, ' ').trim();

// A rule keeps a row after its findings are gone, so the trend shows the drop to zero.
function tally(fixedRules, previousRows, tool, foundRules) {
  const counts = new Map(fixedRules.map((r) => [r, 0]));
  for (const row of previousRows) if (row.tool === tool) counts.set(row.rule, 0);
  for (const r of foundRules) counts.set(r, (counts.get(r) ?? 0) + 1);
  return counts;
}

function newOnly(current, previous, key) {
  if (previous === null) return [];
  const seen = new Set(previous.map(key));
  return current.filter((f) => !seen.has(key(f)));
}

// Oxlint codes read "typescript(no-floating-promises)"; the CLI names that rule
// "typescript/no-floating-promises", and an ESLint core rule by its bare name.
function oxlintRule(code) {
  const [, plugin, name] = /^([\w-]+)\((.+)\)$/.exec(code);
  return plugin === 'eslint' ? name : plugin + '/' + name;
}

// Both tools report one cycle once per member file, each list starting at that file. Rotating the
// list to start at its smallest path gives one key per cycle.
function cycleKeys(fileLists) {
  const cycles = new Map();
  for (const files of fileLists) {
    const start = files.indexOf([...files].sort()[0]);
    const chain = [...files.slice(start), ...files.slice(0, start)];
    cycles.set([...chain, chain[0]].join(' -> '), chain);
  }
  return cycles;
}

function newCycleItems(cycles, previous, tool, rule) {
  if (previous === null) return [];
  return [...cycles]
    .filter(([key]) => !previous.has(key))
    .map(([key, chain]) => ({ tool, rule, where: chain[0], message: 'import cycle: ' + key }));
}

const OXLINT_CYCLE_RULE = 'import/no-cycle';

// The no-cycle message is the same for every cycle. The note names the other files of the cycle.
function oxlintCycles(diagnostics) {
  return cycleKeys(
    diagnostics
      .filter((d) => oxlintRule(d.code) === OXLINT_CYCLE_RULE)
      .map((d) => [d.filename, ...[...(d.note ?? '').matchAll(/\(([^()]+)\)/g)].map((m) => m[1])]),
  );
}

function oxlint({ previousRows, config }) {
  const previous = readLast('oxlint.json');
  const run = sh(
    join(BIN, 'oxlint'),
    [
      '--type-aware',
      '--import-plugin',
      '--disable-nested-config',
      '-A',
      'all',
      ...OXLINT_RULES.flatMap((r) => ['-D', r]),
      '--format',
      'json',
      ...config.excluded.flatMap((g) => ['--ignore-pattern', g]),
      '.',
    ],
    { env: { OXLINT_TSGOLINT_PATH: join(BIN, 'tsgolint') } },
  );
  const output = JSON.parse(run.out);
  const found = output.diagnostics;
  // Oxlint prints diagnostics in thread completion order. Sorted, two runs diff only by their findings.
  const position = (d) => [d.filename, String(d.labels?.[0]?.span?.offset ?? 0).padStart(9, '0'), d.code].join('\0');
  found.sort((a, b) => position(a).localeCompare(position(b)));
  writeLast('oxlint.json', JSON.stringify(output, null, 2) + '\n');
  const findings = found.filter((d) => oxlintRule(d.code) !== OXLINT_CYCLE_RULE);
  const cycles = oxlintCycles(found);
  const key = (d) => [d.code, d.filename, d.message].join('\0');
  const previousFindings = previous?.diagnostics.filter((d) => oxlintRule(d.code) !== OXLINT_CYCLE_RULE) ?? null;
  const items = [
    ...newOnly(findings, previousFindings, key).map((d) => ({
      tool: 'oxlint',
      rule: oxlintRule(d.code),
      where: d.filename + ':' + (d.labels?.[0]?.span?.line ?? 1),
      message: oneLine(d.message),
    })),
    ...newCycleItems(cycles, previous && oxlintCycles(previous.diagnostics), 'oxlint', OXLINT_CYCLE_RULE),
  ];
  const counts = tally(OXLINT_RULES, previousRows, 'oxlint', findings.map((d) => oxlintRule(d.code)));
  counts.set(OXLINT_CYCLE_RULE, cycles.size);
  return { tool: 'oxlint', counts, items, ms: run.ms };
}

function ruff({ previousRows, config }) {
  const previous = readLast('ruff.json');
  const run = sh('uvx', [
    RUFF,
    'check',
    '--isolated',
    '--select',
    RUFF_SELECT.join(','),
    '--output-format',
    'json',
    '--extend-exclude',
    config.excluded.join(','),
    '.',
  ]);
  const found = JSON.parse(run.out);
  writeLast('ruff.json', run.out);
  const key = (f) => [f.code, f.filename, f.message].join('\0');
  const items = newOnly(found, previous, key).map((f) => ({
    tool: 'ruff',
    rule: f.code,
    where: f.filename + ':' + f.location.row,
    message: f.message,
  }));
  return { tool: 'ruff', counts: tally(RUFF_FIXED_CODES, previousRows, 'ruff', found.map((f) => f.code)), items, ms: run.ms };
}

function bandit({ previousRows, config }) {
  const args = ['--from', BANDIT, 'bandit', '-q', '-r', ...config.pythonSources, '-x', config.excluded.join(','), '-f', 'json'];
  let items = [];
  let ms = 0;
  // The new-only run reads the last output as its baseline, so it runs before the full run replaces it.
  if (readLast('bandit.json') !== null) {
    const fresh = sh('uvx', [...args, '-b', lastPath('bandit.json')]);
    ms += fresh.ms;
    items = JSON.parse(fresh.out).results.map((f) => ({
      tool: 'bandit',
      rule: f.test_id,
      where: f.filename + ':' + f.line_number,
      message: f.issue_text,
    }));
  }
  const run = sh('uvx', args);
  ms += run.ms;
  writeLast('bandit.json', run.out);
  const found = JSON.parse(run.out).results;
  return { tool: 'bandit', counts: tally([], previousRows, 'bandit', found.map((f) => f.test_id)), items, ms };
}

// The message lists the cycle's files, one per line after the first.
function pyrightCycles(output) {
  return cycleKeys(
    output.generalDiagnostics
      .filter((d) => d.rule === CYCLE_RULE)
      .map((d) => d.message.split('\n').slice(1).map((line) => line.trim())),
  );
}

// Type checks off and cycles on: the config asks Pyright for import cycles only. Pyright ignores
// absolute include and exclude paths, so the file sits at ROOT for the run.
const PYRIGHT_CONFIG = '.periodic-checks-pyrightconfig.json';

function writePyrightConfig(config) {
  const body = {
    include: config.pythonSources,
    exclude: config.excluded,
    executionEnvironments: [{ root: config.pythonImportRoot }],
    typeCheckingMode: 'off',
    [CYCLE_RULE]: 'error',
    reportMissingImports: 'none',
    reportMissingModuleSource: 'none',
    reportInvalidTypeForm: 'none',
  };
  writeFileSync(at(PYRIGHT_CONFIG), JSON.stringify(body, null, 2) + '\n');
}

function pyright({ previousRows, config }) {
  const previous = readLast('pyright.json');
  writePyrightConfig(config);
  let run;
  try {
    run = sh(join(BIN, 'pyright'), ['--outputjson', '-p', PYRIGHT_CONFIG]);
  } finally {
    rmSync(at(PYRIGHT_CONFIG));
  }
  const cycles = pyrightCycles(JSON.parse(run.out));
  writeLast('pyright.json', run.out);
  const items = newCycleItems(cycles, previous && pyrightCycles(previous), 'pyright', CYCLE_RULE);
  const counts = tally([CYCLE_RULE], previousRows, 'pyright', []);
  counts.set(CYCLE_RULE, cycles.size);
  return { tool: 'pyright', counts, items, ms: run.ms };
}

function jscpd({ lastCommit, config }) {
  const args = ['--reporters', 'json', '--silent', '--ignore', config.excluded.join(','), '.'];
  let items = [];
  let ms = 0;
  if (lastCommit && existsSync(at(lastPath('jscpd')))) {
    const out = mkdtempSync(join(tmpdir(), 'jscpd-new-'));
    ms += sh(join(BIN, 'jscpd'), [...args, '--output', out, '--baseline-from-ref', lastCommit]).ms;
    const report = JSON.parse(readFileSync(join(out, 'jscpd-report.json'), 'utf8'));
    rmSync(out, { recursive: true });
    items = report.duplicates
      .filter((c) => c.isNew)
      .map((c) => ({
        tool: 'jscpd',
        rule: 'clone',
        where: c.firstFile.name + ':' + c.firstFile.start,
        message: c.lines + ' lines duplicated at ' + c.secondFile.name + ':' + c.secondFile.start,
      }));
  }
  rmSync(at(lastPath('jscpd')), { recursive: true, force: true });
  ms += sh(join(BIN, 'jscpd'), [...args, '--output', lastPath('jscpd')]).ms;
  const report = JSON.parse(readFileSync(at(lastPath('jscpd') + '/jscpd-report.json'), 'utf8'));
  const percentage = Math.round(report.statistics.total.percentage * 100) / 100;
  return { tool: 'jscpd', counts: new Map([[DUPLICATION_RULE, percentage]]), items, ms };
}

// Paths from the Go tools are relative to the Go module directory. Prefixed, they are relative to ROOT.
const fromGoDir = (config, path) => (config.goDir === '.' ? path : join(config.goDir, path));

function golangciIssues(config, extra) {
  const run = sh(
    'go',
    [
      'run',
      GOLANGCI_LINT,
      'run',
      '--no-config',
      '--enable-only=' + GOLANGCI_LINTERS.join(','),
      '--tests=false',
      '--max-issues-per-linter=0',
      '--max-same-issues=0',
      '--uniq-by-line=false',
      '--output.json.path=stdout',
      // The stats summary would follow the JSON on stdout.
      '--show-stats=false',
      ...extra,
      './...',
    ],
    { cwd: at(config.goDir) },
  );
  // With --no-config golangci-lint takes no exclude paths, so the excluded globs apply to its output.
  const excluded = excludedBy(config.excluded);
  const output = JSON.parse(run.out);
  output.Issues = (output.Issues ?? []).filter((i) => !excluded(fromGoDir(config, i.Pos.Filename)));
  return { output, ms: run.ms };
}

function golangci({ lastCommit, previousRows, config }) {
  let items = [];
  let ms = 0;
  if (lastCommit && readLast('golangci.json') !== null) {
    const fresh = golangciIssues(config, ['--new-from-rev=' + lastCommit]);
    ms += fresh.ms;
    items = fresh.output.Issues.map((i) => ({
      tool: 'golangci-lint',
      rule: i.FromLinter,
      where: fromGoDir(config, i.Pos.Filename) + ':' + i.Pos.Line,
      message: oneLine(i.Text),
    }));
  }
  const full = golangciIssues(config, []);
  ms += full.ms;
  writeLast('golangci.json', JSON.stringify(full.output, null, 2) + '\n');
  const counts = tally(GOLANGCI_LINTERS, previousRows, 'golangci-lint', full.output.Issues.map((i) => i.FromLinter));
  return { tool: 'golangci-lint', counts, items, ms };
}

// govulncheck -json prints a stream of indented objects. Only a top-level object starts a line with "{".
const jsonStream = (text) => text.split(/^(?=\{)/m).filter((s) => s.trim()).map((s) => JSON.parse(s));

// A finding whose first trace frame names a function is a vulnerable symbol the code calls. One
// without it is a vulnerable package or module the code only imports or requires.
function govulncheck({ config }) {
  const run = sh('go', ['run', GOVULNCHECK, '-json', './...'], { cwd: at(config.goDir) });
  const messages = jsonStream(run.out);
  writeLast('govulncheck.json', JSON.stringify(messages, null, 2) + '\n');
  const findings = messages.filter((m) => m.finding).map((m) => m.finding);
  const called = new Map();
  for (const f of findings) if (f.trace[0].function && !called.has(f.osv)) called.set(f.osv, f);
  const notCalled = new Set(findings.filter((f) => !called.has(f.osv)).map((f) => f.osv));
  const items = [...called.values()].map((f) => {
    const vulnerable = f.trace[0];
    const caller = f.trace.findLast((t) => t.position) ?? vulnerable;
    const symbol = vulnerable.package + '.' + (vulnerable.receiver ? vulnerable.receiver + '.' : '') + vulnerable.function;
    return {
      tool: 'govulncheck',
      rule: f.osv,
      where: caller.position ? fromGoDir(config, caller.position.filename) + ':' + caller.position.line : vulnerable.module,
      message: 'calls ' + symbol + ' in ' + vulnerable.module + '@' + vulnerable.version + ', fixed in ' + (f.fixed_version || 'no release'),
    };
  });
  const counts = new Map([
    ['called', called.size],
    ['not-called', notCalled.size],
  ]);
  return { tool: 'govulncheck', counts, items, always: true, ms: run.ms };
}

// A file that existed at the last run and joins the Core now is a work item. A new file joining it
// is growth, such as a new handler in a router package.
function coreSize({ lastCommit, config }) {
  const previous = readLast('dsm.json');
  const run = sh('go', ['run', '.', '-dir', at(config.goDir)], { cwd: DSM_EXTRACT });
  const dsm = JSON.parse(run.out);
  writeLast('dsm.json', run.out);
  const before = new Set(previous?.core ?? []);
  const items =
    previous === null || !lastCommit
      ? []
      : (dsm.core ?? [])
          .filter((f) => !before.has(f))
          .map((f) => fromGoDir(config, f))
          .filter((f) => git('cat-file', '-e', lastCommit + ':' + f).ok)
          .map((f) => ({ tool: 'dsm-extract', rule: 'core-join', where: f, message: 'joined the Core of ' + dsm.core_size + ' files' }));
  const counts = new Map([
    ['core_share', Math.round(dsm.core_share * 10000) / 10000],
    ['core_size', dsm.core_size],
  ]);
  return { tool: 'dsm-extract', counts, items, ms: run.ms };
}

// Cargo passes the manifest's lint levels before the arguments after "--", so these win over every
// level but forbid: a Clippy lint the manifest forbids is still reported and counted.
// --cap-lints keeps a lint the source denies from ending the build. A lint attribute in the source
// still applies, which is how a finding is suppressed with its reason.
function clippy({ previousRows, config }) {
  const previous = readLast('clippy.json');
  const run = sh(
    'cargo',
    [
      'clippy',
      '--quiet',
      '--workspace',
      '--locked',
      '--message-format=json',
      '--',
      '--cap-lints=warn',
      ...CLIPPY_OFF.flatMap((g) => ['-A', g]),
      ...[...CLIPPY_GROUPS, ...CLIPPY_RULES].flatMap((r) => ['-W', r]),
    ],
    // Clippy looks for clippy.toml from CLIPPY_CONF_DIR up, so the repository's own is not read.
    { cwd: at(config.rustDir), env: { CLIPPY_CONF_DIR: HERE, CARGO_BUILD_WARNINGS: 'warn' } },
  );
  const excluded = excludedBy(config.excluded);
  // A module that two targets of a package compile reports each finding twice.
  const found = new Map();
  for (const line of run.out.split('\n').filter(Boolean)) {
    const { reason, message } = JSON.parse(line);
    const rule = message?.code?.code;
    if (reason !== 'compiler-message' || !(rule?.startsWith('clippy::') || CLIPPY_RULES.includes(rule))) continue;
    const span = message.spans.find((s) => s.is_primary);
    const file = join(config.rustDir, span.file_name);
    if (excluded(file)) continue;
    const finding = { rule, file, line: span.line_start, column: span.column_start, message: message.message, source: span.text.map((t) => t.text.trim()).join(' ') };
    found.set([file, String(span.line_start).padStart(9, '0'), String(span.column_start).padStart(9, '0'), rule].join('\0'), finding);
  }
  // Cargo prints crates in build completion order. Sorted, two runs diff only by their findings.
  const findings = [...found].sort(([a], [b]) => a.localeCompare(b)).map(([, f]) => f);
  writeLast('clippy.json', JSON.stringify(findings, null, 2) + '\n');
  // Most Clippy messages are the same for every finding of a rule, so the source line tells them apart.
  const key = (f) => [f.rule, f.file, f.message, f.source].join('\0');
  const items = newOnly(findings, previous, key).map((f) => ({
    tool: 'clippy',
    rule: f.rule,
    where: f.file + ':' + f.line,
    message: oneLine(f.message),
  }));
  return { tool: 'clippy', counts: tally(CLIPPY_RULES, previousRows, 'clippy', findings.map((f) => f.rule)), items, ms: run.ms };
}

// Runs the pinned cargo-deny from a temporary directory, as uvx and go run do for their tools.
function runCargoDeny(args, options) {
  const build = CARGO_DENY.builds[process.platform + '-' + process.arch];
  if (!build) throw new Error('cargo-deny has no pinned build for ' + process.platform + '-' + process.arch);
  const name = 'cargo-deny-' + CARGO_DENY.version + '-' + build.target;
  const dir = mkdtempSync(join(tmpdir(), 'cargo-deny-'));
  try {
    const archive = join(dir, 'cargo-deny.tar.gz');
    const url = 'https://github.com/EmbarkStudios/cargo-deny/releases/download/' + CARGO_DENY.version + '/' + name + '.tar.gz';
    const download = spawnSync('curl', ['-fsSL', '--retry', '3', '-o', archive, url], { encoding: 'utf8' });
    if (download.status !== 0) throw new Error('download of ' + url + ' failed\n' + download.stderr);
    const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
    if (sha256 !== build.sha256) throw new Error(url + ' has SHA-256 ' + sha256 + ', not the pinned ' + build.sha256);
    const unpack = spawnSync('tar', ['-xzf', archive, '-C', dir], { encoding: 'utf8' });
    if (unpack.status !== 0) throw new Error('tar failed on ' + archive + '\n' + unpack.stderr);
    return sh(join(dir, name, 'cargo-deny'), args, options);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

// cargo-deny reads the repository's deny.toml, since an accepted advisory is recorded there.
function cargoDeny({ previousRows, config }) {
  const run = runCargoDeny(['--locked', '--format', 'json', 'check', 'advisories'], { cwd: at(config.rustDir) });
  const lines = run.err.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  // It exits 1 both on a finding and on a failure to run. Only a finished check prints the summary.
  if (!lines.some((l) => l.type === 'summary')) throw new Error('cargo-deny did not finish\n' + run.err);
  const position = (d) => [d.code, d.advisory?.id ?? '', d.graphs[0].Krate.name, d.graphs[0].Krate.version].join('\0');
  const found = lines
    .filter((l) => l.type === 'diagnostic' && ADVISORY_CODES.includes(l.fields.code))
    .map((l) => l.fields)
    .sort((a, b) => position(a).localeCompare(position(b)));
  writeLast('cargo-deny.json', JSON.stringify(found, null, 2) + '\n');
  const items = found.map((d) => {
    const { name, version } = d.graphs[0].Krate;
    const solution = d.notes?.find((n) => n.startsWith('Solution: '));
    return {
      tool: 'cargo-deny',
      rule: d.advisory?.id ?? d.code,
      // The line cargo-deny prints counts its own package list, not the lines of Cargo.lock.
      where: join(config.rustDir, 'Cargo.lock'),
      message: name + '@' + version + ' ' + d.code + ': ' + oneLine(d.message) + (solution ? '. ' + oneLine(solution) : ''),
    };
  });
  return { tool: 'cargo-deny', counts: tally(ADVISORY_CODES, previousRows, 'cargo-deny', found.map((d) => d.code)), items, always: true, ms: run.ms };
}

function detectLanguages(config) {
  const excluded = excludedBy(config.excluded);
  const files = git('ls-files').out.split('\n').filter((f) => f && !excluded(f));
  const found = {
    typescript: files.some((f) => LANGUAGES.typescript.test(f)),
    python: files.some((f) => LANGUAGES.python.test(f)),
    go: existsSync(at(join(config.goDir, 'go.mod'))),
    rust: existsSync(at(join(config.rustDir, 'Cargo.toml'))),
  };
  if (config.languages) for (const lang of Object.keys(found)) found[lang] &&= config.languages.includes(lang);
  return found;
}

function requireInstalled(path, command) {
  if (!existsSync(path)) throw new Error(path + ' is missing. Run: ' + command);
}

function writeCounts(results, date, commit, previousAll) {
  // A second run on one commit replaces that commit's rows, so the trend keeps one reading per commit.
  const kept = previousAll.filter((r) => r.commit !== commit);
  const fresh = results.flatMap((res) =>
    [...res.counts].sort(([a], [b]) => a.localeCompare(b)).map(([rule, count]) => ({ date, commit, tool: res.tool, rule, count })),
  );
  const lines = [...kept, ...fresh].map((r) => [r.date, r.commit, r.tool, r.rule, r.count].join('\t'));
  mkdirSync(at(CHECKS_DIR), { recursive: true });
  writeFileSync(at(COUNTS), [COUNTS_HEADER, ...lines].join('\n') + '\n');
}

function writeWorkItem(items, date, commit, lastCommit) {
  const path = 'docs/next/periodic-checks-' + date + '.md';
  const since = lastCommit ? ' that the last run, at ' + lastCommit.slice(0, 12) + ', did not report' : '';
  const body = [
    '# Periodic checks ' + date,
    '',
    'Findings, import cycles, and Core joins at ' + commit.slice(0, 12) + since + ', vulnerable symbols the code calls, and advisories on the locked crates. One line each: tool, rule, file:line, message.',
    '',
    ...items.map((i) => '- ' + i.tool + ', ' + i.rule + ', ' + '\x60' + i.where + '\x60' + ', ' + i.message),
    '',
  ];
  mkdirSync(at('docs/next'), { recursive: true });
  writeFileSync(at(path), body.join('\n'));
  if (!existsSync(at(NEXT_INDEX))) {
    console.log(NEXT_INDEX + ' does not exist: wrote ' + path + ' only');
    return path;
  }
  const index = readFileSync(at(NEXT_INDEX), 'utf8');
  if (!index.includes(path)) {
    const line = '- Periodic checks ' + date + ': ' + items.length + ' work items from the weekly run. Detail: ' + '\x60' + path + '\x60' + '.';
    writeFileSync(at(NEXT_INDEX), index.replace(/\n*$/, '\n') + line + '\n');
  }
  return path;
}

function setOutputs(values) {
  const text = Object.entries(values).map(([k, v]) => k + '=' + v + '\n').join('');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
}

function skip() {
  const lastCommit = readCounts().at(-1)?.commit;
  // A commit missing from history, such as one dropped by a force push, makes the log fail: run then.
  const log = lastCommit ? git('log', '--format=%ae', lastCommit + '..HEAD') : { ok: false };
  const authors = log.ok ? log.out.split('\n').filter(Boolean) : [];
  const skipped = log.ok && authors.every((email) => email === BOT.email);
  console.log(skipped ? 'skip: no commit since the last run at ' + lastCommit : 'run: new commits since ' + (lastCommit ?? 'no run yet'));
  setOutputs({ skip: skipped, bot_name: BOT.name, bot_email: BOT.email });
}

function languages() {
  const config = readConfig();
  const found = detectLanguages(config);
  console.log(Object.entries(found).map(([lang, on]) => lang + '=' + on).join(' ') + ' go_dir=' + config.goDir + ' rust_dir=' + config.rustDir);
  setOutputs({ ...found, go_dir: config.goDir, rust_dir: config.rustDir });
}

function runChecks() {
  const config = readConfig();
  const found = detectLanguages(config);
  requireInstalled(BIN, 'npm ci --prefix ' + HERE);
  if (found.typescript) {
    // Without the dependencies the type-aware rules see unresolved types and report less.
    for (const dir of config.typescriptInstalled) requireInstalled(at(join(dir, 'node_modules')), 'the install command of ' + dir);
  }
  const commit = git('rev-parse', 'HEAD').out;
  const date = new Date().toISOString().slice(0, 10);
  const previousAll = readCounts();
  const lastRow = previousAll.filter((r) => r.commit !== commit).at(-1) ?? previousAll.at(-1);
  const lastCommit = lastRow?.commit;
  const previousRows = previousAll.filter((r) => r.commit === lastCommit);
  const ctx = { lastCommit, previousRows, config };

  const checks = [
    ...(found.typescript ? [oxlint] : []),
    ...(found.python ? [ruff, bandit, pyright] : []),
    ...(found.go ? [golangci, govulncheck, coreSize] : []),
    ...(found.rust ? [clippy, cargoDeny] : []),
    jscpd,
  ];
  console.log('languages: ' + Object.keys(found).filter((l) => found[l]).join(', '));
  const results = checks.map((check) => check(ctx));
  writeCounts(results, date, commit, previousAll);

  // With no earlier run everything is the baseline, so nothing is new. A called vulnerable symbol
  // and a crate advisory are work items on every run until they are fixed or ignored.
  const items = results.flatMap((r) => (lastCommit || r.always ? r.items : []));
  for (const r of results) {
    const counts = [...r.counts].map(([rule, n]) => rule + '=' + n).join(' ');
    console.log(r.tool.padEnd(13) + String(r.ms).padStart(7) + ' ms  items=' + r.items.length + '  ' + counts);
  }
  if (items.length === 0) {
    console.log(lastCommit ? 'no new findings since ' + lastCommit : 'baseline run: counts only');
    return;
  }
  console.log(items.length + ' work items: ' + writeWorkItem(items, date, commit, lastCommit));
}

const command = process.argv[2];
if (command === 'skip') skip();
else if (command === 'languages') languages();
else if (command === 'run') runChecks();
else {
  console.error('usage: run.mjs skip|languages|run');
  process.exit(2);
}
