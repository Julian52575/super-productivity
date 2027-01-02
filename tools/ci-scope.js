#!/usr/bin/env node
/**
 * Decides which CI jobs a PR needs and prints them as GitHub job outputs.
 * This fork deploys only the web app, so code that never reaches it runs nothing.
 * Reads changed paths on stdin, one per line; `--all` selects everything.
 *
 * Unknown paths count as app code, so a new folder runs too much, never too little.
 */
const fs = require('fs');
const path = require('path');

const MAX_SPECS_IN_ONE_JOB = 5;
const FULL_SHARDS = 8;

const classify = (file) => {
  // ci.yml has no other test than running all of its jobs.
  if (file === '.github/workflows/ci.yml') return 'app';
  if (/^docs\/|\.md$|^\.github\/workflows\//.test(file)) return 'none';
  // The web app or its specs import these.
  if (/^electron\/(shared-with-frontend\/|mcp\/|electronAPI)/.test(file)) return 'app';
  if (file.startsWith('android/app/src/test/resources/')) return 'app';
  if (/^(android|ios|electron|packages\/super-sync-server)\//.test(file)) return 'none';
  // The WebKit smoke spec runs in its own job, not in the shards.
  if (/^e2e\/tests\/.+\.spec\.ts$/.test(file) && !file.includes('mobile-webkit-smoke')) {
    return 'spec';
  }
  return 'app';
};

const shardList = (count) => Array.from({ length: count }, (_, i) => i + 1);

/** `exists` tells changed specs from deleted ones, which have nothing to run. */
const getScope = (files, exists) => {
  const kinds = new Set(files.map(classify));
  // An empty diff runs everything rather than passing on nothing.
  if (!files.length || kinds.has('app')) {
    return {
      code: true,
      app: true,
      e2e: true,
      specs: [],
      shards: shardList(FULL_SHARDS),
    };
  }
  const specs = files.filter((f) => classify(f) === 'spec' && exists(f));
  return {
    code: kinds.has('spec'),
    app: false,
    e2e: specs.length > 0,
    specs: specs.map((f) => f.replace('e2e/tests/', '')),
    shards: shardList(specs.length > MAX_SPECS_IN_ONE_JOB ? FULL_SHARDS : 1),
  };
};

const formatOutputs = ({ code, app, e2e, specs, shards }) =>
  [
    `code=${code}`,
    `app=${app}`,
    `e2e=${e2e}`,
    `e2e_specs=${specs.join(',')}`,
    `e2e_shards=${JSON.stringify(shards)}`,
  ].join('\n');

if (require.main === module) {
  const files = process.argv.includes('--all')
    ? []
    : fs.readFileSync(0, 'utf8').split('\n').filter(Boolean);
  const root = path.join(__dirname, '..');
  console.log(formatOutputs(getScope(files, (f) => fs.existsSync(path.join(root, f)))));
}

module.exports = { getScope, formatOutputs };
