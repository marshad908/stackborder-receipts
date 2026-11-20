import type { KeyObject } from 'node:crypto';

export declare const VERSION: string;
export declare const RECEIPT_VERSION: 1;
export declare const ZERO_HASH: string;

export type ActionType = 'model_call' | 'tool_call' | 'decision' | 'approval' | 'error' | 'note';
export type Phase = 'intent' | 'result' | 'event';
export type Status = 'ok' | 'error' | 'denied';
export type ApproverKind = 'human' | 'agent' | 'policy' | 'system';

export declare const ACTION_TYPES: readonly ActionType[];
export declare const PHASES: readonly Phase[];
export declare const STATUSES: readonly Status[];
export declare const APPROVER_KINDS: readonly ApproverKind[];
export declare const LIMITS: Readonly<{ receiptBytes: number; metaBytes: number; contentBytes: number; nameLength: number }>;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface Approver {
  kind: ApproverKind;
  id: string;
}

/** A receipt without hash and sig. */
export interface ReceiptBody {
  v: 1;
  agent_id: string;
  stream: string;
  seq: number;
  ts: string;
  prev_hash: string;
  action: { type: ActionType; name: string; phase: Phase; target?: string; ref?: number };
  status?: Status;
  input_digest?: string;
  output_digest?: string;
  approver?: Approver;
  session?: string;
  content?: { input?: JsonValue; output?: JsonValue };
  meta?: { [key: string]: JsonValue };
}

export interface Receipt extends ReceiptBody {
  hash: string;
  sig: string;
}

export type PrivateKeyInput = string | KeyObject;
export type PublicKeyInput = string | KeyObject;
export type DigestKeyInput = string | Buffer;

export declare class CanonicalizationError extends TypeError {}
export declare class KeyFormatError extends TypeError {}
export declare class ReceiptError extends Error {
  code: string;
  status?: number;
}

export declare function canonicalize(value: unknown): string;
export declare function toJsonSafe(value: unknown): JsonValue;

export declare function generateKeys(): { privateKey: string; publicKey: string; digestKey: string };
export declare function loadPrivateKey(input: PrivateKeyInput): KeyObject;
export declare function loadPublicKey(input: PublicKeyInput): KeyObject;
export declare function exportPrivateKey(key: PrivateKeyInput): string;
/** Accepts a public key, or a private key to derive the public key from. */
export declare function exportPublicKey(key: PublicKeyInput | PrivateKeyInput): string;
export declare function keyFingerprint(publicKey: PublicKeyInput): string;
export declare function loadDigestKey(input: DigestKeyInput): Buffer;
export declare function contentDigest(value: unknown, digestKey?: DigestKeyInput | null): string;
export declare function signDigest(privateKey: PrivateKeyInput, digestHex: string): string;
export declare function verifyDigest(publicKey: PublicKeyInput, digestHex: string, signature: string): boolean;
export declare function sha256Hex(data: string | Uint8Array): string;

export declare function validateReceipt(receipt: unknown, options?: { sealed?: boolean }): string[];
export declare function unsealedBody(receipt: Receipt | ReceiptBody): ReceiptBody;
export declare function receiptDigestHex(receipt: Receipt | ReceiptBody): string;
export declare function sealReceipt(body: ReceiptBody, privateKey: PrivateKeyInput): Receipt;
export declare function verifyReceipt(
  receipt: unknown,
  publicKey: PublicKeyInput,
): { ok: true } | { ok: false; code: 'invalid_shape' | 'hash_mismatch' | 'bad_signature'; message: string };

export type ChainErrorCode =
  | 'invalid_shape'
  | 'hash_mismatch'
  | 'bad_signature'
  | 'wrong_agent'
  | 'bad_genesis'
  | 'missing_genesis'
  | 'seq_gap'
  | 'prev_hash_mismatch'
  | 'duplicate'
  | 'fork'
  | 'out_of_order';

export declare const CHAIN_ERRORS: Readonly<Record<ChainErrorCode, string>>;

export interface StreamHead {
  stream: string;
  seq: number;
  hash: string;
}

