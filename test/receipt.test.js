import test from 'node:test';
import assert from 'node:assert/strict';
import { exportPublicKey, LIMITS, ReceiptError, sealReceipt, validateReceipt, verifyReceipt, ZERO_HASH } from '../src/index.js';
import { OTHER_PRIVATE_KEY, PRIVATE_KEY } from './helpers.js';

const PUB = exportPublicKey(PRIVATE_KEY);
const body = (extra = {}) => ({
  v: 1,
  agent_id: 'agt_1',
  stream: 'main',
  seq: 0,
  ts: '2026-12-01T10:00:00.000Z',
  prev_hash: ZERO_HASH,
  action: { type: 'tool_call', name: 'payments.refund', phase: 'intent' },
  ...extra,
});

test('a minimal receipt seals and verifies', () => {
  const r = sealReceipt(body(), PRIVATE_KEY);
  assert.match(r.hash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(validateReceipt(r), []);
  assert.deepEqual(verifyReceipt(r, PUB), { ok: true });
});

test('every optional field is accepted', () => {
  const r = sealReceipt(body({
    seq: 3,
    action: { type: 'tool_call', name: 'payments.refund', phase: 'result', target: 'stripe', ref: 2 },
    status: 'ok',
    input_digest: `sha256:${'a'.repeat(64)}`,
    output_digest: `hmac-sha256:${'b'.repeat(64)}`,
    approver: { kind: 'human', id: 'user_1' },
    session: 'ticket-1',
    content: { input: { x: 1 }, output: 'done' },
    meta: { region: 'eu' },
  }), PRIVATE_KEY);
  assert.deepEqual(verifyReceipt(r, PUB), { ok: true });
});

test('changing any field after sealing is detected', () => {
  const r = sealReceipt(body({ meta: { amount: 10 } }), PRIVATE_KEY);
  const changes = [
    { ...r, seq: 1 },
    { ...r, ts: '2026-12-01T10:00:00.001Z' },
    { ...r, action: { ...r.action, name: 'payments.charge' } },
    { ...r, meta: { amount: 1000 } },
    { ...r, agent_id: 'agt_2' },
    { ...r, prev_hash: `sha256:${'1'.repeat(64)}` },
  ];
  for (const changed of changes) assert.equal(verifyReceipt(changed, PUB).code, 'hash_mismatch');
});

test('re-hashing after a change is caught by the signature', () => {
  const r = sealReceipt(body(), PRIVATE_KEY);
  const forged = sealReceipt({ ...body(), action: { ...r.action, name: 'other' } }, OTHER_PRIVATE_KEY);
  assert.equal(verifyReceipt(forged, PUB).code, 'bad_signature');
  assert.equal(verifyReceipt({ ...r, sig: forged.sig }, PUB).code, 'bad_signature');
});

test('validation catches malformed receipts', () => {
  const cases = [
    [{ ...body(), extra: 1 }, /unknown field "extra"/],
    [{ ...body(), v: 2 }, /v must be 1/],
    [{ ...body(), agent_id: '' }, /agent_id/],
    [{ ...body(), agent_id: 'has space' }, /agent_id/],
    [{ ...body(), seq: -1 }, /seq/],
    [{ ...body(), seq: 1.5 }, /seq/],
    [{ ...body(), ts: '2026-12-01T10:00:00Z' }, /ts must/],
    [{ ...body(), ts: '2026-02-30T10:00:00.000Z' }, /ts must/],
    [{ ...body(), prev_hash: 'sha256:abc' }, /prev_hash/],
    [{ ...body(), action: { type: 'hack', name: 'x', phase: 'intent' } }, /action.type/],
    [{ ...body(), action: { type: 'tool_call', name: '', phase: 'intent' } }, /action.name/],
    [{ ...body(), action: { type: 'tool_call', name: 'a\nb', phase: 'intent' } }, /action.name/],
    [{ ...body(), action: { type: 'tool_call', name: 'x', phase: 'later' } }, /action.phase/],
    [{ ...body(), action: { type: 'tool_call', name: 'x', phase: 'result', extra: 1 } }, /action.extra/],
    [{ ...body({ seq: 2 }), action: { type: 'tool_call', name: 'x', phase: 'result', ref: 2 } }, /earlier receipt/],
    [{ ...body(), status: 'maybe' }, /status/],
    [{ ...body(), input_digest: 'md5:abc' }, /input_digest/],
    [{ ...body(), approver: 'bob' }, /approver/],
    [{ ...body(), approver: { kind: 'boss', id: 'x' } }, /approver.kind/],
    [{ ...body(), session: 'a b' }, /session/],
    [{ ...body(), meta: [] }, /meta must be an object/],
    [{ ...body(), meta: { big: 'x'.repeat(LIMITS.metaBytes) } }, /meta must be at most/],
    [{ ...body(), meta: { n: NaN } }, /finite/],
    [{ ...body(), content: { other: 1 } }, /content must be/],
  ];
  for (const [receipt, pattern] of cases) {
    const problems = validateReceipt(receipt, { sealed: false });
    assert.ok(problems.some((p) => pattern.test(p)), `${pattern} not in ${JSON.stringify(problems)}`);
  }
  assert.deepEqual(validateReceipt(null), ['receipt must be an object']);
  assert.ok(validateReceipt(body()).some((p) => /hash/.test(p)), 'sealed receipts need hash and sig');
  assert.ok(validateReceipt({ ...body(), hash: 'x' }, { sealed: false }).some((p) => /must not have/.test(p)));
});

test('sealReceipt refuses invalid bodies', () => {
  assert.throws(() => sealReceipt({ ...body(), seq: -5 }, PRIVATE_KEY), (err) => err instanceof ReceiptError && err.code === 'invalid_receipt');
});

test('verifyReceipt reports shape problems instead of throwing', () => {
  assert.equal(verifyReceipt({ nonsense: true }, PUB).code, 'invalid_shape');
  assert.equal(verifyReceipt('string', PUB).code, 'invalid_shape');
});
