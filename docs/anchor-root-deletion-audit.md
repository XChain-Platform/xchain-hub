# Anchor root deletion audit

This audit compares tag `v1.0.10` with `b30da720`. It covers controls on the root-archive, `FINALIZED`, `BUNDLE_DONE`, sequence allocation, transport, and archive backfill paths. A line reference prefixed with `v1.0.10` names the tagged file. An unprefixed reference names `b30da720`.

## Verdict summary

| ID | Control changed from v1.0.10 | Verdict |
| --- | --- | --- |
| D1 | Root-form `FINALIZED` stopped carrying the row keys needed for durable `__partial__` sequence staging | **Restore** |
| D2 | The legacy `FINALIZED` signature canonical is bypassed for form 2 | **Keep removed** |
| D3 | Form-2 body transfer was removed from `XANCROOT_SIGN_REQ` | **Keep removed** |
| D4 | Root-sign sequence rejection moved ahead of the row-root activation gate and authenticated-round database work | **Keep removed** |
| D5 | Leader row collection and signer-set resolution were reordered | **Keep removed** |
| D6 | Root mirror emission no longer pre-reads and count-checks all committed leaves | **Restore** |
| D7 | `BUNDLE_DONE` moved ahead of folded-archive completion | **Keep removed** |
| D8 | Direct `FINALIZED` handling became a bounded, deduplicating serial queue | **Unclear** |
| D9 | The second, authenticated connection replay opportunity was suppressed | **Restore** |
| D10 | The WebSocket parser ceiling increased from the configured 1 MiB default to 8 MiB | **Unclear** |
| D11 | Relay authentication can bind a digest instead of an inline duplicate of `data` | **Keep removed** |
| D12 | Per-row keyed archive stamps were bypassed by nine bulk `JSON_TABLE` joins | **Restore** |

## Detailed findings

### D1. Root-form `FINALIZED` bypasses the load-bearing sequence staging

- **v1.0.10 control:** `src/anchor/publisher/archive/publish.js:323-340` sent every archived row key and status in `XANC_FINALIZED`. `src/anchor/publisher/archive/finalized.js:175-194,217-250` treated an absent, shallow, or unreachable head as normal and durably stamped the announced non-reward rows with the consumed `batch_seq` and `archived_status = '__partial__'`. The comment at `finalized.js:188-194` calls the staging load-bearing because `getNextBatchSeq` is derived from the maximum stamped sequence. The actual keyed stamping began at `finalized.js:241`.
- **b30da720 change:** `src/anchor/publisher/archive/publish.js:346-372` empties all row lists for form 2 and signs only the root commitment. `src/anchor/publisher/archive/finalized.js:70-97` requires the root to be buried before it records the leader or reaches `noteConsumedBatchSeq`, and `finalized.js:296-305` is then called with empty lists, so it has nothing durable to stage. A follower's signed `anchor_root_batches` row does not help `getNextBatchSeq`, whose table maximum remains the row-table query in `src/db/cross_chain.js:188`.
- **Protection lost:** a follower that co-signed a root at sequence N but sees it only in the mempool or at shallow depth can still calculate N as its next sequence and co-sign a different root at N. The rootreview4 driver reproduced exactly that state: one stored signed sequence-18 root and one signature for a different sequence-18 root.
- **Verdict: restore.** Preserve the compact root-only wire format, but restore a durable sequence fence as soon as an authenticated, locally admitted root round is known. It must have the old sentinel property: advance sequence allocation without suppressing the rows if the anchor never buries. Merely calling `noteConsumedBatchSeq` after burial is too late and is volatile.

### D2. Form 2 no longer uses the legacy `FINALIZED` signature canonical

