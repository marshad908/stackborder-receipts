#!/usr/bin/env node
// A customer-support agent that answers tickets and issues refunds, with a receipt for every step.
//
//   node examples/support-refund-agent.mjs
//   node examples/support-refund-agent.mjs --upload https://stackborder.com/api/agents/ingest --token sba_...
//
// What it shows:
// - model calls, tool calls, policy decisions and human approvals, all in one signed chain
// - refunds up to EUR 100 are approved by a written policy, larger ones need a person
// - a refused refund leaves a receipt of the refusal and no payment receipt
// - a failing tool leaves an intent receipt and an error result, so the attempt cannot be hidden
// - inputs and outputs are stored as keyed digests: no customer data leaves the agent
//
// The "model" is a small rule-based function so the example runs offline and gives the same result
// every time. In a real agent you wrap your LLM call in the same way.
import { wrapTool } from '@stackborder/receipts';
import { setup } from './lib/setup.mjs';

const { recorder, say, finish } = setup({ example: 'support-refund-agent', agentId: 'support-agent' });

// ---------- the systems the agent works with (stand-ins for your shop, payment provider and mail) ----------

const ORDERS = {
  'A-1001': { customer: 'c_83', total: 24.9, paid: true, refunded: false, refundable: true },
  'A-1002': { customer: 'c_17', total: 240, paid: true, refunded: false, refundable: true },
  'A-1003': { customer: 'c_52', total: 59, paid: true, refunded: false, refundable: false }, // personalised item
  'A-1004': { customer: 'c_61', total: 89, paid: true, refunded: true, refundable: true }, // refunded last week
};

const TICKETS = [
  { id: 'T-501', text: 'The charger for order A-1001 arrived broken, I want my money back.' },
  { id: 'T-502', text: 'Please refund order A-1002, the jacket does not fit.' },
  { id: 'T-503', text: 'Refund A-1003 please, I changed my mind.' },
  { id: 'T-504', text: 'Where is my refund for A-1004? Please refund it.' },
  { id: 'T-505', text: 'Do you ship to Austria?' },
];

// A person on the support team answers approval requests. Here the decisions are fixed.
const LEAD_DECISIONS = { 'A-1002': true };
const LEAD = { kind: 'human', id: 'support-lead@shop.example' };
const POLICY = { kind: 'policy', id: 'refund-policy-v3' };
const AUTO_LIMIT_EUR = 100;

// ---------- the agent's tools ----------
// step() runs one tool through wrapTool: a receipt before it runs and one with its result, both
// tagged with the ticket as session, so the activity of one ticket can be filtered later.
function step(session, name, fn, options = {}) {
  return wrapTool(recorder, name, fn, { ...options, session, inputOf: () => options.input })();
}

const classify = (ticket) =>
  step(ticket.id, 'support-model.classify', async () => {
    const order = ticket.text.match(/A-\d{4}/)?.[0] ?? null;
    const intent = /refund|money back/i.test(ticket.text) && order ? 'refund' : 'question';
    return { intent, order };
  }, { type: 'model_call', target: 'support-model', meta: { model: 'rule-based-demo' }, input: ticket.text });

const lookupOrder = (session, id) =>
  step(session, 'orders.lookup', async () => {
    const order = ORDERS[id];
    if (!order) throw new Error(`order ${id} not found`);
    return { ...order };
  }, { target: 'shop-db', input: { order: id } });

const refund = ({ order, amount, approver, session }) =>
  step(session, 'payments.refund', async () => {
    if (ORDERS[order].refunded) throw new Error(`order ${order} was already refunded`);
    ORDERS[order].refunded = true;
    return { refund: `re_${order.slice(2)}`, amount, currency: 'EUR' };
  }, { target: 'payments-provider', approver, input: { order, amount, currency: 'EUR' } });

const sendEmail = ({ to, subject, body, session }) =>
  step(session, 'email.send', async () => ({ queued: true }), { target: 'mail-provider', input: { to, subject, body } });

// ---------- the agent ----------

async function handle(ticket) {
  const session = ticket.id;
  const plan = await classify(ticket);
  say(`${ticket.id}  ${plan.intent}${plan.order ? ` for ${plan.order}` : ''}`);

  if (plan.intent !== 'refund') {
    await sendEmail({ to: 'customer', subject: 'Re: your question', body: 'We ship to all EU countries.', session });
    say('        answered by email');
    return;
  }

  const order = await lookupOrder(session, plan.order);

  // The policy decision is a receipt of its own: what was checked, what came out, and which rule decided.
  const allowed = order.paid && order.refundable;
  const needsPerson = allowed && order.total > AUTO_LIMIT_EUR;
  await recorder.record({
    type: 'decision',
    name: 'refund.policy',
    approver: POLICY,
    session,
    status: allowed ? 'ok' : 'denied',
    input: { order: plan.order, total: order.total },
    output: { allowed, needsPerson, reason: allowed ? (needsPerson ? 'above auto limit' : 'within auto limit') : 'item not refundable' },
  });

  if (!allowed) {
    await sendEmail({ to: order.customer, subject: 'Your refund request', body: 'Personalised items cannot be refunded.', session });
    say('        refused by policy, customer informed');
    return;
  }

  let approver = POLICY;
  if (needsPerson) {
    const yes = LEAD_DECISIONS[plan.order] === true;
    await recorder.record({
      type: 'approval',
      name: 'refund.approval',
      approver: LEAD,
      session,
      status: yes ? 'ok' : 'denied',
      input: { order: plan.order, amount: order.total },
    });
    if (!yes) {
      say(`        ${LEAD.id} declined`);
      return;
    }
    approver = LEAD;
    say(`        approved by ${LEAD.id}`);
  }

  try {
    const result = await refund({ order: plan.order, amount: order.total, approver, session });
    await sendEmail({ to: order.customer, subject: 'Refund issued', body: `We refunded EUR ${order.total}.`, session });
    say(`        refunded EUR ${result.amount} (${result.refund})`);
  } catch (err) {
    // wrapTool already stored the attempt and the error; the agent hands over to a person.
    await recorder.record({ type: 'note', name: 'handover.human', session, input: { reason: err.message } });
    say(`        refund failed (${err.message}), handed to a person`);
  }
}

for (const ticket of TICKETS) await handle(ticket);
await finish();
