import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecorder, exportPublicKey, memorySink, parseJsonl, sealReceipt, unsealedBody, verifyChain } from '../src/index.js';
import { fakeClock, makeChain, OTHER_PRIVATE_KEY, PRIVATE_KEY } from './helpers.js';

const PUB = exportPublicKey(PRIVATE_KEY);
const codes = (result) => result.errors.map((e) => e.code);

test('an untouched chain is valid', async () => {
  const chain = await makeChain(10);
  const result = verifyChain(chain, PUB, { requireGenesis: true });
  assert.equal(result.ok, true);
  assert.equal(result.valid, 10);
  assert.deepEqual(result.streams, [{ stream: 'main', first: 0, last: 9, head: chain[9].hash, count: 10 }]);
  assert.equal(result.agentId, 'agt_test');
});

test('a changed receipt is found, and the rest of the chain still checks out', async () => {
  const chain = await makeChain(5);
  chain[2] = { ...chain[2], action: { ...chain[2].action, name: 'evil' } };
  const result = verifyChain(chain, PUB);
  assert.deepEqual(codes(result), ['hash_mismatch']);
  assert.equal(result.valid, 4);
});

test('a removed receipt is a gap', async () => {
  const chain = await makeChain(6);
  chain.splice(3, 1);
  const result = verifyChain(chain, PUB);
  assert.deepEqual(codes(result), ['seq_gap']);
  assert.match(result.errors[0].message, /seq 3 is missing/);
});

test('several removed receipts are one gap', async () => {
  const chain = await makeChain(8);
  chain.splice(2, 3);
  assert.match(verifyChain(chain, PUB).errors[0].message, /seq 2 to 4 are missing/);
});

test('removing the tail cannot be detected from the receipts alone (that is what anchors are for)', async () => {
  const chain = await makeChain(6);
  assert.equal(verifyChain(chain.slice(0, 4), PUB).ok, true);
});

test('reordering is detected', async () => {
  const chain = await makeChain(5);
  [chain[1], chain[2]] = [chain[2], chain[1]];
  const result = verifyChain(chain, PUB);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('seq_gap') || codes(result).includes('out_of_order'));
});

test('duplicates and forks are told apart', async () => {
  const chain = await makeChain(4);
  assert.deepEqual(codes(verifyChain([...chain, chain[3]], PUB)), ['duplicate']);
  const fork = sealReceipt({ ...unsealedBody(chain[2]), meta: { other: true } }, PRIVATE_KEY);
  assert.deepEqual(codes(verifyChain([...chain, fork], PUB)), ['fork']);
});

test('a receipt that links to the wrong previous hash is detected', async () => {
  const chain = await makeChain(4);
  chain[2] = sealReceipt({ ...unsealedBody(chain[2]), prev_hash: chain[0].hash }, PRIVATE_KEY);
  assert.deepEqual(codes(verifyChain(chain, PUB)), ['prev_hash_mismatch', 'prev_hash_mismatch']);
});

test('a chain re-signed with another key is rejected', async () => {
  const chain = await makeChain(3, { privateKey: OTHER_PRIVATE_KEY });
  const result = verifyChain(chain, PUB);
  assert.deepEqual(codes(result), ['bad_signature', 'bad_signature', 'bad_signature']);
});

test('receipts from another agent are rejected', async () => {
  const mine = await makeChain(2);
  const theirs = await makeChain(1, { agentId: 'agt_other' });
  assert.deepEqual(codes(verifyChain([...mine, ...theirs], PUB)), ['wrong_agent']);
  assert.deepEqual(codes(verifyChain(mine, PUB, { agentId: 'agt_other' })), ['wrong_agent', 'wrong_agent']);
});

test('genesis rules', async () => {
  const chain = await makeChain(3);
  assert.deepEqual(codes(verifyChain(chain.slice(1), PUB, { requireGenesis: true })), ['missing_genesis']);
  assert.equal(verifyChain(chain.slice(1), PUB).ok, true, 'a partial export is fine without requireGenesis');
  const badGenesis = sealReceipt({ ...unsealedBody(chain[0]), prev_hash: `sha256:${'f'.repeat(64)}` }, PRIVATE_KEY);
  assert.ok(codes(verifyChain([badGenesis], PUB)).includes('bad_genesis'));
});

test('a batch can continue from known heads (how the server checks uploads)', async () => {
  const chain = await makeChain(6);
  const heads = { main: { seq: chain[2].seq, hash: chain[2].hash } };
  assert.equal(verifyChain(chain.slice(3), PUB, { heads }).ok, true);
  assert.deepEqual(codes(verifyChain(chain.slice(4), PUB, { heads })), ['seq_gap']);
  assert.deepEqual(codes(verifyChain([chain[2]], PUB, { heads })), ['duplicate']);
  assert.deepEqual(codes(verifyChain([chain[1]], PUB, { heads })), ['out_of_order']);
  const wrongHead = { main: { seq: 2, hash: chain[1].hash } };
  assert.deepEqual(codes(verifyChain(chain.slice(3), PUB, { heads: wrongHead })), ['prev_hash_mismatch']);
});

test('several streams of one agent verify independently', async () => {
  const sink = memorySink();
  const a = createRecorder({ agentId: 'agt_test', privateKey: PRIVATE_KEY, sinks: [sink], stream: 'a', now: fakeClock() });
  const b = createRecorder({ agentId: 'agt_test', privateKey: PRIVATE_KEY, sinks: [sink], stream: 'b', now: fakeClock() });
  for (let i = 0; i < 3; i++) {
    await a.record({ type: 'note', name: `a${i}` });
    await b.record({ type: 'note', name: `b${i}` });
  }
  const result = verifyChain(sink.receipts, PUB, { requireGenesis: true });
  assert.equal(result.ok, true);
  assert.equal(result.streams.length, 2);
});

test('garbage entries are reported, not thrown', () => {
  const result = verifyChain([null, 42, 'x', {}], PUB);
  assert.equal(result.errorCount, 4);
  assert.ok(result.errors.every((e) => e.code === 'invalid_shape'));
});

test('error details are capped but the count is complete', async () => {
  const chain = await makeChain(30, { privateKey: OTHER_PRIVATE_KEY });
  const result = verifyChain(chain, PUB, { maxErrors: 5 });
  assert.equal(result.errors.length, 5);
  assert.equal(result.errorCount, 30);
});

test('parseJsonl tells a cut-off last line apart from broken lines in the middle', () => {
  const { receipts, errors } = parseJsonl('{"a":1}\n\nnot json\n{"b":2}\r\n{"c":');
  assert.deepEqual(receipts, [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(errors.map((e) => e.line), [3, 5]);
  assert.match(errors[0].message, /not valid JSON/);
  assert.match(errors[1].message, /incomplete/);
});