- **v1.0.10 control:** `src/anchor/publisher/archive/finalized.js:48-49` required `XANCFIN|batch_seq|txid|match_count` for every announcement.
- **b30da720 replacement:** `src/anchor/publisher/archive/finalized.js:68-97` selects a distinct form-2 canonical that binds `row_root`, both counts, and the complete checkpoint identity. It then recovers the admitted root identity and requires exact on-chain root verification. The canonical is defined at `src/anchor/publisher/archive/finalized_apply.js:288-298`. Legacy announcements still take the old verification branch at `finalized.js:95-97`.
- **Protection changed:** the old signature check was a sender and count check, but it did not bind the root or checkpoint identity.
- **Verdict: keep removed.** The form-2 replacement is strictly more specific. D1 concerns when sequence state is staged, not this signature domain change.

### D3. The compressed root body was removed from the sign request

- **v1.0.10 control:** `src/anchor/publisher/archive/root/root_round.js:170-179` put `archive_b64` in the sign request. `src/anchor/publisher/archive/root/root_sign.js:58-74,129-137` bounded decompression, recomputed the root and counts, verified every archive row, claimed the wrapper slot, and stored the exact body before replying.
- **b30da720 replacement:** `src/anchor/publisher/archive/root/root_round.js:212-220` sends commitment metadata only. `src/anchor/publisher/archive/root/root_sign.js:141-181` fetches the body before claiming the slot or signing. `src/anchor/publisher/archive/root/root_store.js:274-289,314-320,389-418` pages one responder at a time, checks cursor continuity and aggregate byte caps, then passes the complete JSON through the same root, count, network, and row validation at `root_store.js:220-234`.
- **Protection changed:** validation moved from an inline frame to a bounded fetch, but it still precedes the signature.
- **Verdict: keep removed.** The replacement retains the validation order while avoiding an up-to-8-MiB gossip frame. The old inline compatibility branch remains at `root_sign.js:143-150` for a rolling upgrade.

### D4. Cheap sequence rejection moved before the root gate and round authentication work

- **v1.0.10 order:** `src/anchor/publisher/archive/root/root_sign.js:98-121` resolved `publisherRowRootGateReady`, matched the local wrapper, verified the leader signature and signer membership, and only then called `getNextBatchSeq`.
- **b30da720 order:** `src/anchor/publisher/archive/root/root_sign.js:106-133` validates the basic field shapes, rejects a stale sequence at lines 116-120, then resolves the gate, wrapper, signature, membership, and durable same-sequence reconciliation.
- **Protection changed:** the activation gate no longer shields the cheap sequence read. The P2P envelope has already passed transport signature verification before this handler is emitted, and no root-round state is recorded or signed before the original gate, wrapper, canonical signature, and membership checks at lines 120-140.
- **Verdict: keep removed.** The reordered read is side-effect free, the security checks remain ahead of state mutation, and `reconcileRootBatchSeq` adds a durable same-sequence fence at lines 132-133. D1 shows that the fence is incomplete for a shallow signed root, but restoring the expensive-first order would not repair that state.

### D5. Leader selection work was reordered around row collection

- **v1.0.10 order:** `src/anchor/publisher/archive/root/root_round.js:101-134` gathered rows first, chose the wrapper and sequence, built and self-verified the archive, resolved the signing set, then claimed the wrapper slot.
- **b30da720 order:** `src/anchor/publisher/archive/root/root_round.js:139-176` chooses the wrapper, resolves the signing set and rollout quorum, checks intent and sequence reconciliation, and only then gathers and verifies rows. It repeats the signer-set unresolved check with the real sequence at line 173 before claiming the wrapper slot.
- **Protection changed:** row selection no longer precedes the asynchronous signer and sequence checks. No database lock protected that earlier snapshot in v1.0.10. The candidate is still rebuilt and self-verified against the selected checkpoint at lines 154-167, and the exact signer-set check remains immediately before the slot claim.
- **Verdict: keep removed.** The new order avoids expensive row work when a round cannot proceed and retains the two safety validations that matter at mutation time.

### D6. Mirror emission lost its complete-leaf precheck

