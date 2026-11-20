import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { createRecorder, exportPublicKey, fileSink, httpSink, memorySink, parseJsonl, readHead, verifyChain } from '../src/index.js';
import { makeChain, PRIVATE_KEY, readBody, startServer, tempDir } from './helpers.js';

const PUB = exportPublicKey(PRIVATE_KEY);

test('fileSink writes one receipt per line and creates folders', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const file = path.join(dir, 'a', 'b', 'r.jsonl');
    const sink = fileSink(file);
    const chain = await makeChain(3);
    await Promise.all(chain.map((r) => sink.write(r)));
    await sink.close();
    const text = await readFile(file, 'utf8');
    assert.equal(text.split('\n').length, 4);
    assert.ok(text.endsWith('\n'));
    assert.equal(verifyChain(parseJsonl(text).receipts, PUB).ok, true);
  } finally {
    await cleanup();
  }
});

test('fileSink starts on a new line after a cut-off file, and readHead skips the broken line', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const file = path.join(dir, 'r.jsonl');
    const chain = await makeChain(3);
    await writeFile(file, `${JSON.stringify(chain[0])}\n${JSON.stringify(chain[1])}\n{"v":1,"agent_`);
    assert.deepEqual(await readHead(file), { stream: 'main', seq: 1, hash: chain[1].hash });
    const sink = fileSink(file);
    await sink.write(chain[2]);
    await sink.close();
    const { receipts, errors } = parseJsonl(await readFile(file, 'utf8'));
    assert.equal(receipts.length, 3);
    assert.equal(errors.length, 1, 'the cut-off line stays visible as evidence of the crash');
  } finally {
    await cleanup();
  }
});

test('readHead: missing file, empty file, other agents, damaged last receipt', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    assert.equal(await readHead(path.join(dir, 'missing.jsonl')), null);
    const empty = path.join(dir, 'empty.jsonl');
    await writeFile(empty, '');
    assert.equal(await readHead(empty), null);

    const mine = await makeChain(2);
    const theirs = await makeChain(1, { agentId: 'agt_other' });
    const mixed = path.join(dir, 'mixed.jsonl');
    await writeFile(mixed, [...mine, ...theirs].map((r) => JSON.stringify(r)).join('\n') + '\n');
    assert.equal((await readHead(mixed, { agentId: 'agt_test' })).seq, 1);

    const damaged = path.join(dir, 'damaged.jsonl');
    await writeFile(damaged, `${JSON.stringify({ ...mine[1], meta: { changed: true } })}\n`);
    await assert.rejects(readHead(damaged), (e) => e.code === 'bad_head');
  } finally {
    await cleanup();
  }
});

test('httpSink batches receipts and sends the token', async () => {
  const batches = [];
  const server = await startServer(async (req, res) => {
    const body = await readBody(req);
    batches.push({ auth: req.headers.authorization, ua: req.headers['user-agent'], n: body.receipts.length });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, accepted: body.receipts.length, duplicates: 0, rejected: [] }));
  });
  try {
    const sink = httpSink({ url: server.url, token: 'tok_1', batchSize: 4, flushIntervalMs: 10_000, flushOnExit: false });
    for (const r of await makeChain(10)) sink.write(r);
    await sink.close();
    assert.deepEqual(batches.map((b) => b.n), [4, 4, 2]);
    assert.equal(batches[0].auth, 'Bearer tok_1');
    assert.match(batches[0].ua, /^stackborder-receipts\//);
    assert.equal(sink.stats.accepted, 10);
    assert.equal(sink.pending, 0);
  } finally {
    await server.close();
  }
});

test('httpSink retries 503 and network errors, honours Retry-After, keeps order', async () => {
  let calls = 0;
  const seen = [];
  const server = await startServer(async (req, res) => {
    const body = await readBody(req);
    calls += 1;
    if (calls === 1) {
      res.statusCode = 503;
      res.setHeader('retry-after', '0');
      return res.end('busy');
    }
    if (calls === 2) return req.socket.destroy();
    seen.push(...body.receipts.map((r) => r.seq));
    res.end(JSON.stringify({ accepted: body.receipts.length }));
  });
  try {
    const errors = [];
    const sink = httpSink({ url: server.url, token: 't', retryBaseMs: 5, flushOnExit: false, onError: (e) => errors.push(e) });
    for (const r of await makeChain(3)) sink.write(r);
    await sink.flush();
    assert.deepEqual(seen, [0, 1, 2]);
    assert.equal(sink.stats.failedAttempts, 2);
    assert.equal(errors.length, 0, 'retried failures that later succeed are not reported');
    await sink.close();
  } finally {
    await server.close();
  }
});

test('httpSink pauses on 401 without losing receipts, and resume() sends them', async () => {
  let authorized = false;
  let received = 0;
  const server = await startServer(async (req, res) => {
    const body = await readBody(req);
    if (!authorized) {
      res.statusCode = 401;
      return res.end('bad token');
    }
    received += body.receipts.length;
    res.end('{}');
  });
  try {
    const errors = [];
    const sink = httpSink({ url: server.url, token: 't', flushOnExit: false, onError: (e) => errors.push(e) });
    for (const r of await makeChain(3)) sink.write(r);
    await sink.flush();
    assert.equal(sink.paused, true);
    assert.equal(sink.pending, 3);
    assert.equal(errors[0].status, 401);
    authorized = true;
    await sink.resume();
    assert.equal(received, 3);
    assert.equal(sink.pending, 0);
    await sink.close();
  } finally {
    await server.close();
  }
});

