#!/usr/bin/env node
// Command-line interface for @stackborder/receipts.
//
// Exit codes
//   0  done (verify: every receipt and every link is valid)
//   1  usage error or a file could not be read or written
//   2  verify found a problem in the receipts
import { parseArgs } from 'node:util';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  anchorOrder,
  exportPublicKey,
  generateKeys,
  keyFingerprint,
  loadPublicKey,
  merkleRoot,
  parseJsonl,
  verifyChain,
  VERSION,
} from '../src/index.js';

const EXIT_ERROR = 1;
const EXIT_INVALID = 2;

const HELP = `stackborder-receipts ${VERSION}
Signed, tamper-evident receipts for AI agent actions.

Usage
  stackborder-receipts keygen [--dir <folder>] [--force]
      Create a signing key pair and a digest key for one agent.
      Writes agent.key and digest.key (secret) and agent.pub (share it).

  stackborder-receipts verify <receipts.jsonl> --pubkey <key-or-file> [--agent <id>] [--require-genesis]
      Check every receipt (hash and signature) and every link (no gaps, reordering or forks).
      Works offline: no server is involved.

  stackborder-receipts root <receipts.jsonl> [--agent <id>] [--day YYYY-MM-DD]
      Print the daily Merkle root per agent, to compare with a published anchors.json.

Options
  --json      Machine-readable output
  -v, --version
  -h, --help

Exit codes: 0 ok, 1 usage or file error, 2 verification failed.`;

class UsageError extends Error {}

function print(text) {
  process.stdout.write(`${text}\n`);
}

async function readPublicKey(value) {
  if (!value) throw new UsageError('--pubkey is required (an ed25519:… key or a file containing it)');
  const text = value.trim();
  if (text.startsWith('ed25519:') || text.startsWith('-----BEGIN')) return loadPublicKey(text);
  let content;
  try {
    content = await readFile(value, 'utf8');
  } catch {
    throw new UsageError(`cannot read public key file ${value}`);
  }
  return loadPublicKey(content.trim());
}

async function readReceipts(file) {
  if (!file) throw new UsageError('give the receipts file, e.g. receipts.jsonl');
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    throw new UsageError(`cannot read ${file}`);
  }
  return parseJsonl(text);
}

async function keygen(values) {
  const dir = path.resolve(values.dir ?? '.');
  await mkdir(dir, { recursive: true });
  const keys = generateKeys();
  const files = {
    'agent.key': `${keys.privateKey}\n`,
    'digest.key': `${keys.digestKey}\n`,
    'agent.pub': `${keys.publicKey}\n`,
  };
  for (const [name, content] of Object.entries(files)) {
    const secret = name !== 'agent.pub';
    try {
      await writeFile(path.join(dir, name), content, { flag: values.force ? 'w' : 'wx', mode: secret ? 0o600 : 0o644 });
    } catch (err) {
      if (err.code === 'EEXIST') throw new UsageError(`${path.join(dir, name)} already exists (use --force to replace it)`);
      throw err;
    }
  }
  const fingerprint = keyFingerprint(keys.publicKey);
  if (values.json) {
    print(JSON.stringify({ dir, publicKey: keys.publicKey, fingerprint }, null, 2));
    return 0;
  }
  print(`Created in ${dir}:
  agent.key    signing key  (secret: keep it out of git, load it from a secret store)
  digest.key   digest key   (secret)
  agent.pub    public key   (share it: paste it into Stackborder, give it to auditors)

Public key   ${keys.publicKey}
Fingerprint  ${fingerprint}

Environment variables for your agent:
  STACKBORDER_AGENT_KEY=$(cat agent.key)
  STACKBORDER_DIGEST_KEY=$(cat digest.key)`);
  return 0;
}

async function verify(file, values) {
  const key = await readPublicKey(values.pubkey);
  const { receipts, errors: parseErrors } = await readReceipts(file);
  const result = verifyChain(receipts, key, { agentId: values.agent, requireGenesis: Boolean(values['require-genesis']) });
  const ok = result.ok && parseErrors.length === 0;
  if (values.json) {
    print(JSON.stringify({ ok, file, publicKey: exportPublicKey(key), parseErrors, ...result }, null, 2));
    return ok ? 0 : EXIT_INVALID;
  }
  print(`${ok ? '✓' : '✗'} ${file}`);
  print(`  agent        ${result.agentId ?? '(none)'}`);
  print(`  key          ${keyFingerprint(key)}`);
  print(`  receipts     ${result.total} read, ${result.valid} valid`);
  for (const s of result.streams) print(`  stream       ${s.stream}  seq ${s.first}–${s.last}  (${s.count})`);
  for (const e of parseErrors) print(`  ✗ line ${e.line}: ${e.message}`);
  for (const e of result.errors) print(`  ✗ ${e.seq === null ? `#${e.index + 1}` : `seq ${e.seq}`}${e.stream ? ` [${e.stream}]` : ''}: ${e.message}`);
  if (result.errorCount > result.errors.length) print(`  … and ${result.errorCount - result.errors.length} more problems`);
  if (ok) print('  Every receipt is signed by this key and the chain is complete.');
  return ok ? 0 : EXIT_INVALID;
}

async function root(file, values) {
  const { receipts, errors } = await readReceipts(file);
  if (values.day && !/^\d{4}-\d{2}-\d{2}$/.test(values.day)) throw new UsageError('--day must look like 2026-01-31');
  const valid = receipts.filter((r) => r && typeof r.agent_id === 'string' && typeof r.ts === 'string' && typeof r.hash === 'string');
  const groups = new Map();
  for (const r of valid) {
    if (values.agent && r.agent_id !== values.agent) continue;
    const day = r.ts.slice(0, 10);
    if (values.day && day !== values.day) continue;
    const k = `${day} ${r.agent_id}`;
    if (!groups.has(k)) groups.set(k, { day, agentId: r.agent_id, receipts: [] });
    groups.get(k).receipts.push(r);
  }
  const rows = [...groups.values()]
    .sort((a, b) => (a.day + a.agentId).localeCompare(b.day + b.agentId))
    .map((g) => {
      const ordered = anchorOrder(g.receipts);
      return { day: g.day, agentId: g.agentId, count: ordered.length, root: merkleRoot(ordered.map((r) => r.hash)) };
    });
  if (values.json) print(JSON.stringify({ file, parseErrors: errors, anchors: rows }, null, 2));
  else {
    for (const r of rows) print(`${r.day}  ${r.agentId}  ${r.count} receipts  ${r.root}`);
    if (!rows.length) print('No receipts found.');
    for (const e of errors) print(`✗ line ${e.line}: ${e.message}`);
  }
  return 0;
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      force: { type: 'boolean' },
      pubkey: { type: 'string' },
      agent: { type: 'string' },
      day: { type: 'string' },
      'require-genesis': { type: 'boolean' },
      json: { type: 'boolean' },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.version) {
    print(VERSION);
    return 0;
  }
  const [command, file] = positionals;
  if (values.help || !command) {
    print(HELP);
    return values.help ? 0 : EXIT_ERROR;
  }
  switch (command) {
    case 'keygen':
      return keygen(values);
    case 'verify':
      return verify(file, values);
    case 'root':
      return root(file, values);
    default:
      throw new UsageError(`unknown command "${command}" (try --help)`);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    const known = err instanceof UsageError || err?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' || err?.name === 'KeyFormatError';
    process.stderr.write(`stackborder-receipts: ${known ? err.message : err?.stack ?? err}\n`);
    process.exitCode = EXIT_ERROR;
  },
);