- **v1.0.10 control:** `src/anchor/publisher/archive/root/root_mirror.js:30-37` read the anchored batch and all leaves before emitting anything, required `rows.length === batch.row_count`, and forced subscriber resync on a short read.
- **b30da720 change:** `src/anchor/publisher/archive/root/root_mirror.js:29-59` may request a resync for a large batch, but for a small batch it emits the batch at lines 46-54 before reading leaves at lines 55-59 and never compares the leaf count with `row_count`.
- **Protection lost:** a short committed leaf read can produce a live stream containing a batch followed by an incomplete set of leaves without invoking the repair path. The database transaction and mirror snapshot can later repair it, but the live emission no longer proves completeness before advertising the batch.
- **Verdict: restore.** Retain the large-batch resync strategy, but pre-read and count-check any small batch that will be streamed live before sending its batch row.

### D7. `BUNDLE_DONE` now precedes folded-archive completion

- **v1.0.10 order:** `src/anchor/publisher/ladder/publish_bundle.js:102-108` stamped checkpoint sections, completed folded-archive storage, backfill, mirror, and `FINALIZED`, then called `recordPublishedBundle`, which emits `BUNDLE_DONE`.
- **b30da720 order:** `src/anchor/publisher/ladder/publish_bundle.js:102-111` records and announces the bundle before `completeFoldArchive`.
- **Protection changed:** peers can settle checkpoint sections before the publisher completes local archive bookkeeping. The two signals no longer have an archive-before-bundle ordering guarantee.
- **Verdict: keep removed.** `BUNDLE_DONE` is the checkpoint settlement signal. The production fault record shows that sending large archive traffic first disconnected every peer and lost the later small `BUNDLE_DONE`. The archive is independently content-addressed and repairable through signed-root reconciliation at `src/anchor/publisher/archive/root/root_observed.js:371-380,462-504`. D1 and D9 must still be restored because those repair paths presently have sequence and trigger gaps.

### D8. `FINALIZED` intake changed from direct handling to a lossy serial queue

- **v1.0.10 order:** `src/anchor/publisher/bundle_done.js:42` invoked `handleFinalized` for each received frame immediately.
- **b30da720 order:** `src/anchor/publisher/bundle_done.js:42` invokes `enqueueFinalized`. `src/anchor/publisher/archive/finalized.js:30-55` serializes database and indexer work, deduplicates a frame for a retry window, caps the queue, and drops the oldest queued frame when the cap is reached.
- **Protection changed:** v1.0.10 had no explicit queue eviction, so every admitted frame got a handler invocation, though many could run concurrently. The new queue prevents parallel indexer and 8-MiB body pressure, but a burst beyond the cap can discard an older settlement announcement.
- **Verdict: unclear.** Serialization and deduplication are necessary transport hardening. Safety depends on replay and follower reconciliation being complete, but D9 and the rootreview4 discovery case show they are not yet complete for every missing older root.

### D9. Reconnect replay fires before heartbeat state and lost the second opportunity

- **v1.0.10 order:** `src/peers/gossip/connections.js:88-96` emitted `peer:connect` on socket open. The first authenticated outbound-peer message emitted it again at `src/peers/gossip/inbound.js:208-216`. That second event followed peer identity assignment, but still preceded `emitInboundEvents` and therefore did not guarantee that heartbeat rules had been recorded.
- **b30da720 change:** `src/peers/gossip/connections.js:94-107` sets `_connectEmitted = true` before the open event. `src/peers/gossip/inbound.js:236-247` suppresses the authenticated second `peer:connect` and renames the feed-only event to `peer:feed`. `StateAnchorPublisher` listens only for `peer:connect` at `src/anchor/publisher.js:205-219`.
- **Protection lost:** v1.0.10 provided a second scheduling opportunity once the connection's sender identity was authenticated. The new replay at `src/anchor/publisher/publish_bundle.js:344-412` now runs only on socket open, before `notePeerRules` records `anchor_root_settled` at `src/peers/gossip/inbound.js:200-203`. It therefore sees a null peer floor and intentionally sends no root at lines 373-380. The old second event was not a sufficient heartbeat barrier, but suppressing it leaves no later publisher event at all.
- **Verdict: restore.** Restore the lost later opportunity as a stronger, explicit trigger after an authenticated heartbeat updates peer rules. The review-3 restart case and the review-4 driver both falsify reliance on the current periodic fallback: a hub with no root can discover sequence 18, while a hub that already has sequence 19 can miss sequence 18 indefinitely.

