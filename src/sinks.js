// Where receipts go. A sink is any object with write(receipt) and optionally flush() and close().
// `critical: true` means a failed write counts as a failed record (see failMode in the recorder).
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { ReceiptError, receiptDigestHex, validateReceipt } from './receipt.js';
import { VERSION } from './version.js';

/** Keeps receipts in an array. For tests and for in-process inspection. */
export function memorySink() {
  const receipts = [];
  return {
    kind: 'memory',
    critical: true,
    receipts,
    write(receipt) {
      receipts.push(receipt);
    },
  };
}

/**
 * Appends one receipt per line to a JSON Lines file. The file is the local, offline copy that
 * `stackborder-receipts verify` can check without any server.
 */
export function fileSink(filePath, { fsync = false } = {}) {
  if (typeof filePath !== 'string' || !filePath) throw new TypeError('fileSink needs a file path');
  let handle = null;
  let opening = null;
  let queue = Promise.resolve();

  async function ensureOpen() {
    if (handle) return handle;
    opening ??= (async () => {
      await mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
      const h = await open(filePath, 'a+');
      try {
        // After a crash the last line may be cut off: start the next receipt on a fresh line.
        const { size } = await h.stat();
        if (size > 0) {
          const last = Buffer.alloc(1);
          await h.read(last, 0, 1, size - 1);
          if (last[0] !== 0x0a) await h.write('\n');
        }
      } catch (err) {
        await h.close().catch(() => {});
        throw err;
      }
      handle = h;
      return h;
    })().catch((err) => {
      opening = null;
      throw err;
    });
    return opening;
  }

  return {
    kind: 'file',
    critical: true,
    path: filePath,
    write(receipt) {
      const line = `${JSON.stringify(receipt)}\n`;
      const run = queue.then(async () => {
        const h = await ensureOpen();
        await h.write(line);
        if (fsync) await h.datasync();
      });
      queue = run.catch(() => {});
      return run;
    },
    async flush() {
      await queue;
      if (handle) await handle.datasync().catch(() => {});
    },
    async close() {
      await queue;
      if (handle) {
        const h = handle;
        handle = null;
        opening = null;
        await h.close();
      }
    },
  };
}

/**
 * Reads the last receipt of an agent from a JSON Lines file, so a restarted process can continue
 * the same stream instead of starting a new one. Returns { stream, seq, hash } or null.
 * A cut-off last line is skipped. A last receipt that fails its hash check stops the resume:
 * continuing after a damaged receipt would hide the damage.
 */
export async function readHead(filePath, { agentId } = {}) {
  let h;
  try {
    h = await open(filePath, 'r');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const { size } = await h.stat();
    if (!size) return null;
    const length = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(length);
    await h.read(buf, 0, length, size - length);
    const lines = buf.toString('utf8').split('\n');
    if (size > length) lines.shift(); // probably a partial line
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        continue; // cut off by a crash
      }
      if (agentId !== undefined && r?.agent_id !== agentId) continue;
      if (validateReceipt(r).length || `sha256:${receiptDigestHex(r)}` !== r.hash) {
        throw new ReceiptError('bad_head', `the last receipt in ${filePath} is damaged; start a new stream instead of resuming`);
      }
      return { stream: r.stream, seq: r.seq, hash: r.hash };
    }
    return null;
  } finally {
    await h.close();
  }
}

// Not unref'd: while an upload is retrying, the process must stay alive until it is done. An unref'd
// timer let Node exit in the middle of `await recorder.close()` (exit code 13, receipts never sent).
// The idle flush timer in httpSink stays unref'd, so a quiet agent does not keep the process running.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Uploads receipts in batches to a Stackborder workspace (or any server that speaks the same
 * protocol, see SPEC.md). Writes never block the agent: receipts are queued and sent in the
 * background, retried with exponential backoff on network errors, 408, 429 and 5xx.
 * On 401/403 uploading pauses until resume() is called, and nothing is lost meanwhile.
 * Call flush() before a serverless function returns, and close() on shutdown.
 */
