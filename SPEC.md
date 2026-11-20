# Stackborder Agent Receipts: format version 1

Status: stable for v1. Any change that alters the bytes being hashed or signed is a new version.
`test-vectors.json` contains exact expected values. Every implementation must reproduce them.

## 1. Goal

Give every action of an AI agent a receipt that:

1. **cannot be changed unnoticed** after it was written (hash + Ed25519 signature),
2. **cannot be removed, reordered or duplicated unnoticed** inside a stream (hash chain + sequence numbers),
3. **can be checked by anyone holding the public key**, offline, without trusting the party that stores it,
4. **does not need to contain personal data** (inputs and outputs are digested by default).

Daily Merkle roots (section 8) extend 2. to the end of a day: receipts removed from the tail of a
day after its root was published are detected too.

## 2. Building blocks (all existing standards)

| Purpose | Standard |
|---|---|
| Canonical JSON | RFC 8785 (JSON Canonicalization Scheme) |
| Hash | SHA-256 (FIPS 180-4) |
| Signature | Ed25519 (RFC 8032), pure mode, over the 32-byte SHA-256 digest |
| Keyed content digest | HMAC-SHA-256 (RFC 2104) |
| Merkle tree | RFC 6962 section 2.1; inclusion verification as RFC 9162 section 2.1.3.2 |
| Binary-to-text | base64url without padding (RFC 4648 section 5) |
| Time | RFC 3339 / ISO 8601, UTC, millisecond precision |

The field layout follows the intent of the IETF Internet-Draft *Agent Audit Trail*
(draft-sharif-agent-audit-trail): an action taxonomy, tamper-evident chaining and recording the
intent before the action runs.

## 3. Receipt

A receipt is a JSON object. Unknown fields are rejected.

| Field | Required | Type | Meaning |
|---|---|---|---|
| `v` | yes | `1` | format version |
| `agent_id` | yes | id | the agent |
| `stream` | yes | id | one sequential chain of this agent (e.g. one process or one conversation) |
| `seq` | yes | integer ≥ 0 | position in the stream, starting at 0, no gaps |
| `ts` | yes | string | creation time, `YYYY-MM-DDTHH:MM:SS.sssZ` |
| `prev_hash` | yes | hash | `hash` of the receipt with `seq - 1`; for `seq` 0 the zero hash `sha256:` + 64 × `0` |
| `action.type` | yes | enum | `model_call`, `tool_call`, `decision`, `approval`, `error`, `note` |
| `action.name` | yes | text | e.g. `payments.refund`, a model name |
| `action.phase` | yes | enum | `intent` (before it runs), `result` (after), `event` (single-step) |
| `action.target` | no | text | the system acted on, e.g. `stripe` |
| `action.ref` | no | integer | `seq` of the related earlier receipt (a result points to its intent) |
| `status` | no | enum | `ok`, `error`, `denied` |
| `input_digest` | no | digest | digest of the input (section 5) |
| `output_digest` | no | digest | digest of the output |
| `approver` | no | object | `{ "kind": "human" \| "agent" \| "policy" \| "system", "id": text }` |
| `session` | no | id | grouping, e.g. a ticket or conversation id |
| `content` | no | object | `{ "input"?, "output"? }` only when content capture is enabled (≤ 48 KiB) |
| `meta` | no | object | free-form JSON (≤ 8 KiB) |
| `hash` | yes | hash | section 4 |
| `sig` | yes | signature | section 4 |

- **id**: 1–128 characters matching `[A-Za-z0-9][A-Za-z0-9._:-]*`
- **text**: 1–200 characters, no control characters (U+0000–U+001F, U+007F)
- **hash**: `sha256:` + 64 lowercase hex characters
- **digest**: `sha256:` or `hmac-sha256:` + 64 lowercase hex characters
- **signature**: `ed25519:` + base64url of the 64-byte signature (86 characters)
- Canonical JSON of the whole receipt: at most 64 KiB.

## 4. Hash and signature

```
body      = the receipt without the fields "hash" and "sig"
digest    = SHA-256( UTF-8( JCS(body) ) )            -- 32 bytes
hash      = "sha256:" + lowercase-hex(digest)
sig       = "ed25519:" + base64url( Ed25519-Sign(private_key, digest) )
```

Verification recomputes `digest` from the received body, compares it with `hash`, then verifies
`sig` over `digest` with the agent's public key.

## 5. Content digests

