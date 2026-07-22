#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as lark from '@larksuiteoapi/node-sdk';

import {
  GLOBAL45_REAL_CASES,
  buildLarkRealPlatformEvidence,
} from '../lib/lark-real-platform-acceptance.js';

const REQUIRED_CORE_SHA = 'b19b7e9cbb30ca9da25bcb049c8b7f0b6fa5a907';

function coreMatches(coreDirectory) {
  if (!coreDirectory || !fs.existsSync(path.join(coreDirectory, '.git'))) return false;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: coreDirectory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() === REQUIRED_CORE_SHA;
  } catch {
    return false;
  }
}

function detectPrerequisites() {
  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
  return {
    app_credentials: Boolean(process.env.LARK_APP_ID && process.env.LARK_APP_SECRET),
    dedicated_operator: Boolean(process.env.ZYLOS_LARK_ACCEPTANCE_OPERATOR_OPEN_ID),
    websocket_events: process.env.ZYLOS_LARK_ACCEPTANCE_WEBSOCKET === '1',
    card_callback: process.env.ZYLOS_LARK_ACCEPTANCE_CARD_CALLBACK === '1'
      && Boolean(process.env.ZYLOS_LARK_ACTION_SECRET),
    disposable_chat_cleanup: process.env.ZYLOS_LARK_ACCEPTANCE_ALLOW_DISPOSABLE_CLEANUP === '1',
    core_integration: coreMatches(process.env.ZYLOS_CORE_INTEGRATION_DIR),
    node_sqlite: nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5),
  };
}

const prerequisites = detectPrerequisites();
let evidence;
if (Object.values(prerequisites).every(Boolean)) {
  try {
    const { runLarkRealPlatformSession } = await import('../lib/lark-real-platform-session.js');
    if (process.stdin.isTTY) throw new TypeError('protected observation input is required');
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new TypeError('protected observation input is too large');
      chunks.push(chunk);
    }
    if (size === 0) throw new TypeError('protected observation input is required');
    const observations = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    execFileSync(process.execPath, ['scripts/verify-lark-platform-deterministic-acceptance.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ZYLOS_CORE_PUBLIC_CONTRACTS_DIR: path.join(
          process.env.ZYLOS_CORE_INTEGRATION_DIR,
          'contracts/public',
        ),
      },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    const client = new lark.Client({
      appId: process.env.LARK_APP_ID,
      appSecret: process.env.LARK_APP_SECRET,
      appType: lark.AppType.SelfBuild,
      domain: lark.Domain.Lark,
      loggerLevel: lark.LoggerLevel.fatal,
    });
    const caseResults = await runLarkRealPlatformSession({
      appId: process.env.LARK_APP_ID,
      appSecret: process.env.LARK_APP_SECRET,
      operatorOpenId: process.env.ZYLOS_LARK_ACCEPTANCE_OPERATOR_OPEN_ID,
      actionSecret: process.env.ZYLOS_LARK_ACTION_SECRET,
      coreDirectory: process.env.ZYLOS_CORE_INTEGRATION_DIR,
      client,
      observations,
      deterministicGatePassed: true,
    });
    evidence = buildLarkRealPlatformEvidence({ prerequisites, caseResults });
  } catch {
    evidence = buildLarkRealPlatformEvidence({
      prerequisites,
      caseResults: GLOBAL45_REAL_CASES.map(({ id }) => ({
        case: id,
        status: 'failed',
        real_platform: true,
        proof: 'live_session_failed',
      })),
    });
  }
} else {
  evidence = buildLarkRealPlatformEvidence({ prerequisites, caseResults: [] });
}

process.stdout.write(`ZYLOS_LARK_REAL_PLATFORM_EVIDENCE=${JSON.stringify(evidence)}\n`);
if (process.argv.slice(2).includes('--require-live') && !evidence.release_ready) {
  process.exitCode = 1;
}