test('httpSink drops a batch the server refuses (400) and reports it, then continues', async () => {
  let calls = 0;
  const server = await startServer(async (req, res) => {
    await readBody(req);
    calls += 1;
    res.statusCode = calls === 1 ? 400 : 200;
    res.end(calls === 1 ? 'bad body' : '{}');
  });
  try {
    const errors = [];
    const sink = httpSink({ url: server.url, token: 't', batchSize: 2, flushIntervalMs: 10_000, flushOnExit: false, onError: (e) => errors.push(e) });
    for (const r of await makeChain(4)) sink.write(r);
    await sink.close();
    assert.equal(sink.stats.rejected, 2);
    assert.equal(sink.stats.sent, 2);
    assert.match(errors[0].message, /HTTP 400/);
  } finally {
    await server.close();
  }
});

test('httpSink reports receipts the server rejected individually', async () => {
  const server = await startServer(async (req, res) => {
    await readBody(req);
    res.end(JSON.stringify({ accepted: 1, rejected: [{ stream: 'main', seq: 1, code: 'seq_gap' }] }));
  });
  try {
    const errors = [];
    const results = [];
    const sink = httpSink({ url: server.url, token: 't', flushOnExit: false, onError: (e) => errors.push(e), onResult: (b) => results.push(b) });
    for (const r of await makeChain(2)) sink.write(r);
    await sink.close();
    assert.equal(sink.stats.rejected, 1);
    assert.match(errors[0].message, /seq 1 \(seq_gap\)/);
    assert.equal(results.length, 1);
  } finally {
    await server.close();
  }
});

test('httpSink keeps at most maxQueue receipts while offline, dropping the oldest', async () => {
  const errors = [];
  const sink = httpSink({
    url: 'http://127.0.0.1:9/never',
    token: 't',
    maxQueue: 3,
    flushIntervalMs: 60_000,
    batchSize: 100,
    flushOnExit: false,
    fetch: async () => { throw new Error('offline'); },
    maxRetries: 0,
    onError: (e) => errors.push(e),
  });
  const chain = await makeChain(5);
  for (const r of chain) sink.write(r);
  assert.equal(sink.pending, 3);
  assert.equal(sink.stats.dropped, 2);
  assert.ok(errors.some((e) => e.code === 'queue_overflow'));
});

test('httpSink keeps batches under maxBatchBytes and splits again on 413, without losing a receipt', async () => {
  const LIMIT = 200_000; // the server accepts less than the client was told
  const seen = [];
  let tooLarge = 0;
  const server = await startServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    if (raw.length > LIMIT) {
      tooLarge += 1;
      res.statusCode = 413;
      return res.end('too large');
    }
    const body = JSON.parse(raw.toString('utf8'));
    seen.push(...body.receipts.map((r) => r.seq));
    res.end(JSON.stringify({ accepted: body.receipts.length }));
  });
  try {
    const errors = [];
    const sink = httpSink({ url: server.url, token: 't', maxBatchBytes: 500_000, flushIntervalMs: 10_000, flushOnExit: false, onError: (e) => errors.push(e) });
    const mem = memorySink();
    const rec = createRecorder({ agentId: 'agt_test', privateKey: PRIVATE_KEY, sinks: [mem], stream: 'main', capture: 'full' });
    for (let i = 0; i < 12; i++) await rec.record({ type: 'tool_call', name: 'big', input: { blob: 'x'.repeat(40_000), i } });
    for (const r of mem.receipts) sink.write(r);
    await sink.close();
    assert.deepEqual(seen, Array.from({ length: 12 }, (_, i) => i), 'every receipt arrives once, in order');
    assert.ok(tooLarge >= 1, 'the server did refuse a batch');
    assert.equal(sink.stats.rejected, 0);
    assert.equal(errors.length, 0);
  } finally {
    await server.close();
  }
});

test('httpSink reports a single receipt the server refuses as too large and moves on', async () => {
  const server = await startServer(async (req, res) => {
    const body = await readBody(req);
    if (body.receipts.some((r) => r.seq === 1)) {
      res.statusCode = 413;
      return res.end('too large');
    }
    res.end(JSON.stringify({ accepted: body.receipts.length }));
  });
  try {
    const errors = [];
    const sink = httpSink({ url: server.url, token: 't', flushIntervalMs: 10_000, flushOnExit: false, onError: (e) => errors.push(e) });
    for (const r of await makeChain(3)) sink.write(r);
    await sink.close();
    assert.equal(sink.stats.rejected, 1);
    assert.equal(sink.stats.sent, 2);
    assert.equal(errors[0].code, 'receipt_too_large');
  } finally {
    await server.close();
  }
});

test('httpSink option checks', () => {
  assert.throws(() => httpSink({ url: 'https://example.com/x', token: 't', maxBatchBytes: 1000 }), /maxBatchBytes/);
  assert.throws(() => httpSink({ url: 'nope', token: 't' }), /valid url/);
  assert.throws(() => httpSink({ url: 'ftp://x', token: 't' }), /http/);
  assert.throws(() => httpSink({ url: 'http://example.com/x', token: 't' }), /https/);
  assert.throws(() => httpSink({ url: 'https://example.com/x' }), /token/);
  assert.throws(() => httpSink({ url: 'https://example.com/x', token: 't', batchSize: 0 }), /batchSize/);
});
