const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const path = require('path');
const { getScope, formatOutputs } = require('./ci-scope');

const scope = (files, exists = () => true) => getScope(files, exists);
const SPEC = 'e2e/tests/boards/boards.spec.ts';

const assertEverything = (files) => {
  const s = scope(files);
  assert.deepEqual([s.code, s.app, s.e2e, s.specs], [true, true, true, []], `${files}`);
  assert.equal(s.shards.length, 8);
};

test('app code, unknown paths and an empty diff run everything', () => {
  for (const file of [
    'src/app/a.ts',
    'package-lock.json',
    'brand-new-folder/a.ts',
    '.github/workflows/ci.yml',
    '.github/actions/setup-e2e/action.yml',
    'e2e/utils/fake-google-drive.ts',
    'e2e/tests/mobile/mobile-webkit-smoke.spec.ts',
  ]) {
    assertEverything([file]);
  }
  assertEverything([]);
});

test('Electron files the web app imports count as app code', () => {
  assertEverything(['electron/shared-with-frontend/idle.const.ts']);
  assertEverything(['electron/electronAPI.d.ts']);
  assertEverything(['electron/mcp/mcp-tools.ts']);
});

test('the web app and E2E specs import no file that runs nothing', () => {
  const root = path.join(__dirname, '..');
  const imports = execFileSync(
    'git',
    [
      'grep',
      '-oE',
      "(from|import\\(|import|require\\() ?'\\.[^']*/(electron|android|ios|super-sync-server)/[^']+'",
      '--',
      'src/*.ts',
      'e2e/tests/*.ts',
    ],
    { cwd: root, encoding: 'utf8' },
  );
  const targets = imports
    .trim()
    .split('\n')
    .map((line) => {
      const [, file, target] = line.match(/^([^:]+):.*'([^']+)'$/);
      return path.posix.join(path.posix.dirname(file), target);
    })
    .filter((t) => /^(electron|android|ios|packages\/super-sync-server)\//.test(t));
  assert.ok(targets.length > 10, 'the search finds the known imports');
  assert.deepEqual(
    targets.filter((t) => !scope([t]).app),
    [],
  );
});

test('docs and other workflows run nothing', () => {
  const s = scope(['docs/a.png', 'README.md', '.github/workflows/build.yml']);
  assert.deepEqual([s.code, s.app, s.e2e], [false, false, false]);
});

test('code that never reaches the web app runs nothing', () => {
  const s = scope([
    'android/app/A.java',
    'ios/App/A.swift',
    'electron/main.ts',
    'packages/super-sync-server/src/a.ts',
  ]);
  assert.deepEqual([s.code, s.app, s.e2e], [false, false, false]);
});

test('spec-only changes run just those specs', () => {
  const s = scope([SPEC, 'docs/repository-map.md', 'electron/main.ts']);
  assert.deepEqual([s.code, s.app, s.e2e], [true, false, true]);
  assert.deepEqual([s.specs, s.shards], [['boards/boards.spec.ts'], [1]]);
});

test('one app file next to a spec runs everything', () => {
  assertEverything([SPEC, 'src/app/a.ts']);
});

test('deleted specs are left out', () => {
  const s = scope([SPEC], () => false);
  assert.deepEqual([s.code, s.e2e], [true, false]);
});

test('many changed specs use all shards', () => {
  const s = scope(Array.from({ length: 6 }, (_, i) => `e2e/tests/a/${i}.spec.ts`));
  assert.deepEqual([s.specs.length, s.shards.length], [6, 8]);
});

test('outputs are single lines the workflow can parse', () => {
  assert.equal(
    formatOutputs(scope([SPEC])),
    'code=true\napp=false\ne2e=true\ne2e_specs=boards/boards.spec.ts\ne2e_shards=[1]',
  );
});
