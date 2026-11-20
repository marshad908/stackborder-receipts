// Shared setup for the examples: keys, sinks and a short summary at the end.
// In your own agent you need only the createRecorder(...) part.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createRecorder, fileSink, generateKeys, httpSink, keyFingerprint } from '@stackborder/receipts';

const HELP = `Options:
  --out <dir>        where receipts and keys are written (default: ./demo-output/<example>)
  --keys <dir>       folder with agent.key, digest.key, agent.pub (default: <out>/keys, created if missing)
  --agent-id <id>    agent id, must match the agent registered in Stackborder
  --upload <url>     also send the receipts, e.g. https://stackborder.com/api/agents/ingest
                     (or STACKBORDER_INGEST_URL)
  --token <token>    upload token of the agent (or STACKBORDER_AGENT_TOKEN)
  --quiet            print only the summary`;

function readKeys(dir) {
  const file = (name) => path.join(dir, name);
  if (!existsSync(file('agent.key'))) {
    const keys = generateKeys();
    mkdirSync(dir, { recursive: true });
    writeFileSync(file('agent.key'), `${keys.privateKey}\n`, { mode: 0o600 });
    writeFileSync(file('digest.key'), `${keys.digestKey}\n`, { mode: 0o600 });
    writeFileSync(file('agent.pub'), `${keys.publicKey}\n`);
  }
  return {
    privateKey: readFileSync(file('agent.key'), 'utf8').trim(),
    digestKey: readFileSync(file('digest.key'), 'utf8').trim(),
    publicKey: readFileSync(file('agent.pub'), 'utf8').trim(),
  };
}

/**
 * @param {{ example: string, agentId: string }} defaults
 */
export function setup({ example, agentId: defaultAgentId }) {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      keys: { type: 'string' },
      'agent-id': { type: 'string' },
      upload: { type: 'string' },
      token: { type: 'string' },
      quiet: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }

  const out = path.resolve(values.out ?? path.join('demo-output', example));
  const keyDir = path.resolve(values.keys ?? path.join(out, 'keys'));
  const agentId = values['agent-id'] ?? defaultAgentId;
  const upload = values.upload ?? process.env.STACKBORDER_INGEST_URL;
  const token = values.token ?? process.env.STACKBORDER_AGENT_TOKEN;
  if (upload && !token) throw new Error('--upload needs --token (or STACKBORDER_AGENT_TOKEN)');

  const keys = readKeys(keyDir);
  mkdirSync(out, { recursive: true });
  const receiptsFile = path.join(out, 'receipts.jsonl');

  const http = upload
    ? httpSink({ url: upload, token, onError: (err) => console.error(`upload: ${err.message}`) })
    : null;
  const recorder = createRecorder({
    agentId,
    privateKey: keys.privateKey,
    digestKey: keys.digestKey,
    sinks: [fileSink(receiptsFile), ...(http ? [http] : [])],
  });

  // Short paths inside the current folder, full paths elsewhere.
  const show = (p) => {
    const rel = path.relative(process.cwd(), p);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p;
  };
  const pub = path.join(keyDir, 'agent.pub');

  const say = values.quiet ? () => {} : (line) => console.log(line);

  async function finish() {
    const head = recorder.head();
    await recorder.close();
    const count = head ? head.seq + 1 : 0;
    console.log('');
    console.log(`${count} signed receipts in stream ${recorder.stream}`);
    console.log(`  file        ${show(receiptsFile)}`);
    console.log(`  public key  ${show(pub)} (fingerprint ${keyFingerprint(keys.publicKey)})`);
    if (http) {
      const s = http.stats;
      console.log(`  uploaded    ${s.accepted} accepted, ${s.duplicates} duplicates, ${s.rejected} refused, ${s.dropped} dropped`);
      if (s.rejected || s.dropped || http.pending) process.exitCode = 1;
    }
    console.log('');
    console.log('Check them yourself:');
    console.log(`  npx -p @stackborder/receipts stackborder-receipts verify "${show(receiptsFile)}" --pubkey "${show(pub)}"`);
  }

  return { recorder, say, finish, agentId, publicKey: keys.publicKey };
}
