#!/usr/bin/env node
// An accounts-payable agent: it reads incoming invoices, checks them against purchase orders and
// vendor master data, asks the controller for large amounts, and schedules payments.
//
//   node examples/finance-invoice-agent.mjs
//   node examples/finance-invoice-agent.mjs --upload https://stackborder.com/api/agents/ingest --token sba_...
//
// What it shows:
// - every payment can be traced back to the invoice, the checks and the person or rule that allowed it
// - a changed bank account (the classic invoice fraud) stops the payment, and the stop is on record
// - four-eyes approval above EUR 5,000, recorded with who approved
// - one session per invoice, so an auditor can pull the full story of one payment
//
// The extraction "model" is a small parser so the example runs offline and gives the same result
// every time. In a real agent you wrap your LLM or OCR call in the same way.
import { wrapTool } from '@stackborder/receipts';
import { setup } from './lib/setup.mjs';

const { recorder, say, finish } = setup({ example: 'finance-invoice-agent', agentId: 'ap-agent' });

// ---------- stand-ins for the ERP, the bank and the inbox ----------

const VENDORS = {
  'V-10': { name: 'Bürobedarf Weber GmbH', iban: 'DE89370400440532013000' },
  'V-20': { name: 'Nordcloud Hosting AB', iban: 'SE4550000000058398257466' },
  'V-30': { name: 'Logistik Huber KG', iban: 'AT611904300234573201' },
  'V-40': { name: 'Studio Rossi SRL', iban: 'IT60X0542811101000000123456' },
};

const PURCHASE_ORDERS = {
  'PO-7001': { vendor: 'V-10', amount: 420 },
  'PO-7002': { vendor: 'V-20', amount: 7800 },
  'PO-7003': { vendor: 'V-30', amount: 2150 },
  'PO-7004': { vendor: 'V-40', amount: 1000 },
};

const INBOX = [
  { id: 'INV-881', text: 'Vendor V-10 · PO-7001 · EUR 420.00 · IBAN DE89370400440532013000' },
  { id: 'INV-882', text: 'Vendor V-20 · PO-7002 · EUR 7800.00 · IBAN SE4550000000058398257466' },
  { id: 'INV-883', text: 'Vendor V-30 · PO-7003 · EUR 2150.00 · IBAN LT121000011101001000' }, // new bank account
  { id: 'INV-884', text: 'Vendor V-40 · PO-7004 · EUR 1250.00 · IBAN IT60X0542811101000000123456' }, // above the PO
];

const CONTROLLER = { kind: 'human', id: 'controller@company.example' };
const POLICY = { kind: 'policy', id: 'ap-policy-2026-03' };
const FOUR_EYES_EUR = 5000;
const CONTROLLER_DECISIONS = { 'INV-882': true };

// ---------- tools: each one leaves a receipt before it runs and one with its result ----------

function step(session, name, fn, options = {}) {
  return wrapTool(recorder, name, fn, { ...options, session, inputOf: () => options.input })();
}

const extract = (invoice) =>
  step(invoice.id, 'invoice-model.extract', async () => {
    const [, vendor, po, amount, iban] = invoice.text.match(/Vendor (\S+) · (\S+) · EUR ([\d.]+) · IBAN (\S+)/);
    return { vendor, po, amount: Number(amount), iban };
  }, { type: 'model_call', target: 'invoice-model', meta: { model: 'rule-based-demo' }, input: invoice.text });

const loadMasterData = (session, fields) =>
  step(session, 'erp.lookup', async () => ({ vendor: VENDORS[fields.vendor] ?? null, po: PURCHASE_ORDERS[fields.po] ?? null }), {
    target: 'erp',
    input: { vendor: fields.vendor, po: fields.po },
  });

const schedulePayment = (session, payment, approver) =>
  step(session, 'payments.schedule', async () => ({ payment: `pay_${session.slice(4)}`, executeOn: 'next SEPA run' }), {
    target: 'bank-sepa',
    approver,
    input: payment,
  });

const postJournal = (session, entry) =>
  step(session, 'erp.post_journal', async () => ({ journal: `J-${session.slice(4)}` }), { target: 'erp', input: entry });

const notify = (session, to, reason) =>
  step(session, 'tickets.create', async () => ({ ticket: `AP-${session.slice(4)}` }), { target: 'helpdesk', input: { to, reason } });

// ---------- the agent ----------

function check(fields, master) {
  if (!master.vendor) return 'unknown vendor';
  if (!master.po || master.po.vendor !== fields.vendor) return 'no matching purchase order';
  if (fields.iban !== master.vendor.iban) return 'bank account differs from vendor master data';
  if (Math.abs(fields.amount - master.po.amount) > 0.005) return `amount ${fields.amount} does not match the order (${master.po.amount})`;
  return null;
}

async function handleInvoice(invoice) {
  const session = invoice.id;
  const fields = await extract(invoice);
  const master = await loadMasterData(session, fields);
  const problem = check(fields, master);
  const needsController = !problem && fields.amount > FOUR_EYES_EUR;

  await recorder.record({
    type: 'decision',
    name: 'invoice.checks',
    approver: POLICY,
    session,
    status: problem ? 'denied' : 'ok',
    input: { fields, po: master.po },
    output: { problem, needsController },
  });
  say(`${invoice.id}  EUR ${fields.amount.toFixed(2)}  ${master.vendor?.name ?? fields.vendor}`);

  if (problem) {
    const to = problem.startsWith('bank account') ? 'vendor-management' : 'purchasing';
    await notify(session, to, problem);
    say(`         held: ${problem} (sent to ${to})`);
    return;
  }

  let approver = POLICY;
  if (needsController) {
    const yes = CONTROLLER_DECISIONS[invoice.id] === true;
    await recorder.record({
      type: 'approval',
      name: 'payment.approval',
      approver: CONTROLLER,
      session,
      status: yes ? 'ok' : 'denied',
      input: { invoice: invoice.id, amount: fields.amount, vendor: fields.vendor },
    });
    if (!yes) {
      say(`         declined by ${CONTROLLER.id}`);
      return;
    }
    approver = CONTROLLER;
    say(`         approved by ${CONTROLLER.id}`);
  }

  const payment = await schedulePayment(session, { iban: fields.iban, amount: fields.amount, currency: 'EUR', reference: invoice.id }, approver);
  await postJournal(session, { invoice: invoice.id, debit: 'expenses', credit: 'payables', amount: fields.amount });
  say(`         payment ${payment.payment} scheduled (${payment.executeOn})`);
}

for (const invoice of INBOX) await handleInvoice(invoice);
await finish();
