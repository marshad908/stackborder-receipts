// Runs the examples like a user would and checks what they leave behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonl, verifyChain } from '../src/index.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function runExample(file) {
  const out = mkdtempSync(path.join(tmpdir(), 'sbr-example-'));
  try {
    execFileSync(process.execPath, [path.join(root, 'examples', file), '--out', out, '--quiet'], { cwd: root, stdio: 'pipe' });
    const text = readFileSync(path.join(out, 'receipts.jsonl'), 'utf8');
    const publicKey = readFileSync(path.join(out, 'keys', 'agent.pub'), 'utf8').trim();
    const { receipts, errors } = parseJsonl(text);
    assert.deepEqual(errors, []);
    return { text, receipts, publicKey };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

const names = (receipts, session) => receipts.filter((r) => r.session === session).map((r) => `${r.action.name}/${r.action.phase}/${r.status ?? ''}`);

test('support agent: one valid chain, refusals leave no payment', () => {
  const { text, receipts, publicKey } = runExample('support-refund-agent.mjs');
  const result = verifyChain(receipts, publicKey, { agentId: 'support-agent', requireGenesis: true });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(receipts.length, 38);

  // EUR 240 refund: approved by a person before the payment.
  const t502 = names(receipts, 'T-502');
  assert.ok(t502.indexOf('refund.approval/event/ok') < t502.indexOf('payments.refund/intent/'));
  assert.equal(receipts.find((r) => r.session === 'T-502' && r.action.name === 'payments.refund').approver.kind, 'human');

  // Refused by policy: the refusal is on record and no payment was attempted.
  assert.ok(names(receipts, 'T-503').includes('refund.policy/event/denied'));
  assert.ok(!names(receipts, 'T-503').some((n) => n.startsWith('payments.refund')));

  // Failed payment: the attempt and the error are both on record.
  assert.ok(names(receipts, 'T-504').includes('payments.refund/intent/'));
  assert.ok(names(receipts, 'T-504').includes('payments.refund/result/error'));

  // Only digests: no ticket text or order data in the receipts.
  assert.ok(!text.includes('charger') && !text.includes('c_83'));
  assert.ok(receipts.every((r) => r.content === undefined));
});

test('finance agent: one valid chain, held invoices are never paid', () => {
  const { text, receipts, publicKey } = runExample('finance-invoice-agent.mjs');
  const result = verifyChain(receipts, publicKey, { agentId: 'ap-agent', requireGenesis: true });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(receipts.length, 33);

  const paid = new Set(receipts.filter((r) => r.action.name === 'payments.schedule' && r.status === 'ok').map((r) => r.session));
  assert.deepEqual([...paid].sort(), ['INV-881', 'INV-882']);
  assert.equal(receipts.find((r) => r.session === 'INV-882' && r.action.name === 'payments.schedule').approver.id, 'controller@company.example');
  for (const held of ['INV-883', 'INV-884']) assert.ok(names(receipts, held).includes('invoice.checks/event/denied'));

  assert.ok(!text.includes('DE89370400440532013000') && !text.includes('LT121000011101001000'));
});
