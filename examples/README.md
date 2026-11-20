# Examples

Two small agents that use `@stackborder/receipts` for every step. Both run offline with no API key
and give the same result every time, so you can read the receipts next to the code.

| Example | What the agent does | What the receipts show |
| --- | --- | --- |
| [`support-refund-agent.mjs`](support-refund-agent.mjs) | Answers support tickets and refunds orders | Policy decisions, a human approval above EUR 100, a refused refund with no payment, a failed payment that cannot be hidden |
| [`finance-invoice-agent.mjs`](finance-invoice-agent.mjs) | Checks invoices against purchase orders and schedules payments | Four-eyes approval above EUR 5,000, an invoice held because the bank account changed, one session per invoice |

## Run

From a clone of this repository (Node.js 20.10 or newer, no install needed):

```sh
node examples/support-refund-agent.mjs
node examples/finance-invoice-agent.mjs
```

Each run creates keys on first use and appends a new stream to
`demo-output/<example>/receipts.jsonl`. Then check the file:

```sh
node bin/stackborder-receipts.js verify demo-output/support-refund-agent/receipts.jsonl \
  --pubkey demo-output/support-refund-agent/keys/agent.pub
```

Change one character in the file and run it again: the command names the receipt that was changed
and exits with code 2.

## Send the receipts to Stackborder

1. Run an example once, so it creates `demo-output/<example>/keys/agent.pub`.
2. In Stackborder open a project, then **Agents**. Register an agent with the agent id the example
   uses (`support-agent` or `ap-agent`) and paste the contents of `agent.pub`. Copy the upload token.
3. Run the example again with the upload address and the token:

```sh
node examples/support-refund-agent.mjs \
  --upload https://stackborder.com/api/agents/ingest --token sba_...
```

The agent page then shows the activity, sessions per ticket or invoice and, from the next day, the
daily root. Use `--agent-id` if you registered the agent under a different id.

## Using this in your agent

The examples use a small helper, `step()`, that wraps one tool call with `wrapTool` and tags it
with a session. In your own code:

```js
import { createRecorder, fileSink, httpSink, wrapTool } from '@stackborder/receipts';

const recorder = createRecorder({
  agentId: 'support-agent',
  privateKey: process.env.STACKBORDER_AGENT_KEY,
  digestKey: process.env.STACKBORDER_DIGEST_KEY,
  sinks: [fileSink('./receipts.jsonl'), httpSink({ url, token: process.env.STACKBORDER_AGENT_TOKEN })],
});

const refund = wrapTool(recorder, 'payments.refund', refundOrder, { target: 'stripe' });
await recorder.record({ type: 'approval', name: 'refund.approval', approver: { kind: 'human', id: 'u_123' }, status: 'ok' });
```

Approver ids end up in the receipts as written. Use an internal user id instead of an email address
if you do not want personal data in them.
