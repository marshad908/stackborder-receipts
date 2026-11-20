// The receipt format (version 1). See SPEC.md for the full description.
import { canonicalize, CanonicalizationError } from './canonical.js';
import { loadPublicKey, sha256Hex, signDigest, verifyDigest } from './crypto.js';

export const RECEIPT_VERSION = 1;
export const ACTION_TYPES = Object.freeze(['model_call', 'tool_call', 'decision', 'approval', 'error', 'note']);
export const PHASES = Object.freeze(['intent', 'result', 'event']);
export const STATUSES = Object.freeze(['ok', 'error', 'denied']);
export const APPROVER_KINDS = Object.freeze(['human', 'agent', 'policy', 'system']);

export const LIMITS = Object.freeze({
  receiptBytes: 64 * 1024,
  metaBytes: 8 * 1024,
  contentBytes: 48 * 1024,
  nameLength: 200,
});

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const DIGEST = /^(sha256|hmac-sha256):[0-9a-f]{64}$/;
const SIG = /^ed25519:[A-Za-z0-9_-]{86}$/;
const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TEXT = /^[^\u0000-\u001f\u007f]+$/;

const TOP_LEVEL = new Set([
  'v', 'agent_id', 'stream', 'seq', 'ts', 'prev_hash', 'action', 'status', 'input_digest', 'output_digest',
  'approver', 'session', 'content', 'meta', 'hash', 'sig',
]);
const ACTION_KEYS = new Set(['type', 'name', 'phase', 'target', 'ref']);

export class ReceiptError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReceiptError';
    this.code = code;
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isSeq = (v) => Number.isSafeInteger(v) && v >= 0;
const text = (v, max) => typeof v === 'string' && v.length <= max && TEXT.test(v);
const bytes = (value) => Buffer.byteLength(canonicalize(value), 'utf8');