### D10. The socket parser limit widened from 1 MiB to 8 MiB

- **v1.0.10 control:** `src/peers/gossip/connections.js:33-36,261-267` passed the configured `P2P_MAX_PAYLOAD`, defaulting to 1 MiB, into both server and outbound WebSocket parsers. Oversized frames were rejected by `ws` before the application handler.
- **b30da720 change:** `src/peers/gossip/connections.js:34-44,274-283` fixes both parsers at `P2P_LEGACY_FINALIZED_MAX_BYTES`, 8 MiB. `src/peers/gossip/inbound.js:252-284` applies a 256-KiB pre-authentication policy and type-specific limits before JSON parsing, but only after `ws` has buffered and emitted the complete frame. At lines 307-320 it requires a verified federation member before a large frame can be acted on or authorize later large frames.
- **Protection weakened:** an unauthenticated socket can make `ws` buffer up to 8 MiB where v1.0.10 stopped at 1 MiB. The application avoids JSON parsing and cryptographic work for such a frame, rate-limits established large frames before JSON parsing, and permits more than 1 MiB only for legacy `FINALIZED` after authentication.
- **Verdict: unclear.** The wider parser cap is required to survive v1.0.10 full-list `FINALIZED` during the mixed window, but the old allocation ceiling is not replaced at the parser layer. This needs either a transport mechanism that can enforce the smaller pre-authentication cap before full buffering or an explicit acceptance of the bounded 8-MiB unauthenticated allocation during rollout.

### D11. Large relays bind a digest instead of duplicating `data`

- **v1.0.10 validation:** `src/peers/gossip/inbound.js:67-85,279-287` copied the full original `data` into the signed relay authenticator and required deep equality.
- **b30da720 replacement:** `src/peers/gossip/inbound.js:85-113,351-368` preserves that legacy form while it fits, then uses `SHA-256(JSON.stringify(data))` for a frame whose duplicated form would exceed 1 MiB. Receivers recompute and accept either the compact or legacy binding.
- **Protection changed:** deep equality over the duplicate is replaced by digest equality only for oversized relays. The digest is inside the relay envelope's signed `data`, and the original envelope signature is still verified separately.
- **Verdict: keep removed.** This preserves cryptographic binding without doubling a large payload and retains wire compatibility for ordinary frames.

### D12. Bulk backfill bypasses every per-row keyed update

`src/anchor/publisher/archive/rows.js:150-203` in v1.0.10 called one narrowly keyed update per announced row. At `b30da720`, `src/anchor/publisher/archive/rows.js:152-175` bypasses all of those methods for a SQL-backed database and sends the whole body to `src/db/anchor_root.js:108-184` as nine `JSON_TABLE` joins inside one transaction.

The logical pending predicates were mostly copied, and the new transaction correctly makes the nine table stamps atomic. The access-path protection was not preserved. The review4 MariaDB 10.11 probes show that a one-ID bulk update scans approximately 19,909 target rows and blocks an unrelated keyed row update for the two-second lock timeout, while the old per-row control uses the key and allows the unrelated update immediately. A larger bulk transaction also blocked an unrelated `state_checkpoints` insert. Restore the keyed access pattern inside the transaction rather than restoring v1.0.10's non-atomic sequence.

