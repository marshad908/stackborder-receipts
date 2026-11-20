# Changelog

## 0.1.0 (unreleased)

First version of receipt format v1.

- `createRecorder`, `wrapTool`: signed, hash-chained receipts; concurrent calls stay in order;
  fail-closed by default; digests instead of content by default, optional keyed digests and full capture with redaction.
- Sinks: `fileSink` (JSON Lines, crash-safe line handling), `httpSink` (batching, retries with backoff,
  pause on 401/403, bounded queue), `memorySink`, `readHead` to continue a stream after a restart.
- Verification: `verifyReceipt`, `verifyChain` (gaps, forks, duplicates, reordering, wrong agent, genesis),
  `parseJsonl`.
- Daily anchors: `merkleRoot`, `inclusionProof`, `verifyInclusion`, `anchorRoot` (RFC 6962 / RFC 9162).
- CLI `stackborder-receipts`: `keygen`, `verify`, `root`.
- `SPEC.md` and `test-vectors.json`.