export function httpSink({
  url,
  token,
  batchSize = 100,
  maxBatchBytes = 900_000,
  flushIntervalMs = 2000,
  maxQueue = 10_000,
  timeoutMs = 15_000,
  maxRetries = 6,
  retryBaseMs = 500,
  fetch: fetchImpl = globalThis.fetch,
  onError,
  onResult,
  flushOnExit = true,
} = {}) {
  let endpoint;
  try {
    endpoint = new URL(url);
  } catch {
    throw new TypeError('httpSink needs a valid url');
  }
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') throw new TypeError('httpSink url must be http(s)');
  if (endpoint.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
    throw new TypeError('httpSink url must use https (plain http is only allowed for localhost)');
  }
  if (typeof token !== 'string' || !token.trim()) throw new TypeError('httpSink needs a token');
  if (typeof fetchImpl !== 'function') throw new TypeError('httpSink needs fetch (Node 18+)');
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) throw new RangeError('batchSize must be 1-500');
  if (!Number.isInteger(maxBatchBytes) || maxBatchBytes < 70_000) throw new RangeError('maxBatchBytes must be an integer of at least 70000 (one receipt can be 64 KiB)');

  const queue = [];
  // Lowered when the server answers 413, so a smaller limit than ours is respected from then on.
  let byteLimit = maxBatchBytes;
  const sizes = new WeakMap();
  const sizeOf = (r) => {
    let n = sizes.get(r);
    if (n === undefined) {
      n = Buffer.byteLength(JSON.stringify(r)) + 1;
      sizes.set(r, n);
    }
    return n;
  };
  /** Takes the next batch off the queue: at most batchSize receipts and byteLimit bytes, but always one. */
  function takeBatch() {
    let n = 0;
    let bytes = 16; // {"receipts":[]}
    while (n < queue.length && n < batchSize) {
      const size = sizeOf(queue[n]);
      if (n > 0 && bytes + size > byteLimit) break;
      bytes += size;
      n++;
    }
    return queue.splice(0, n);
  }
  const stats = { sent: 0, accepted: 0, duplicates: 0, rejected: 0, dropped: 0, failedAttempts: 0 };
  let flushing = null;
  let paused = false;
  let closed = false;
  let timer = null;

  const report = (err) => {
    if (onError) onError(err);
    else console.error(`[stackborder-receipts] ${err.message}`);
  };

  function schedule() {
    if (timer || closed || paused || !queue.length) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch(() => {});
    }, flushIntervalMs);
    timer.unref?.();
  }

  function enforceLimit() {
    if (queue.length <= maxQueue) return;
    const n = queue.length - maxQueue;
    queue.splice(0, n);
    stats.dropped += n;
    report(new ReceiptError('queue_overflow', `upload queue full: ${n} oldest receipts dropped (they remain in any file sink)`));
  }

  async function sendBatch(batch) {
    for (let attempt = 0; ; attempt++) {
      let res;
      let error;
      try {
        res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'user-agent': `stackborder-receipts/${VERSION}`,
          },
          body: JSON.stringify({ receipts: batch }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        error = new ReceiptError('upload_failed', `upload failed: ${err?.message ?? err}`);
      }
      if (res) {
        if (res.ok) return { delivered: true, body: await res.json().catch(() => ({})) };
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        error = new ReceiptError('upload_failed', `upload failed: HTTP ${res.status} ${detail}`.trim());
        error.status = res.status;
        if (res.status === 401 || res.status === 403) return { pause: true, error };
        if (res.status === 413) return { tooLarge: true, error };
        if (!(res.status === 408 || res.status === 429 || res.status >= 500)) return { drop: true, error };
      }
      stats.failedAttempts += 1;
      if (attempt >= maxRetries || closed) return { error };
      const retryAfter = res?.headers.get('retry-after');
      const delay = retryAfter && /^\d+$/.test(retryAfter)
        ? Math.min(Number(retryAfter) * 1000, 60_000)
        : Math.min(retryBaseMs * 2 ** attempt, 30_000) * (0.5 + Math.random() / 2);
      await sleep(delay);
    }
  }

  function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      try {
        while (queue.length && !paused) {
          const batch = takeBatch(); // taken out, so overflow can never drop it mid-flight
          const out = await sendBatch(batch);
          if (out.tooLarge && batch.length > 1) {
            // The server accepts less than we sent: send the same receipts again in smaller batches.
            byteLimit = Math.max(1, Math.floor(batch.reduce((n, r) => n + sizeOf(r), 0) / 2));
            queue.unshift(...batch);
            continue;
          }
          if (out.tooLarge) {
            stats.rejected += 1;
            report(new ReceiptError('receipt_too_large', `server refused a single receipt as too large (seq ${batch[0]?.seq}); it remains in any file sink`));
            continue;
          }
          if (out.delivered) {
            const body = out.body ?? {};
            stats.sent += batch.length;
            stats.accepted += Number(body.accepted) || 0;
            stats.duplicates += Number(body.duplicates) || 0;
            const rejected = Array.isArray(body.rejected) ? body.rejected : [];
            stats.rejected += rejected.length;
            if (rejected.length) {
              const first = rejected[0];
              report(new ReceiptError('receipts_rejected', `server rejected ${rejected.length} receipt(s), first: seq ${first.seq} (${first.code})`));
            }
            onResult?.(body);
          } else if (out.drop) {
            stats.rejected += batch.length;
            report(out.error);
          } else {
            queue.unshift(...batch);
            enforceLimit();
            report(out.error);
            if (out.pause) paused = true;
            break;
          }
        }
      } finally {
        flushing = null;
        schedule();
      }
    })();
    return flushing;
  }

  const onExit = () => {
    if (queue.length && !paused) flush().catch(() => {});
  };
  if (flushOnExit) process.once('beforeExit', onExit);

  return {
    kind: 'http',
    critical: false,
    stats,
    get pending() {
      return queue.length;
    },
    get paused() {
      return paused;
    },
    write(receipt) {
      if (closed) throw new ReceiptError('sink_closed', 'httpSink is closed');
      queue.push(receipt);
      enforceLimit();
      if (queue.length >= batchSize) flush().catch(() => {});
      else schedule();
    },
    flush,
    resume() {
      paused = false;
      return flush();
    },
    async close() {
      if (timer) clearTimeout(timer);
      timer = null;
      await flush();
      closed = true;
      process.removeListener('beforeExit', onExit);
    },
  };
}