export interface ChainResult {
  ok: boolean;
  agentId: string | null;
  total: number;
  valid: number;
  errorCount: number;
  errors: { index: number; stream: string | null; seq: number | null; code: ChainErrorCode; message: string }[];
  streams: { stream: string; first: number; last: number; head: string; count: number }[];
}

export declare function verifyChain(
  receipts: unknown[],
  publicKey: PublicKeyInput,
  options?: { agentId?: string; requireGenesis?: boolean; heads?: Record<string, { seq: number; hash: string }>; maxErrors?: number },
): ChainResult;

export declare function parseJsonl(text: string): { receipts: unknown[]; errors: { line: number; message: string }[] };

export declare function merkleRoot(hashes: string[]): string;
export declare function inclusionProof(hashes: string[], index: number): string[];
export declare function verifyInclusion(input: { hash: string; index: number; size: number; proof: string[]; root: string }): boolean;
export declare function anchorOrder<T extends Receipt>(receipts: T[], options?: { agentId?: string; day?: string }): T[];
export declare function anchorRoot(receipts: Receipt[], options?: { agentId?: string; day?: string }): string;

export interface Sink {
  kind?: string;
  /** When true (the default), a failed write makes record() fail in failMode 'closed'. */
  critical?: boolean;
  write(receipt: Receipt): void | Promise<void>;
  flush?(): void | Promise<void>;
  close?(): void | Promise<void>;
}

export interface RecordEvent {
  type: ActionType;
  name: string;
  phase?: Phase;
  target?: string;
  ref?: number;
  status?: Status;
  /** Digested (never sent) unless capture is 'full'. */
  input?: unknown;
  output?: unknown;
  /** A string is treated as a human approver id. */
  approver?: string | Approver;
  session?: string;
  meta?: { [key: string]: JsonValue };
}

export interface RecorderOptions {
  agentId: string;
  privateKey: PrivateKeyInput;
  digestKey?: DigestKeyInput | null;
  sinks?: Sink[];
  head?: StreamHead | null;
  /** Id for a new stream (default: random). Ignored when head is given. */
  stream?: string;
  failMode?: 'closed' | 'open';
  capture?: 'digest' | 'full';
  redact?: (value: unknown, field: 'input' | 'output') => unknown;
  onError?: (err: Error) => void;
  now?: () => Date;
}

export interface Recorder {
  readonly agentId: string;
  readonly stream: string;
  head(): StreamHead | null;
  record(event: RecordEvent): Promise<Receipt>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export declare function createRecorder(options: RecorderOptions): Recorder;
export declare function newStreamId(): string;

export declare function wrapTool<A extends unknown[], R>(
  recorder: Recorder,
  name: string,
  fn: (...args: A) => R | Promise<R>,
  options?: {
    target?: string;
    approver?: string | Approver;
    session?: string;
    type?: ActionType;
    inputOf?: (...args: A) => unknown;
    meta?: { [key: string]: JsonValue };
  },
): (...args: A) => Promise<Awaited<R>>;

export declare function memorySink(): Sink & { receipts: Receipt[] };
export declare function fileSink(path: string, options?: { fsync?: boolean }): Sink & { path: string };
export declare function readHead(path: string, options?: { agentId?: string }): Promise<StreamHead | null>;

export interface HttpSinkStats {
  sent: number;
  accepted: number;
  duplicates: number;
  rejected: number;
  dropped: number;
  failedAttempts: number;
}

export interface IngestResponse {
  ok?: boolean;
  accepted?: number;
  duplicates?: number;
  rejected?: { stream: string | null; seq: number | null; code: string; message?: string }[];
}

export declare function httpSink(options: {
  url: string;
  token: string;
  batchSize?: number;
  /** Upper bound for one request body in bytes (default 900000, below the 1 MB server limit). Lowered automatically on HTTP 413. */
  maxBatchBytes?: number;
  flushIntervalMs?: number;
  maxQueue?: number;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  fetch?: typeof fetch;
  onError?: (err: Error) => void;
  onResult?: (body: IngestResponse) => void;
  flushOnExit?: boolean;
}): Sink & {
  readonly stats: HttpSinkStats;
  readonly pending: number;
  readonly paused: boolean;
  flush(): Promise<void>;
  resume(): Promise<void>;
  close(): Promise<void>;
};
