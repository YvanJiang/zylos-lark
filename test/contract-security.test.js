import assert from 'node:assert/strict';
import test from 'node:test';

import {
  constantTimeTextEqual,
  isValidRfc3339Timestamp,
  requireOpaqueString,
  toRfc3339,
} from '../src/lib/contract-security.js';
import { createLarkCompatibilityEvidence } from './helpers/public-contract-compatibility.js';

test('Lark independently proves the current Core public contract matrix', {
  skip: !process.env.ZYLOS_CORE_PUBLIC_CONTRACTS_DIR,
}, async () => {
  const evidence = await createLarkCompatibilityEvidence();
  assert.equal(evidence.repository, 'zylos-lark');
  console.log(`ZYLOS_CONTRACT_COMPATIBILITY_EVIDENCE=${JSON.stringify(evidence)}`);
});

test('shared timestamp handling keeps platform normalization separate from contract validation', () => {
  assert.equal(toRfc3339('platform timestamp', '1784437440000'), '2026-07-19T05:04:00.000Z');
  assert.equal(isValidRfc3339Timestamp('2026-07-19T05:04:00Z'), true);
  assert.equal(isValidRfc3339Timestamp('2026-02-30T05:04:00Z'), false);
  assert.equal(isValidRfc3339Timestamp('2026-07-19 05:04:00'), false);
});

test('shared constant-time comparison preserves exact text identity', () => {
  assert.equal(constantTimeTextEqual('full original text', 'full original text'), true);
  assert.equal(constantTimeTextEqual('full original text', 'full original text '), false);
});

test('shared opaque strings reject malformed Unicode as well as controls', () => {
  assert.equal(requireOpaqueString('id', 'well-formed-😀'), 'well-formed-😀');
  assert.throws(() => requireOpaqueString('id', 'bad-\ud800'), /opaque string/iu);
  assert.throws(() => requireOpaqueString('id', 'bad\ncontrol'), /opaque string/iu);
});
