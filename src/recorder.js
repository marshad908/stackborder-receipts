// The part an agent developer uses: create a recorder once, then record events or wrap tools.
import { randomBytes } from 'node:crypto';
import { toJsonSafe } from './canonical.js';
import { contentDigest, loadDigestKey, loadPrivateKey, ZERO_HASH } from './crypto.js';
import { ReceiptError, RECEIPT_VERSION, sealReceipt, validateReceipt } from './receipt.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function newStreamId() {
  return `s_${Date.now().toString(36)}_${randomBytes(6).toString('base64url')}`;
}

/**
 * @param {object} options
 * @param {string} options.agentId        the agent's id (from your Stackborder workspace, or your own)
 * @param {*} options.privateKey          sbk_ed25519_… string, PEM or KeyObject. Keep it secret.
 * @param {*} [options.digestKey]         sbd_… string: makes content digests keyed (recommended)
 * @param {object[]} [options.sinks]      where receipts go: fileSink, httpSink, memorySink, your own
 * @param {{stream:string,seq:number,hash:string}} [options.head]  continue an existing stream (see readHead)
 * @param {string} [options.stream]       id for a new stream (default: random). Ignored with head.
 * @param {'closed'|'open'} [options.failMode]  closed (default): record() throws when a critical sink
 *        fails, so a wrapped tool does not run without a receipt. open: report and continue.
 * @param {'digest'|'full'} [options.capture]  digest (default): only digests of inputs and outputs.
 *        full: also the content, after redact(). Mind personal data before choosing full.
 * @param {(value:any, field:'input'|'output') => any} [options.redact]
 * @param {(err:Error) => void} [options.onError]
 * @param {() => Date} [options.now]
 */
export function createRecorder({
  agentId,
  privateKey,
  digestKey,
  sinks = [],
  head,
  stream: streamOption,
  failMode = 'closed',
  capture = 'digest',
  redact,
  onError,
  now = () => new Date(),
} = {}) {
  if (typeof agentId !== 'string' || !ID.test(agentId)) throw new TypeError('agentId must be 1-128 characters: letters, digits, . _ : -');
  const key = loadPrivateKey(privateKey);
  const dkey = digestKey === undefined || digestKey === null ? null : loadDigestKey(digestKey);
  if (!Array.isArray(sinks) || sinks.some((s) => !s || typeof s.write !== 'function')) throw new TypeError('sinks must be objects with a write() method');
  if (failMode !== 'closed' && failMode !== 'open') throw new TypeError("failMode must be 'closed' or 'open'");
  if (capture !== 'digest' && capture !== 'full') throw new TypeError("capture must be 'digest' or 'full'");
  if (redact !== undefined && typeof redact !== 'function') throw new TypeError('redact must be a function');

  let stream;
  let seq;
  let prev;
  if (head) {
    if (typeof head.stream !== 'string' || !ID.test(head.stream) || !Number.isSafeInteger(head.seq) || head.seq < 0 || !/^sha256:[0-9a-f]{64}$/.test(head.hash)) {
      throw new TypeError('head must be { stream, seq, hash } from readHead()');
    }
    ({ stream } = head);
    seq = head.seq + 1;
    prev = head.hash;
  } else {
    if (streamOption !== undefined && (typeof streamOption !== 'string' || !ID.test(streamOption))) {
      throw new TypeError('stream must be 1-128 characters: letters, digits, . _ : -');
    }
    stream = streamOption ?? newStreamId();
    seq = 0;
    prev = ZERO_HASH;
  }

  const report = (err) => {
    if (onError) onError(err);
    else console.error(`[stackborder-receipts] ${err.message}`);
  };
  let tail = Promise.resolve();
  let closed = false;

  function buildBody(ev) {
    if (!ev || typeof ev !== 'object') throw new ReceiptError('invalid_event', 'record() needs an event object');
    const body = {
      v: RECEIPT_VERSION,
      agent_id: agentId,
      stream,
      seq,
      ts: now().toISOString(),
      prev_hash: prev,
      action: { type: ev.type, name: ev.name, phase: ev.phase ?? 'event' },
    };
    if (ev.target !== undefined) body.action.target = ev.target;
    if (ev.ref !== undefined) body.action.ref = ev.ref;
    if (ev.status !== undefined) body.status = ev.status;
    if (ev.session !== undefined) body.session = ev.session;
    if (ev.approver !== undefined) body.approver = typeof ev.approver === 'string' ? { kind: 'human', id: ev.approver } : ev.approver;
    if ('input' in ev) body.input_digest = contentDigest(ev.input, dkey);
    if ('output' in ev) body.output_digest = contentDigest(ev.output, dkey);
    if (capture === 'full' && ('input' in ev || 'output' in ev)) {
      body.content = {};
      for (const field of ['input', 'output']) {
        if (field in ev) body.content[field] = redact ? redact(ev[field], field) : ev[field];
      }
    }
    if (ev.meta !== undefined) body.meta = ev.meta;
    const problems = validateReceipt(body, { sealed: false });
    if (problems.length) throw new ReceiptError('invalid_event', problems.join('; '));
    return body;
  }

  async function doRecord(ev) {
    if (closed) throw new ReceiptError('closed', 'the recorder is closed');
    const receipt = sealReceipt(buildBody(ev), key);
    // The receipt is now part of the chain. A sink that fails to store it leaves a visible gap.
    seq += 1;
    prev = receipt.hash;
    for (const sink of sinks) {
      try {
        await sink.write(receipt);
      } catch (err) {
        const wrapped = new ReceiptError('sink_failed', `could not store receipt ${receipt.seq} in ${sink.kind ?? 'sink'}: ${err?.message ?? err}`);
        wrapped.cause = err;
        report(wrapped);
        if (failMode === 'closed' && sink.critical !== false) throw wrapped;
      }
    }
    return receipt;
  }

  const recorder = {
    agentId,
    get stream() {
      return stream;
    },
    /** The last receipt written: pass it as `head` to continue this stream later. */
    head() {
      return seq === 0 ? null : { stream, seq: seq - 1, hash: prev };
    },
    /**
     * Records one event. Calls are processed one after another in call order, so concurrent
     * calls still form a single, correct chain. Resolves to the sealed receipt.
     */
    record(event) {
      const run = tail.then(() => doRecord(event));
      tail = run.catch(() => {});
      return run;
    },
    async flush() {
      await tail;
      await Promise.all(sinks.map((s) => s.flush?.()));
    },
    async close() {
      await tail;
      closed = true;
      for (const s of sinks) await s.flush?.();
      for (const s of sinks) await s.close?.();
    },
  };
  return recorder;
}

