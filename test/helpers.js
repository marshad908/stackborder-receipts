// Shared test utilities. Nothing here touches the public internet.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRecorder, memorySink } from '../src/index.js';

export const CLI = fileURLToPath(new URL('../bin/stackborder-receipts.js', import.meta.url));

// A fixed key so failures are reproducible. Never use a published key for real agents.
export const PRIVATE_KEY = `sbk_ed25519_${Buffer.alloc(32, 7).toString('base64url')}`;
export const OTHER_PRIVATE_KEY = `sbk_ed25519_${Buffer.alloc(32, 9).toString('base64url')}`;
export const DIGEST_KEY = `sbd_${Buffer.alloc(32, 3).toString('base64url')}`;

export async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'sb-receipts-'));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** A clock that starts at a fixed time and moves 1 ms per call. */
export function fakeClock(start = '2026-12-01T10:00:00.000Z') {
  let t = Date.parse(start);
  return () => new Date(t++);
}

/** Records n simple events and returns the receipts. */
export async function makeChain(n, options = {}) {
  const sink = memorySink();
  const rec = createRecorder({ agentId: 'agt_test', privateKey: PRIVATE_KEY, sinks: [sink], stream: 'main', now: fakeClock(), ...options });
  for (let i = 0; i < n; i++) await rec.record({ type: 'tool_call', name: `tool.${i}`, input: { i } });
  return sink.receipts;
}

/** Starts an HTTP server on a random local port. */
export async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/ingest`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

export async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Runs the CLI and resolves to { code, stdout, stderr }. */
export function runCli(args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, NO_COLOR: '1' }, ...options });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
