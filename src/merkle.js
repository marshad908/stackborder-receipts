// Merkle tree hashing as defined for Certificate Transparency (RFC 6962 section 2.1,
// verification as in RFC 9162 section 2.1.3.2). Used to publish one daily root per agent:
// if any receipt of that day is later changed, removed or added, the root no longer matches.
import { createHash } from 'node:crypto';

const HASH = /^sha256:[0-9a-f]{64}$/;
const sha256 = (...parts) => {
  const h = createHash('sha256');
  for (const part of parts) h.update(part);
  return h.digest();
};

function toBytes(hash) {
  if (typeof hash !== 'string' || !HASH.test(hash)) throw new TypeError(`expected sha256:<64 hex>, got ${String(hash).slice(0, 80)}`);
  return Buffer.from(hash.slice(7), 'hex');
}
const fromBytes = (buf) => `sha256:${buf.toString('hex')}`;

const leafHash = (bytes) => sha256(Buffer.from([0]), bytes);
const nodeHash = (left, right) => sha256(Buffer.from([1]), left, right);

function largestPowerOfTwoBelow(n) {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

function treeHash(leaves, lo, hi) {
  const n = hi - lo;
  if (n === 1) return leaves[lo];
  const k = largestPowerOfTwoBelow(n);
  return nodeHash(treeHash(leaves, lo, lo + k), treeHash(leaves, lo + k, hi));
}

function auditPath(m, leaves, lo, hi) {
  const n = hi - lo;
  if (n === 1) return [];
  const k = largestPowerOfTwoBelow(n);
  if (m < k) return [...auditPath(m, leaves, lo, lo + k), treeHash(leaves, lo + k, hi)];
  return [...auditPath(m - k, leaves, lo + k, hi), treeHash(leaves, lo, lo + k)];
}

/** Root over a list of receipt hashes, in the given order. The empty tree is SHA-256 of nothing. */
export function merkleRoot(hashes) {
  if (!Array.isArray(hashes)) throw new TypeError('merkleRoot expects an array of hashes');
  if (hashes.length === 0) return fromBytes(sha256(Buffer.alloc(0)));
  const leaves = hashes.map((h) => leafHash(toBytes(h)));
  return fromBytes(treeHash(leaves, 0, leaves.length));
}

/** Proof that hashes[index] is part of merkleRoot(hashes). */
export function inclusionProof(hashes, index) {
  if (!Number.isInteger(index) || index < 0 || index >= hashes.length) throw new RangeError('index is outside the tree');
  const leaves = hashes.map((h) => leafHash(toBytes(h)));
  return auditPath(index, leaves, 0, leaves.length).map(fromBytes);
}

/** Checks an inclusion proof against a published root. Never throws for bad input. */
export function verifyInclusion({ hash, index, size, proof, root }) {
  try {
    if (!Number.isInteger(index) || !Number.isInteger(size) || index < 0 || index >= size) return false;
    let fn = index;
    let sn = size - 1;
    let r = leafHash(toBytes(hash));
    for (const p of proof) {
      if (sn === 0) return false;
      const sibling = toBytes(p);
      if (fn % 2 === 1 || fn === sn) {
        r = nodeHash(sibling, r);
        if (fn % 2 === 0) {
          while (fn % 2 === 0 && fn !== 0) {
            fn = Math.floor(fn / 2);
            sn = Math.floor(sn / 2);
          }
        }
      } else {
        r = nodeHash(r, sibling);
      }
      fn = Math.floor(fn / 2);
      sn = Math.floor(sn / 2);
    }
    return sn === 0 && fromBytes(r) === root;
  } catch {
    return false;
  }
}

/**
 * The receipts an anchor covers, in anchor order: one agent, one UTC day (from ts),
 * sorted by stream and then seq. Server and auditor must use the same order.
 */
export function anchorOrder(receipts, { agentId, day } = {}) {
  return receipts
    .filter((r) => (agentId === undefined || r.agent_id === agentId) && (day === undefined || r.ts.slice(0, 10) === day))
    .slice()
    .sort((a, b) => (a.stream < b.stream ? -1 : a.stream > b.stream ? 1 : a.seq - b.seq));
}

/** Daily anchor root for one agent. */
export function anchorRoot(receipts, options = {}) {
  return merkleRoot(anchorOrder(receipts, options).map((r) => r.hash));
}
