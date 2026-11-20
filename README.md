# @stackborder/receipts

Signed, tamper-evident receipts for every action your AI agent takes.

When a customer's security team asks *"what exactly did your agent do on March 3rd, and can you prove
nobody changed the log?"*, you hand them a file and a public key. They verify it themselves, offline.

- **Tamper-evident:** every receipt is hashed and signed (Ed25519). Change one byte and verification fails.
- **Complete inside a stream:** receipts are chained. Removing, reordering or duplicating one is detected.
- **Private by default:** inputs and outputs are stored as (keyed) digests, not as text.
- **Verifiable by anyone:** `npx -p @stackborder/receipts stackborder-receipts verify receipts.jsonl --pubkey agent.pub`. No account, no server.
- **Zero dependencies.** Only `node:crypto`. Node 20.10+.
- **Built on standards:** RFC 8785 canonical JSON, RFC 8032 Ed25519, RFC 6962 Merkle trees. See [SPEC.md](./SPEC.md).

## Install

```bash
npm install @stackborder/receipts
npx stackborder-receipts keygen        # writes agent.key, digest.key (secret) and agent.pub
```

## Record

```js
import { createRecorder, fileSink, wrapTool } from '@stackborder/receipts';

const recorder = createRecorder({
  agentId: 'support-agent',
  privateKey: process.env.STACKBORDER_AGENT_KEY,
  digestKey: process.env.STACKBORDER_DIGEST_KEY,
  sinks: [fileSink('./receipts/support-agent.jsonl')],
});

// Wrap a tool: an "intent" receipt is written before it runs, a "result" receipt after.
const refund = wrapTool(recorder, 'payments.refund', refundOrder, { target: 'stripe' });
await refund({ orderId: 1001, amount: 49.9 });

// Or record any event yourself.
await recorder.record({ type: 'approval', name: 'refund.approve', approver: 'user_42' });
await recorder.record({ type: 'model_call', name: 'gpt-4o', input: messages, output: reply });
```

### With the Vercel AI SDK

```js
import { tool } from 'ai';
import { z } from 'zod';

const refundTool = tool({
  description: 'Refund an order',
  inputSchema: z.object({ orderId: z.number(), amount: z.number() }),
  execute: wrapTool(recorder, 'payments.refund', async ({ orderId, amount }) => stripeRefund(orderId, amount), { target: 'stripe' }),
});
```

`wrapTool` works with any async function: MCP tool handlers, OpenAI function calls, LangChain tools.
Only the first argument is treated as the input (the rest is usually call context such as an abort signal).

### Send receipts to Stackborder

```js
import { httpSink } from '@stackborder/receipts';

const recorder = createRecorder({
  agentId: 'support-agent',
  privateKey: process.env.STACKBORDER_AGENT_KEY,
  sinks: [
    fileSink('./receipts/support-agent.jsonl'),                     // local copy
    httpSink({ url: 'https://stackborder.com/api/agents/ingest', token: process.env.STACKBORDER_AGENT_TOKEN }),
  ],
});
```

Uploads are batched, retried with backoff and never block the agent. On a bad token they pause
without losing receipts. **Serverless:** `await recorder.flush()` before your function returns.
**Long-running:** `await recorder.close()` on shutdown.

Two complete agents that run offline, a support/refund agent and an accounts-payable agent, are in
[`examples/`](examples/) (in the repository, not in the npm package).

## Verify

Anyone can run this, without installing anything first (an auditor only needs Node.js):

```bash
npx -p @stackborder/receipts stackborder-receipts verify receipts/support-agent.jsonl --pubkey agent.pub
# ✓ receipts/support-agent.jsonl
#   agent        support-agent
#   receipts     1240 read, 1240 valid
#   Every receipt is signed by this key and the chain is complete.
```

Exit code `0` = valid, `2` = a problem was found (with the exact seq and reason), `1` = usage error.
`--json` gives machine-readable output.

```bash
npx stackborder-receipts root receipts/support-agent.jsonl   # daily Merkle roots, to compare with published anchors
```

In code: `verifyChain(receipts, publicKey)`, `verifyReceipt`, `merkleRoot`, `inclusionProof`, `verifyInclusion`.

## Choices you make

| Option | Default | Notes |
|---|---|---|
| `failMode` | `'closed'` | If a critical sink (file, memory) cannot store the intent, the wrapped tool does **not** run. `'open'` reports and continues. A result that cannot be stored never turns a successful call into an error. |
| `capture` | `'digest'` | `'full'` also stores inputs and outputs (after your `redact` function). Think about personal data first. |
| `digestKey` | none | Recommended: makes digests keyed (HMAC), so short values cannot be guessed back. |
| `stream` / `head` | random | A restarted process starts a new stream, or continues the old one with `head: await readHead(file)`. |

## What it proves, and what it does not

Receipts prove that the holder of the agent's key wrote exactly these records, in this order, and that
nothing was changed, removed or reordered afterwards. They do not prove that every action was recorded
(only instrumented code leaves receipts), that the agent's clock was right, or that a model's answer was
correct. See [SPEC.md section 10](./SPEC.md#10-what-receipts-prove-and-what-they-do-not).

Receipts help produce evidence for record-keeping requirements such as **AIUC-1 E015** (log AI system
activity), **EU AI Act Art. 12 and 26(6)** and **ISO/IEC 42001** audits. They do not make a system
compliant on their own.

## License

MIT
