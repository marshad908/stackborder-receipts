// Generates test-vectors.json: fixed keys, fixed times, fixed inputs, and the exact canonical
// bytes, hashes, signatures and Merkle roots they must produce. Ed25519 signatures are
// deterministic, so the file never changes unless the format changes.
//
// Every implementation (this one, a future Python SDK, the Stackborder server) must reproduce
// these values byte for byte. Regenerate only on a deliberate format change:
//   npm run vectors -w packages/receipts
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import {
  canonicalize,
  contentDigest,
  createRecorder,
  exportPublicKey,
  inclusionProof,
  memorySink,
  merkleRoot,
  receiptDigestHex,
} from '../src/index.js';

const seed = createHash('sha256').update('stackborder-receipts test vector seed 1').digest();
const digestSeed = createHash('sha256').update('stackborder-receipts test vector digest key 1').digest();
const privateKey = `sbk_ed25519_${seed.toString('base64url')}`;
const digestKey = `sbd_${digestSeed.toString('base64url')}`;

const times = ['2026-12-01T09:00:00.000Z', '2026-12-01T09:00:00.250Z', '2026-12-01T09:00:01.500Z', '2026-12-01T09:00:02.000Z', '2026-12-02T00:00:00.000Z'];
let t = 0;
const sink = memorySink();
const recorder = createRecorder({
  agentId: 'agt_vectors',
  privateKey,
  digestKey,
  sinks: [sink],
  stream: 'stream-1', // fixed instead of random, so the vectors are reproducible
  now: () => new Date(times[t++]),
});

await recorder.record({ type: 'model_call', name: 'gpt-4o', phase: 'event', input: { prompt: 'Refund order 1001?' }, output: { text: 'Yes, call payments.refund' } });
const intent = await recorder.record({ type: 'tool_call', name: 'payments.refund', phase: 'intent', target: 'stripe', input: { order: 1001, amount: 49.9, currency: 'EUR' }, approver: { kind: 'human', id: 'user_42' } });
await recorder.record({ type: 'tool_call', name: 'payments.refund', phase: 'result', target: 'stripe', ref: intent.seq, status: 'ok', output: { refund: 're_123', status: 'succeeded' } });
await recorder.record({ type: 'decision', name: 'close_ticket', session: 'ticket-77', meta: { reason: 'refunded', 'ünïcödé': '€' } });
await recorder.record({ type: 'note', name: 'next day' });
const receipts = sink.receipts;

const day1 = receipts.filter((r) => r.ts.startsWith('2026-12-01')).map((r) => r.hash);

const vectors = {
  description: 'Test vectors for @stackborder/receipts format v1. All values are exact.',
  keys: {
    seedHex: seed.toString('hex'),
    privateKey,
    publicKey: exportPublicKey(privateKey),
    digestKey,
  },
  canonical: [
    { input: { b: 2, a: 1, c: { z: true, y: null } }, output: canonicalize({ b: 2, a: 1, c: { z: true, y: null } }) },
    { input: { numbers: [1, 1.5, -0, 1e21, 1e-7, 0.1, 100] }, output: canonicalize({ numbers: [1, 1.5, -0, 1e21, 1e-7, 0.1, 100] }) },
    { input: { '€': 'euro', '\r': 'cr', a: 'tab\there', '\u0001': 'ctl' }, output: canonicalize({ '€': 'euro', '\r': 'cr', a: 'tab\there', '\u0001': 'ctl' }) },
  ],
  digests: [
    { value: { order: 1001 }, key: null, digest: contentDigest({ order: 1001 }) },
    { value: { order: 1001 }, key: digestKey, digest: contentDigest({ order: 1001 }, digestKey) },
    { value: 'yes', key: digestKey, digest: contentDigest('yes', digestKey) },
  ],
  receipts: receipts.map((r) => ({ receipt: r, canonicalUnsealed: canonicalize(Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'hash' && k !== 'sig'))), digestHex: receiptDigestHex(r) })),
  merkle: {
    day: '2026-12-01',
    hashes: day1,
    root: merkleRoot(day1),
    proofForIndex1: inclusionProof(day1, 1),
    emptyRoot: merkleRoot([]),
  },
};

const out = new URL('../test-vectors.json', import.meta.url);
await writeFile(out, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`wrote ${out.pathname} (${receipts.length} receipts)`);