| Row family | v1.0.10 keyed path and protection | b30da720 bypass | Verdict |
| --- | --- | --- | --- |
| Cross-chain matches | `src/anchor/publisher/archive/rows.js:159-160`; exact `match_id` update and pending predicate at `src/db/cross_chain.js:216-220` | `src/db/anchor_root.js:111-116` joins JSON strings to the table | **Restore keyed update** |
| Cross-chain calls | `rows.js:178-180`; exact `(call_id, phase)` and pending predicate at `src/db/cross_chain.js:197-201` | `anchor_root.js:117-123` | **Restore keyed update** |
| Validator rewards | `rows.js:181-200`; exact reward identity, optional qualifier, and `batch_seq IS NULL` at `src/db/validators.js:291-302` | `anchor_root.js:124-132` | **Restore keyed update** |
| Bridge transfers | `src/anchor/publisher/archive/bridge_policy/bridge_policy_rows.js:80-85`; exact `transfer_id` and pending predicate at `src/db/bridge_transfers.js:199-207` | `anchor_root.js:133-138` | **Restore keyed update** |
| Policy snapshots | `bridge_policy_rows.js:80-85`; exact `snapshot_id` and `batch_seq IS NULL` at `src/db/snapshots/policy_snapshots.js:110-117` | `anchor_root.js:139-143` | **Restore keyed update** |
| State checkpoints | `src/anchor/publisher/archive/checkpoint_price/checkpoint_price_rows.js:115-125`; exact `(chain, network, checkpoint_seq)` and `batch_seq IS NULL` at `src/db/state_checkpoints.js:73-79` | `anchor_root.js:144-150` | **Restore keyed update** |
| Price snapshots | `checkpoint_price_rows.js:115-125`; exact `(round_number, coin_pair)` plus current status, proof, block-time, reference, source, and pending checks at `src/db/prices/archive_bookkeeping.js:95-108` | `anchor_root.js:151-167` | **Restore keyed update** |
| Price tombstones | `checkpoint_price_rows.js:123-125`; exact `(round_number, coin_pair)`, `batch_seq IS NULL`, and no-live-row check at `src/db/prices/archive_bookkeeping.js:144-150` | `anchor_root.js:168-173` | **Restore keyed update** |
| List snapshots | `src/anchor/publisher/archive/list/list_snapshot_rows.js:48-50`; exact `snapshot_id` and `batch_seq IS NULL` at `src/db/snapshots/list_snapshots.js:81-85` | `anchor_root.js:174-178` | **Restore keyed update** |

## Controls checked and retained

These are not deletion findings, but they are listed to make the negative audit explicit.

- The root body still has byte, shape, non-empty, canonical-leaf, root, total-count, match-count, and network validation. Compare `v1.0.10:src/anchor/publisher/archive/root/root_store.js:32-96` with `src/anchor/publisher/archive/root/root_store.js:156-234`.
- Root batch creation still takes `SELECT ... FOR UPDATE`, preserves terminal `anchored` state, and stores batch plus leaves in one transaction. Compare `v1.0.10:src/db/anchor_root.js:43-61,93-108` with `src/db/anchor_root.js:52-76,187-202`.
- The anchored transition still locks the batch, copies leaves before deleting the unanchored IDs, and recreates batch plus leaves atomically. Compare `v1.0.10:src/db/anchor_root.js:135-165` with `src/db/anchor_root.js:238-269`.
- Legacy `FINALIZED` retains membership, signature, observed-leader, local-content, stray-row, null-txid, and on-chain burial gates. The new root branch adds exact root and batch-sequence verification at `src/anchor/publisher/archive/root/root_observed.js:507-533`.
- Outbound backpressure remains a close at the configured buffered-byte ceiling, and `b30da720` adds an explicit per-type serialized-frame limit before send at `src/peers/gossip/messages.js:305-326`.

## Falsification evidence and open consequences

- The rootreview4 driver passed three probes that demonstrate two blockers rather than proving convergence: a follower with a shallow signed sequence-18 root co-signed a different sequence-18 root; a blank follower discovered sequence 18; a follower already holding sequence 19 did not request missing sequence 18 after six passes.
- The review4 MariaDB tests passed functional and rollback checks under both general and production unicode database collations. Those tests do not falsify the locking issue. The separate lock probes do: the bulk path blocked unrelated work while the v1.0.10 keyed control did not.
- Review 3's transport and restart findings remain relevant to D8 through D10. The current code fixes the earlier 256-KiB all-type cap, but the authenticated replay still lacks a post-heartbeat publisher trigger.
- No browser check applies to this source audit, and none was run in this lane.
