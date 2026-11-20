// Compiled (not run) by `npm run test:types`: proves the declarations work for a TypeScript user.
import {
  createRecorder,
  fileSink,
  generateKeys,
  httpSink,
  memorySink,
  readHead,
  verifyChain,
  wrapTool,
  type ChainResult,
  type Receipt,
  type Recorder,
} from '@stackborder/receipts';

async function main(): Promise<void> {
  const keys = generateKeys();
  const head = await readHead('receipts.jsonl', { agentId: 'agt_1' });
  const mem = memorySink();
  const recorder: Recorder = createRecorder({
    agentId: 'agt_1',
    privateKey: keys.privateKey,
    digestKey: keys.digestKey,
    sinks: [fileSink('receipts.jsonl'), httpSink({ url: 'https://example.com/api/agents/ingest', token: 't' }), mem],
    head,
    failMode: 'closed',
    capture: 'digest',
  });

  const receipt: Receipt = await recorder.record({ type: 'tool_call', name: 'x', phase: 'intent', input: { a: 1 }, approver: 'user_1' });
  const seq: number = receipt.seq;

  const refund = wrapTool(recorder, 'payments.refund', async (input: { order: number }) => ({ ok: true, order: input.order }), { target: 'stripe' });
  const out: { ok: boolean; order: number } = await refund({ order: seq });

  const result: ChainResult = verifyChain(mem.receipts, keys.publicKey, { requireGenesis: true });
  if (!result.ok) console.log(result.errors[0]?.code, out.ok);

  // @ts-expect-error: unknown action types are rejected at compile time
  await recorder.record({ type: 'hack', name: 'x' });

  await recorder.close();
}

void main;