/** Checks a receipt's structure. Returns a list of problems: an empty list means valid. */
export function validateReceipt(receipt, { sealed = true } = {}) {
  const p = [];
  if (!isObject(receipt)) return ['receipt must be an object'];

  for (const key of Object.keys(receipt)) if (!TOP_LEVEL.has(key)) p.push(`unknown field "${key}"`);
  if (receipt.v !== RECEIPT_VERSION) p.push(`v must be ${RECEIPT_VERSION}`);
  if (typeof receipt.agent_id !== 'string' || !ID.test(receipt.agent_id)) p.push('agent_id must be 1-128 characters: letters, digits, . _ : -');
  if (typeof receipt.stream !== 'string' || !ID.test(receipt.stream)) p.push('stream must be 1-128 characters: letters, digits, . _ : -');
  if (!isSeq(receipt.seq)) p.push('seq must be a non-negative integer');
  if (typeof receipt.ts !== 'string' || !TS.test(receipt.ts) || new Date(receipt.ts).toISOString() !== receipt.ts) {
    p.push('ts must be an ISO-8601 UTC time with milliseconds, e.g. 2026-01-31T12:00:00.000Z');
  }
  if (typeof receipt.prev_hash !== 'string' || !HASH.test(receipt.prev_hash)) p.push('prev_hash must be sha256:<64 hex>');

  const a = receipt.action;
  if (!isObject(a)) {
    p.push('action must be an object');
  } else {
    for (const key of Object.keys(a)) if (!ACTION_KEYS.has(key)) p.push(`unknown field "action.${key}"`);
    if (!ACTION_TYPES.includes(a.type)) p.push(`action.type must be one of ${ACTION_TYPES.join(', ')}`);
    if (!text(a.name, LIMITS.nameLength)) p.push(`action.name must be 1-${LIMITS.nameLength} printable characters`);
    if (!PHASES.includes(a.phase)) p.push(`action.phase must be one of ${PHASES.join(', ')}`);
    if (a.target !== undefined && !text(a.target, LIMITS.nameLength)) p.push(`action.target must be 1-${LIMITS.nameLength} printable characters`);
    if (a.ref !== undefined) {
      if (!isSeq(a.ref)) p.push('action.ref must be the seq of an earlier receipt');
      else if (isSeq(receipt.seq) && a.ref >= receipt.seq) p.push('action.ref must point to an earlier receipt');
    }
  }

  if (receipt.status !== undefined && !STATUSES.includes(receipt.status)) p.push(`status must be one of ${STATUSES.join(', ')}`);
  for (const key of ['input_digest', 'output_digest']) {
    if (receipt[key] !== undefined && (typeof receipt[key] !== 'string' || !DIGEST.test(receipt[key]))) {
      p.push(`${key} must be sha256:<64 hex> or hmac-sha256:<64 hex>`);
    }
  }
  if (receipt.approver !== undefined) {
    const ap = receipt.approver;
    if (!isObject(ap) || Object.keys(ap).some((k) => k !== 'kind' && k !== 'id')) p.push('approver must be { kind, id }');
    else {
      if (!APPROVER_KINDS.includes(ap.kind)) p.push(`approver.kind must be one of ${APPROVER_KINDS.join(', ')}`);
      if (!text(ap.id, LIMITS.nameLength)) p.push(`approver.id must be 1-${LIMITS.nameLength} printable characters`);
    }
  }
  if (receipt.session !== undefined && (typeof receipt.session !== 'string' || !ID.test(receipt.session))) {
    p.push('session must be 1-128 characters: letters, digits, . _ : -');
  }

  try {
    if (receipt.meta !== undefined) {
      if (!isObject(receipt.meta)) p.push('meta must be an object');
      else if (bytes(receipt.meta) > LIMITS.metaBytes) p.push(`meta must be at most ${LIMITS.metaBytes} bytes of JSON`);
    }
    if (receipt.content !== undefined) {
      const c = receipt.content;
      if (!isObject(c) || Object.keys(c).some((k) => k !== 'input' && k !== 'output')) p.push('content must be { input?, output? }');
      else if (bytes(c) > LIMITS.contentBytes) p.push(`content must be at most ${LIMITS.contentBytes} bytes of JSON`);
    }
    if (!p.length && bytes(receipt) > LIMITS.receiptBytes) p.push(`receipt must be at most ${LIMITS.receiptBytes} bytes of JSON`);
  } catch (err) {
    if (!(err instanceof CanonicalizationError)) throw err;
    p.push(err.message);
  }

  if (sealed) {
    if (typeof receipt.hash !== 'string' || !HASH.test(receipt.hash)) p.push('hash must be sha256:<64 hex>');
    if (typeof receipt.sig !== 'string' || !SIG.test(receipt.sig)) p.push('sig must be ed25519:<base64url signature>');
  } else if (receipt.hash !== undefined || receipt.sig !== undefined) {
    p.push('an unsealed receipt must not have hash or sig');
  }
  return p;
}

/** The receipt without hash and sig: exactly the bytes that are hashed. */
export function unsealedBody(receipt) {
  const { hash: _hash, sig: _sig, ...body } = receipt;
  return body;
}

/** SHA-256 over the canonical JSON of the unsealed receipt, as 64 hex characters. */
export function receiptDigestHex(receipt) {
  return sha256Hex(Buffer.from(canonicalize(unsealedBody(receipt)), 'utf8'));
}

/** Adds hash and sig to an unsealed receipt body. */
export function sealReceipt(body, privateKey) {
  const problems = validateReceipt(body, { sealed: false });
  if (problems.length) throw new ReceiptError('invalid_receipt', problems.join('; '));
  const digest = receiptDigestHex(body);
  return { ...body, hash: `sha256:${digest}`, sig: signDigest(privateKey, digest) };
}

/**
 * Verifies one receipt: structure, hash and signature. Chain links are checked by verifyChain.
 * Returns { ok: true } or { ok: false, code, message }. Never throws for bad input.
 */
export function verifyReceipt(receipt, publicKey) {
  const key = loadPublicKey(publicKey);
  const problems = validateReceipt(receipt);
  if (problems.length) return { ok: false, code: 'invalid_shape', message: problems.join('; ') };
  const digest = receiptDigestHex(receipt);
  if (`sha256:${digest}` !== receipt.hash) {
    return { ok: false, code: 'hash_mismatch', message: 'the content does not match its hash: the receipt was changed after it was created' };
  }
  if (!verifyDigest(key, digest, receipt.sig)) {
    return { ok: false, code: 'bad_signature', message: 'the signature does not match this agent\'s public key' };
  }
  return { ok: true };
}
