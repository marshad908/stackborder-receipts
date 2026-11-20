import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  contentDigest,
  createRecorder,
  exportPublicKey,
  fileSink,
  memorySink,
  parseJsonl,
  readHead,
  ReceiptError,
  verifyChain,
  wrapTool,
  ZERO_HASH,
} from '../src/index.js';
import { readFile } from 'node:fs/promises';
import { DIGEST_KEY, fakeClock, PRIVATE_KEY, tempDir } from './helpers.js';

const PUB = exportPublicKey(PRIVATE_KEY);
const make = (options = {}) => {
  const sink = memorySink();
  const errors = [];
  const rec = createRecorder({
    agentId: 'agt_test',
    privateKey: PRIVATE_KEY,
    sinks: [sink],
    now: fakeClock(),
    onError: (e) => errors.push(e),
    ...options,
  });
  return { rec, sink, errors };
};

test('records a chain starting at the zero hash', async () => {
  const { rec, sink } = make();
  const r0 = await rec.record({ type: 'note', name: 'first' });
  const r1 = await rec.record({ type: 'note', name: 'second' });
  assert.equal(r0.seq, 0);
  assert.equal(r0.prev_hash, ZERO_HASH);
  assert.equal(r1.prev_hash, r0.hash);
  assert.equal(r0.action.phase, 'event', 'phase defaults to event');
  assert.match(rec.stream, /^s_[a-z0-9]+_[A-Za-z0-9_-]+$/);
  assert.deepEqual(rec.head(), { stream: rec.stream, seq: 1, hash: r1.hash });
  assert.equal(verifyChain(sink.receipts, PUB, { requireGenesis: true }).ok, true);
});

test('concurrent record() calls still form one correct chain, in call order', async () => {
  const { rec, sink } = make();
  await Promise.all(Array.from({ length: 200 }, (_, i) => rec.record({ type: 'note', name: `n${i}` })));
  assert.deepEqual(sink.receipts.map((r) => r.action.name), Array.from({ length: 200 }, (_, i) => `n${i}`));
  assert.equal(verifyChain(sink.receipts, PUB, { requireGenesis: true }).ok, true);
});

test('inputs and outputs are digested, not stored, by default', async () => {
  const { rec } = make();
  const r = await rec.record({ type: 'tool_call', name: 'crm.lookup', input: { email: 'a@b.eu' }, output: { found: true } });
  assert.equal(r.input_digest, contentDigest({ email: 'a@b.eu' }));
  assert.equal(r.output_digest, contentDigest({ found: true }));
  assert.equal(r.content, undefined);
  assert.ok(!JSON.stringify(r).includes('a@b.eu'));
});

test('a digest key makes digests keyed', async () => {
  const { rec } = make({ digestKey: DIGEST_KEY });
  const r = await rec.record({ type: 'tool_call', name: 'x', input: 'yes' });
  assert.equal(r.input_digest, contentDigest('yes', DIGEST_KEY));
});

test('full capture stores content after redact()', async () => {
  const { rec } = make({ capture: 'full', redact: (v, field) => (field === 'input' ? { ...v, email: '[redacted]' } : v) });
  const r = await rec.record({ type: 'tool_call', name: 'crm.lookup', input: { email: 'a@b.eu', id: 1 }, output: { found: true } });
  assert.deepEqual(r.content, { input: { email: '[redacted]', id: 1 }, output: { found: true } });
  assert.equal(r.input_digest, contentDigest({ email: 'a@b.eu', id: 1 }), 'the digest is over the original, so the original can be proven later');
});

test('a string approver means a human', async () => {
  const { rec } = make();
  const r = await rec.record({ type: 'approval', name: 'refund.approve', approver: 'user_9' });
  assert.deepEqual(r.approver, { kind: 'human', id: 'user_9' });
});

