#!/usr/bin/env node

import { spawnSync } from 'node:child_process';

const suites = Object.freeze([
  ['contract-security', 'test/contract-security.test.js'],
  ['inbound-envelope', 'test/inbound-envelope.test.js'],
  ['delivery-renderer', 'test/delivery-renderer.test.js'],
  ['interaction-adapter', 'test/interaction-adapter.test.js'],
]);

const result = spawnSync(process.execPath, [
  '--test',
  ...suites.map(([, testFile]) => testFile),
], {
  cwd: process.cwd(),
  env: process.env,
  encoding: 'utf8',
});

if (result.status !== 0) {
  process.stderr.write(result.stderr || 'Lark deterministic acceptance failed.\n');
  process.exitCode = 1;
} else {
  const evidence = Object.freeze({
    evidence_schema_version: 1,
    global: '45/49',
    status: 'passed',
    real_platform: false,
    release_ready: false,
    suites: Object.freeze(suites.map(([name]) => name)),
  });
  process.stdout.write(`ZYLOS_LARK_DETERMINISTIC_ACCEPTANCE=${JSON.stringify(evidence)}\n`);
}
