// Verifies a sequence of receipts from one agent: every receipt on its own (shape, hash,
// signature) and the links between them (no gaps, no reordering, no forks).
import { loadPublicKey, ZERO_HASH } from './crypto.js';
import { verifyReceipt } from './receipt.js';

export const CHAIN_ERRORS = Object.freeze({
  invalid_shape: 'the receipt is not a valid version 1 receipt',
  hash_mismatch: 'the content was changed after the receipt was created',
  bad_signature: 'the signature does not match the agent key',
  wrong_agent: 'the receipt belongs to a different agent',
  bad_genesis: 'the first receipt of a stream must link to the zero hash',
  missing_genesis: 'the stream does not start at seq 0',
  seq_gap: 'receipts are missing',
  prev_hash_mismatch: 'the receipt does not link to the previous one',
  duplicate: 'the same receipt appears twice',
  fork: 'two different receipts have the same seq',
  out_of_order: 'the receipt comes after a later one',
});

/**
 * @param {object[]} receipts  in the order they were written (per stream)
 * @param {*} publicKey        the agent's public key
 * @param {object} [options]
 * @param {string} [options.agentId]          expected agent; defaults to the first receipt's agent
 * @param {boolean} [options.requireGenesis]  every stream must start at seq 0 (a complete export)
 * @param {Record<string,{seq:number,hash:string}>} [options.heads]  last known receipt per stream,
 *        for verifying a batch that continues an earlier one
 * @param {number} [options.maxErrors]        stop collecting error details after this many
 */
export function verifyChain(receipts, publicKey, { agentId, requireGenesis = false, heads = {}, maxErrors = 100 } = {}) {
  if (!Array.isArray(receipts)) throw new TypeError('verifyChain expects an array of receipts');
  const key = loadPublicKey(publicKey);
  const streams = new Map();
  const errors = [];
  let errorCount = 0;
  let valid = 0;
  let expectedAgent = agentId ?? null;

  receipts.forEach((r, index) => {
    let failed = false;
    const fail = (code, detail) => {
      failed = true;
      errorCount += 1;
      if (errors.length < maxErrors) {
        errors.push({
          index,
          stream: typeof r?.stream === 'string' ? r.stream : null,
          seq: Number.isSafeInteger(r?.seq) ? r.seq : null,
          code,
          message: detail ? `${CHAIN_ERRORS[code]}: ${detail}` : CHAIN_ERRORS[code],
        });
      }
    };

    const single = verifyReceipt(r, key);
    if (!single.ok) {
      fail(single.code, single.code === 'invalid_shape' ? single.message : undefined);
      if (single.code === 'invalid_shape') return; // nothing in it can be trusted for linking
    }
    if (expectedAgent === null) expectedAgent = r.agent_id;
    else if (r.agent_id !== expectedAgent) {
      fail('wrong_agent', `${r.agent_id} instead of ${expectedAgent}`);
      return;
    }

    let s = streams.get(r.stream);
    if (!s) {
      const known = heads[r.stream];
      s = { stream: r.stream, first: r.seq, last: known ? known.seq : null, head: known ? known.hash : null, count: 0, seen: new Map() };
      streams.set(r.stream, s);
      if (!known) {
        if (r.seq === 0 && r.prev_hash !== ZERO_HASH) fail('bad_genesis');
        if (r.seq !== 0 && requireGenesis) fail('missing_genesis', `first seq is ${r.seq}`);
      }
    }
    if (s.last !== null) {
      if (r.seq <= s.last) {
        // Compare with the receipt we already have for this seq (in this batch, or the known head).
        const earlier = s.seen.get(r.seq) ?? (r.seq === s.last ? s.head : undefined);
        if (earlier === undefined) fail('out_of_order', `seq ${r.seq}`);
        else fail(earlier === r.hash ? 'duplicate' : 'fork', `seq ${r.seq}`);
        return;
      }
      if (r.seq > s.last + 1) {
        const from = s.last + 1;
        const to = r.seq - 1;
        fail('seq_gap', from === to ? `seq ${from} is missing` : `seq ${from} to ${to} are missing`);
      } else if (r.prev_hash !== s.head) {
        fail('prev_hash_mismatch', `seq ${r.seq}`);
      }
    }
    s.last = r.seq;
    s.head = r.hash;
    s.count += 1;
    s.seen.set(r.seq, r.hash);
    if (!failed) valid += 1;
  });

  return {
    ok: errorCount === 0,
    agentId: expectedAgent,
    total: receipts.length,
    valid,
    errorCount,
    errors,
    streams: [...streams.values()].map(({ stream, first, last, head, count }) => ({ stream, first, last, head, count })),
  };
}

/**
 * Parses JSON Lines text (one receipt per line). Blank lines are ignored. A broken last line,
 * typical after a crash while writing, is reported separately from broken lines in the middle.
 */
export function parseJsonl(text) {
  const receipts = [];
  const errors = [];
  const lines = String(text).split(/\r?\n/);
  const lastContent = lines.findLastIndex((l) => l.trim() !== '');
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try {
      receipts.push(JSON.parse(line));
    } catch {
      errors.push({
        line: i + 1,
        message: i === lastContent ? 'the last line is incomplete (the file may have been cut off while writing)' : 'not valid JSON',
      });
    }
  });
  return { receipts, errors };
}