/**
 * Wraps a tool function so every call leaves two receipts: an intent before it runs and a result
 * (ok or error) after. With failMode 'closed' the tool does not run if the intent cannot be stored.
 * A result that cannot be stored never turns a successful call into an error.
 *
 *   const refund = wrapTool(recorder, 'payments.refund', refundFn, { target: 'stripe' });
 *
 * Works with any function: Vercel AI SDK `execute`, MCP tool handlers, OpenAI function calls.
 * Inputs and outputs are converted to plain JSON first; by default only the first argument is
 * treated as the input (the rest is usually call context such as an abort signal).
 */
export function wrapTool(recorder, name, fn, { target, approver, session, type = 'tool_call', inputOf = (...args) => args[0], meta } = {}) {
  if (typeof fn !== 'function') throw new TypeError('wrapTool needs a function');
  const base = { type, name, target, approver, session, meta };
  return async function recordedTool(...args) {
    const intent = await recorder.record({ ...base, phase: 'intent', input: toJsonSafe(inputOf(...args)) });
    let output;
    try {
      output = await fn.apply(this, args);
    } catch (err) {
      await recorder.record({
        ...base,
        phase: 'result',
        ref: intent.seq,
        status: 'error',
        output: { error: String(err?.message ?? err).slice(0, 1000) },
      }).catch(() => {}); // the original error matters more than a failed error receipt
      throw err;
    }
    // The tool has already run. Failing now would make the caller think it did not and retry it
    // (a second refund, a second email). The failure is reported through onError instead, and the
    // missing result receipt stays visible as an intent without a result.
    await recorder.record({ ...base, phase: 'result', ref: intent.seq, status: 'ok', output: toJsonSafe(output) }).catch(() => {});
    return output;
  };
}