test('invalid events throw and do not use up a seq', async () => {
  const { rec } = make();
  await assert.rejects(rec.record({ type: 'nope', name: 'x' }), (e) => e instanceof ReceiptError && e.code === 'invalid_event');
  await assert.rejects(rec.record(null), /event object/);
  await assert.rejects(rec.record({ type: 'note', name: 'x', input: { n: NaN } }), CanonicalOrInvalid);
  const r = await rec.record({ type: 'note', name: 'ok' });
  assert.equal(r.seq, 0);
});
function CanonicalOrInvalid(err) {
  return err instanceof Error;
}

test('fail closed: a failing critical sink makes record() fail, and leaves a visible gap', async () => {
  const good = memorySink();
  let fail = false;
  const flaky = { kind: 'flaky', write: () => { if (fail) throw new Error('disk full'); } };
  const errors = [];
  const rec = createRecorder({ agentId: 'agt_test', privateKey: PRIVATE_KEY, sinks: [flaky, good], now: fakeClock(), onError: (e) => errors.push(e) });
  await rec.record({ type: 'note', name: 'a' });
  fail = true;
  await assert.rejects(rec.record({ type: 'note', name: 'b' }), (e) => e.code === 'sink_failed' && /disk full/.test(e.message));
  fail = false;
  await rec.record({ type: 'note', name: 'c' });
  assert.equal(errors.length, 1);
  const result = verifyChain(good.receipts, PUB);
  assert.deepEqual(result.errors.map((e) => e.code), ['seq_gap'], 'the missing receipt is visible, never silently renumbered');
});

test('fail open: record() continues and reports', async () => {
  const errors = [];
  const rec = createRecorder({
    agentId: 'agt_test',
    privateKey: PRIVATE_KEY,
    sinks: [{ write: () => { throw new Error('nope'); } }],
    failMode: 'open',
    onError: (e) => errors.push(e),
  });
  const r = await rec.record({ type: 'note', name: 'x' });
  assert.equal(r.seq, 0);
  assert.equal(errors.length, 1);
});

test('non-critical sinks never fail record()', async () => {
  const errors = [];
  const rec = createRecorder({
    agentId: 'agt_test',
    privateKey: PRIVATE_KEY,
    sinks: [{ critical: false, write: () => { throw new Error('offline'); } }],
    onError: (e) => errors.push(e),
  });
  await rec.record({ type: 'note', name: 'x' });
  assert.equal(errors.length, 1);
});

test('wrapTool: intent before, result after, linked by ref', async () => {
  const { rec, sink } = make();
  const calls = [];
  const refund = wrapTool(rec, 'payments.refund', async ({ order }) => {
    calls.push(sink.receipts.length);
    return { refunded: order };
  }, { target: 'stripe', approver: 'user_1' });
  const out = await refund({ order: 7 }, { abortSignal: new AbortController().signal });
  assert.deepEqual(out, { refunded: 7 });
  assert.deepEqual(calls, [1], 'the intent was stored before the tool ran');
  const [intent, result] = sink.receipts;
  assert.equal(intent.action.phase, 'intent');
  assert.equal(intent.action.target, 'stripe');
  assert.deepEqual(intent.approver, { kind: 'human', id: 'user_1' });
  assert.equal(intent.input_digest, contentDigest({ order: 7 }), 'only the first argument is the input');
  assert.equal(result.action.phase, 'result');
  assert.equal(result.action.ref, intent.seq);
  assert.equal(result.status, 'ok');
  assert.equal(result.output_digest, contentDigest({ refunded: 7 }));
});

test('wrapTool: errors are recorded and rethrown unchanged', async () => {
  const { rec, sink } = make();
  const boom = new Error('card declined');
  const charge = wrapTool(rec, 'payments.charge', async () => { throw boom; });
  await assert.rejects(charge({ amount: 5 }), (e) => e === boom);
  assert.equal(sink.receipts[1].status, 'error');
  assert.equal(sink.receipts[1].output_digest, contentDigest({ error: 'card declined' }));
});

