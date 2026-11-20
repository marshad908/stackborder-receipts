// Locks the format: if any of these change, receipts created by an older version would no longer
// verify. Change test-vectors.json only for a deliberate, versioned format change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  canonicalize,
  contentDigest,
  exportPublicKey,
  inclusionProof,
  merkleRoot,
  receiptDigestHex,
  sealReceipt,
  unsealedBody,
  verifyChain,
  verifyInclusion,
  verifyReceipt,
} from '../src/index.js';

const vectors = createRequire(import.meta.url)('../test-vectors.json');

test('the private key seed and the public key match', () => {
  assert.equal(vectors.keys.privateKey, `sbk_ed25519_${Buffer.from(vectors.keys.seedHex, 'hex').toString('base64url')}`);
  assert.equal(exportPublicKey(vectors.keys.privateKey), vectors.keys.publicKey);
});

test('canonical JSON', () => {
  for (const c of vectors.canonical) assert.equal(canonicalize(c.input), c.output);
});

test('content digests', () => {
  for (const d of vectors.digests) assert.equal(contentDigest(d.value, d.key), d.digest);
});

test('each receipt: canonical bytes, digest, hash and signature are reproduced exactly', () => {
  for (const { receipt, canonicalUnsealed, digestHex } of vectors.receipts) {
    assert.equal(canonicalize(unsealedBody(receipt)), canonicalUnsealed);
    assert.equal(receiptDigestHex(receipt), digestHex);
    const resealed = sealReceipt(unsealedBody(receipt), vectors.keys.privateKey);
    assert.equal(resealed.hash, receipt.hash);
    assert.equal(resealed.sig, receipt.sig, 'Ed25519 signatures are deterministic');
    assert.deepEqual(verifyReceipt(receipt, vectors.keys.publicKey), { ok: true });
  }
});

test('the vector chain verifies and is complete', () => {
  const result = verifyChain(vectors.receipts.map((r) => r.receipt), vectors.keys.publicKey, { requireGenesis: true });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.valid, vectors.receipts.length);
});

test('merkle root and inclusion proof', () => {
  const { hashes, root, proofForIndex1, emptyRoot } = vectors.merkle;
  assert.equal(merkleRoot(hashes), root);
  assert.equal(merkleRoot([]), emptyRoot);
  assert.equal(emptyRoot, 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'RFC 6962: the empty tree is SHA-256 of nothing');
  assert.deepEqual(inclusionProof(hashes, 1), proofForIndex1);
  assert.equal(verifyInclusion({ hash: hashes[1], index: 1, size: hashes.length, proof: proofForIndex1, root }), true);
});