- A JSON value is digested over `UTF-8(JCS(value))`. A string is therefore digested as a JSON
  string, including its quotes.
- Raw bytes are digested as they are.
- Without a digest key: `sha256:` + hex(SHA-256(bytes)).
- With a digest key (recommended): `hmac-sha256:` + hex(HMAC-SHA-256(key, bytes)). Short or
  guessable values (an amount, "yes") cannot be recovered from a keyed digest by trial. The holder
  of the digest key can later prove what the input was by revealing it together with the key.

When content capture is enabled, digests are always computed over the original value, before any
redaction, so the original can still be proven later.

## 6. Chain rules

Within one (`agent_id`, `stream`):

1. `seq` starts at 0 and increases by exactly 1.
2. `prev_hash` of `seq` n equals `hash` of `seq` n−1. For `seq` 0 it is the zero hash.
3. Two different receipts with the same `seq` are a **fork**: only the key holder can create one.

A verifier reports, per receipt: `invalid_shape`, `hash_mismatch`, `bad_signature`, `wrong_agent`,
`bad_genesis`, `missing_genesis` (only when a complete export is expected), `seq_gap`,
`prev_hash_mismatch`, `duplicate`, `fork`, `out_of_order`.

A recorder must assign `seq` and `prev_hash` strictly in order, even when actions run concurrently.
If storing a receipt fails, the sequence number is **not reused**: the gap stays visible.

## 7. Keys

- Private key: `sbk_ed25519_` + base64url(32-byte seed). PKCS#8 PEM is also accepted.
- Public key: `ed25519:` + base64url(32-byte public key). SPKI PEM is also accepted.
- Digest key: `sbd_` + base64url(≥ 16 random bytes; 32 recommended).
- Key fingerprint: first 16 hex characters of SHA-256 over the raw 32-byte public key.

The private key stays with the agent operator. The receipt store (for example Stackborder) only ever
holds the public key, so it can verify receipts but cannot create or alter them.

## 8. Daily anchors

For each agent and UTC day (the first 10 characters of `ts`):

```
receipts = all receipts of the agent with that day, sorted by stream (code-unit order), then seq
root     = MTH( [ hash bytes of each receipt ] )       -- RFC 6962, leaf = SHA-256(0x00 || 32 hash bytes)
```

The empty tree's root is SHA-256 of the empty string. A store publishes
`{ agent_id, day, from/to, count, root }` and must never change a published root. An auditor
recomputes the root from an export (`stackborder-receipts root`) and compares. Inclusion proofs
(RFC 6962 audit paths) show that a single receipt is part of a published day without revealing the
others.

## 9. Upload protocol

```
POST <ingest url>
Authorization: Bearer <agent token>
Content-Type: application/json

{ "receipts": [ <receipt>, ... ] }          -- at most 500 per request, body at most 1 MB
```

Response `200`:

```json
{ "ok": true, "accepted": 98, "duplicates": 1,
  "rejected": [ { "stream": "s_…", "seq": 17, "code": "bad_signature", "message": "…" } ] }
```

- Uploading the same receipt again is harmless: it is counted as a duplicate.
- `401`/`403`: wrong or revoked token; clients pause and keep the receipts.
- `413`: the body is too large; clients send the same receipts again in smaller batches.
- `408`, `429`, `5xx`: clients retry with exponential backoff (honouring `Retry-After`).
- Other `4xx`: the batch as a whole is malformed; clients drop it and report.

## 10. What receipts prove, and what they do not

Receipts prove that the holder of the agent's private key wrote exactly these records, in this
order, and that nothing inside a stream was changed, removed or reordered afterwards (and, after a
day is anchored, nothing at the end of that day either).

They do **not** prove:

- that **every** action was recorded. Completeness depends on instrumenting every tool; wrapping tools
  (intent before execution, fail-closed) makes skipping an action visible, but code that never calls
  the recorder leaves no trace;
- that `ts` is the true time. It is the agent's clock. The store's receive time and anchors bound it;
- anything after a **private key is compromised**. Rotate the key and revoke the old one; receipts
  anchored before the compromise remain trustworthy;
- the truth of what a model said. A receipt records *that* an output was produced, not that it was correct.

Receipts are technical evidence that supports record-keeping and audit requirements (for example
AIUC-1 E015 "log AI system activity", EU AI Act Article 12 and Article 26(6)). Using them does not by
itself make a system compliant.