test('wrapTool: with fail closed the tool does not run when the intent cannot be stored', async () => {
  let ran = false;
  const rec = createRecorder({ agentId: 'agt_test', privateKey: PRIVATE_KEY, sinks: [{ write: () => { throw new Error('down'); } }], onError: () => {} });
  const tool = wrapTool(rec, 'danger', async () => { ran = true; });
  await assert.rejects(tool({}), /down/);
  assert.equal(ran, false);
});

test('wrapTool: a result that cannot be stored never turns success into an error', async () => {
  let writes = 0;
  const errors = [];
  const rec = createRecorder({
    agentId: 'agt_test',
    privateKey: PRIVATE_KEY,
    sinks: [{ write: () => { if (++writes === 2) throw new Error('lost'); } }],
    onError: (e) => errors.push(e),
  });
  const tool = wrapTool(rec, 'payments.refund', async () => 'done');
  assert.equal(await tool({}), 'done');
  assert.equal(errors.length, 1);
});

test('wrapTool: odd inputs and outputs (class instances, functions, BigInt) do not break the tool', async () => {
  const { rec, sink } = make();
  const tool = wrapTool(rec, 'odd', async () => ({ when: new Date(0), fn: () => 1, big: 10n }));
  const out = await tool({ signal: new AbortController().signal });
  assert.equal(out.big, 10n);
  assert.equal(sink.receipts.length, 2);
});

test('wrapTool keeps `this`', async () => {
  const { rec } = make();
  const obj = { factor: 3, times: wrapTool(rec, 'times', async function (n) { return this.factor * n; }) };
  assert.equal(await obj.times(2), 6);
});

test('resume a stream after a restart with readHead and a file sink', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const file = path.join(dir, 'agent', 'receipts.jsonl');
    const first = createRecorder({ agentId: 'agt_test', privateKey: PRIVATE_KEY, sinks: [fileSink(file)], now: fakeClock() });
    await first.record({ type: 'note', name: 'a' });
    await first.record({ type: 'note', name: 'b' });
    await first.close();

    const head = await readHead(file, { agentId: 'agt_test' });
    assert.deepEqual(head, first.head());
    const second = createRecorder({ agentId: 'agt_test', privateKey: PRIVATE_KEY, sinks: [fileSink(file)], head, now: fakeClock('2026-12-01T11:00:00.000Z') });
    const r = await second.record({ type: 'note', name: 'c' });
    await second.close();
    assert.equal(r.seq, 2);
    assert.equal(r.stream, first.stream);

    const { receipts } = parseJsonl(await readFile(file, 'utf8'));
    assert.equal(verifyChain(receipts, PUB, { requireGenesis: true }).ok, true);
  } finally {
    await cleanup();
  }
});

test('close() flushes, then refuses new records', async () => {
  const { rec } = make();
  await rec.record({ type: 'note', name: 'a' });
  await rec.close();
  await assert.rejects(rec.record({ type: 'note', name: 'b' }), (e) => e.code === 'closed');
});

test('option checks', () => {
  const base = { agentId: 'agt_test', privateKey: PRIVATE_KEY };
  assert.throws(() => createRecorder({ ...base, agentId: '' }), /agentId/);
  assert.throws(() => createRecorder({ ...base, privateKey: 'x' }), /privateKey/);
  assert.throws(() => createRecorder({ ...base, sinks: [{}] }), /write/);
  assert.throws(() => createRecorder({ ...base, failMode: 'maybe' }), /failMode/);
  assert.throws(() => createRecorder({ ...base, capture: 'all' }), /capture/);
  assert.throws(() => createRecorder({ ...base, stream: 'bad stream' }), /stream/);
  assert.throws(() => createRecorder({ ...base, head: { stream: 'x', seq: -1, hash: ZERO_HASH } }), /head/);
  assert.throws(() => createRecorder({ ...base, digestKey: 'short' }), /digestKey/);
});
