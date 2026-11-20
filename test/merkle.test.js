import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { anchorOrder, anchorRoot, inclusionProof, merkleRoot, verifyInclusion } from '../src/index.js';
import { makeChain } from './helpers.js';

const h = (i) => `sha256:${createHash('sha256').update(`leaf ${i}`).digest('hex')}`;
const sha = (...parts) => {
  const x = createHash('sha256');
  for (const p of parts) x.update(p);
  return x.digest();
};

// Independent reference: RFC 6962 MTH written directly from the definition, with slicing.
function referenceRoot(hashes) {
  const leaves = hashes.map((x) => sha(Buffer.from([0]), Buffer.from(x.slice(7), 'hex')));
  const mth = (d) => {
    if (d.length === 1) return d[0];
    let k = 1;
    while (k * 2 < d.length) k *= 2;
    return sha(Buffer.from([1]), mth(d.slice(0, k)), mth(d.slice(k)));
  };
  return `sha256:${mth(leaves).toString('hex')}`;
}

test('roots match the RFC 6962 reference for 1 to 33 leaves', () => {
  for (let n = 1; n <= 33; n++) {
    const hashes = Array.from({ length: n }, (_, i) => h(i));
    assert.equal(merkleRoot(hashes), referenceRoot(hashes), `n=${n}`);
  }
});

test('a single leaf is not its own root (leaves are domain-separated from nodes)', () => {
  assert.notEqual(merkleRoot([h(0)]), h(0));
});

test('order matters and every change moves the root', () => {
  const hashes = [h(0), h(1), h(2)];
  assert.notEqual(merkleRoot(hashes), merkleRoot([h(1), h(0), h(2)]));
  assert.notEqual(merkleRoot(hashes), merkleRoot([h(0), h(1)]));
  assert.notEqual(merkleRoot(hashes), merkleRoot([...hashes, h(3)]));
});

test('every inclusion proof verifies for trees of 1 to 20 leaves', () => {
  for (let n = 1; n <= 20; n++) {
    const hashes = Array.from({ length: n }, (_, i) => h(i));
    const root = merkleRoot(hashes);
    for (let i = 0; i < n; i++) {
      const proof = inclusionProof(hashes, i);
      assert.equal(verifyInclusion({ hash: hashes[i], index: i, size: n, proof, root }), true, `n=${n} i=${i}`);
    }
  }
});

test('wrong proofs fail', () => {
  const hashes = Array.from({ length: 7 }, (_, i) => h(i));
  const root = merkleRoot(hashes);
  // The last leaf: its proof has a different shape in a tree of another size. (For some leaves,
  // e.g. index 3, the proof is identical for sizes 7 and 8; the root is what binds the tree.)
  const proof = inclusionProof(hashes, 6);
  const ok = { hash: hashes[6], index: 6, size: 7, proof, root };
  assert.equal(verifyInclusion(ok), true);
  assert.equal(verifyInclusion({ ...ok, hash: h(99) }), false, 'another leaf');
  assert.equal(verifyInclusion({ ...ok, index: 5 }), false, 'another position');
  assert.equal(verifyInclusion({ ...ok, size: 8 }), false, 'another size');
  assert.equal(verifyInclusion({ ...ok, root: h(0) }), false, 'another root');
  assert.equal(verifyInclusion({ ...ok, proof: proof.slice(1) }), false, 'shortened proof');
  assert.equal(verifyInclusion({ ...ok, proof: [...proof, h(5)] }), false, 'extended proof');
  assert.equal(verifyInclusion({ ...ok, index: 9 }), false, 'index outside');
  assert.equal(verifyInclusion({ ...ok, proof: ['garbage'] }), false, 'garbage');
});

test('input checks', () => {
  assert.throws(() => merkleRoot('x'), TypeError);
  assert.throws(() => merkleRoot(['nope']), TypeError);
  assert.throws(() => inclusionProof([h(0)], 1), RangeError);
});

test('anchor order: one agent, one UTC day, sorted by stream then seq', async () => {
  const chain = await makeChain(4);
  const shuffled = [chain[3], chain[0], chain[2], chain[1]];
  assert.deepEqual(anchorOrder(shuffled).map((r) => r.seq), [0, 1, 2, 3]);
  assert.equal(anchorRoot(shuffled), merkleRoot(chain.map((r) => r.hash)));
  assert.equal(anchorOrder(chain, { day: '2026-12-01' }).length, 4);
  assert.equal(anchorOrder(chain, { day: '2026-12-02' }).length, 0);
  assert.equal(anchorOrder(chain, { agentId: 'someone' }).length, 0);
});
