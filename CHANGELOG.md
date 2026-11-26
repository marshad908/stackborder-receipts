# Changelog

## 0.1.2

- `httpSink`: while an upload waits to retry, the process now stays alive. Before, Node could exit in the
  middle of `await recorder.close()` (exit code 13, "unsettled top-level await") and the queued receipts were
  never sent. The idle flush timer is still unref'd, so a quiet agent does not keep the process running.

## 0.1.1

- `httpSink`: batches are also limited by size (`maxBatchBytes`, default 900 000 bytes), so receipts
  with captured content stay under the server's 1 MB limit. If the server still answers 413, the batch is
  sent again in smaller parts instead of being dropped. A single receipt the server refuses is reported
  (`receipt_too_large`) and stays in any file sink.

## 0.1.0 (2026-11-20)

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
