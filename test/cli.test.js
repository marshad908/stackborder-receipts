import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { exportPublicKey, merkleRoot } from '../src/index.js';
import { makeChain, PRIVATE_KEY, runCli, tempDir } from './helpers.js';

const PUB = exportPublicKey(PRIVATE_KEY);
const writeJsonl = (file, receipts) => writeFile(file, receipts.map((r) => JSON.stringify(r)).join('\n') + '\n');

test('--version and --help', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal((await runCli(['--version'])).stdout.trim(), pkg.version);
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /keygen/);
  assert.equal((await runCli([])).code, 1, 'no command is a usage error');
});

test('keygen writes three files, refuses to overwrite, and --force replaces them', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const out = await runCli(['keygen', '--dir', dir]);
    assert.equal(out.code, 0, out.stderr);
    const key = (await readFile(path.join(dir, 'agent.key'), 'utf8')).trim();
    const pub = (await readFile(path.join(dir, 'agent.pub'), 'utf8')).trim();
    assert.match(key, /^sbk_ed25519_/);
    assert.match((await readFile(path.join(dir, 'digest.key'), 'utf8')).trim(), /^sbd_/);
    assert.equal(exportPublicKey(key), pub);
    assert.match(out.stdout, new RegExp(pub.replace(/[-]/g, '\\-')));
    if (process.platform !== 'win32') assert.equal((await stat(path.join(dir, 'agent.key'))).mode & 0o777, 0o600);

    const again = await runCli(['keygen', '--dir', dir]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists/);
    assert.equal((await readFile(path.join(dir, 'agent.key'), 'utf8')).trim(), key, 'the old key is untouched');

    assert.equal((await runCli(['keygen', '--dir', dir, '--force'])).code, 0);
    assert.notEqual((await readFile(path.join(dir, 'agent.key'), 'utf8')).trim(), key);
  } finally {
    await cleanup();
  }
});

test('verify: valid file exits 0, tampered file exits 2 and says where', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const chain = await makeChain(5);
    const good = path.join(dir, 'good.jsonl');
    await writeJsonl(good, chain);
    const pubFile = path.join(dir, 'agent.pub');
    await writeFile(pubFile, `${PUB}\n`);

    const ok = await runCli(['verify', good, '--pubkey', pubFile]);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /5 read, 5 valid/);

    const bad = path.join(dir, 'bad.jsonl');
    const tampered = [...chain];
    tampered[2] = { ...tampered[2], action: { ...tampered[2].action, name: 'evil' } };
    tampered.splice(4, 1);
    await writeJsonl(bad, tampered);
    const fail = await runCli(['verify', bad, '--pubkey', PUB]);
    assert.equal(fail.code, 2);
    assert.match(fail.stdout, /seq 2 .*changed/);

    const json = await runCli(['verify', bad, '--pubkey', PUB, '--json']);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.ok, false);
    assert.deepEqual(parsed.errors.map((e) => e.code), ['hash_mismatch']);
  } finally {
    await cleanup();
  }
});

test('verify: a cut-off last line fails verification and is explained', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const file = path.join(dir, 'r.jsonl');
    const chain = await makeChain(2);
    await writeFile(file, `${JSON.stringify(chain[0])}\n${JSON.stringify(chain[1]).slice(0, 30)}`);
    const out = await runCli(['verify', file, '--pubkey', PUB]);
    assert.equal(out.code, 2);
    assert.match(out.stdout, /incomplete/);
  } finally {
    await cleanup();
  }
});

test('verify: usage errors exit 1 with a readable message', async () => {
  assert.equal((await runCli(['verify', 'missing.jsonl', '--pubkey', PUB])).code, 1);
  const noKey = await runCli(['verify', 'x.jsonl']);
  assert.equal(noKey.code, 1);
  assert.match(noKey.stderr, /--pubkey is required/);
  const privateAsPublic = await runCli(['verify', 'x.jsonl', '--pubkey', PRIVATE_KEY]);
  assert.match(privateAsPublic.stderr, /cannot read public key file|private key/);
  assert.equal((await runCli(['frobnicate'])).code, 1);
});

test('root prints the daily anchor root', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const chain = await makeChain(4);
    const file = path.join(dir, 'r.jsonl');
    await writeJsonl(file, [chain[2], chain[0], chain[3], chain[1]]);
    const out = await runCli(['root', file, '--json']);
    assert.equal(out.code, 0, out.stderr);
    const { anchors } = JSON.parse(out.stdout);
    assert.deepEqual(anchors, [{ day: '2026-12-01', agentId: 'agt_test', count: 4, root: merkleRoot(chain.map((r) => r.hash)) }]);
    assert.equal((await runCli(['root', file, '--day', 'yesterday'])).code, 1);
  } finally {
    await cleanup();
  }
});
