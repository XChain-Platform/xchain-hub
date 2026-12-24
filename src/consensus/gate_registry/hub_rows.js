/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 *
 * Hub-only registry rows: the flag-day tables this hub alone judges.
 *
 * The shared_rows_N.js parts beside this one carry the SHARED block, the rows
 * every consumer of this platform judges, as byte twins of the indexer's.
 * This part carries the rows no other repo twins, in the same shape: one
 * `addGate(key, unit, table)` call per row at column zero, the literal carried
 * over from its module with the comment that explains it, so the table lives
 * in ONE place in this repo and the module keeps its predicate and reads the
 * row back through get(). A key is the module's path under src/ joined to
 * the export name, the spelling the indexer's own non-twin rows use, so a
 * moved module can still find its row by name. A row that mirrors an
 * indexer-only gate keeps the indexer's key instead, so set-activation-heights
 * arms both rows in one plan, and a test holds the two values equal.
 *
 * No SHARED-GATES markers on purpose: nothing here is twinned, so
 * reconcile-twins.sh never copies this file and the layout suite grades it
 * apart from the block parts. A hub-only gate that is also read through a
 * computed require stays a carrier under the frozen set; this part only
 * holds its value.
 *
 ********************************************************************/

'use strict';

const { addGate, UNARMED, UNPINNED } = require('./shared_rows.js');

// Restrict mainnet validator qualification to the launch signing keys from BTC genesis.
addGate('launch_validator_set.LAUNCH_VALIDATOR_SET_ACTIVATION', 'height', {
    mainnet: 980200,
    testnet: UNPINNED,
    regtest: UNPINNED,
});

// Lift the launch restriction at the height named by a future release.
addGate('launch_validator_set.LAUNCH_VALIDATOR_SET_LIFT_HEIGHT', 'height', {
    mainnet: UNARMED,
    testnet: 0,
    regtest: 0,
});

addGate('launch_validator_set.MAINNET_LAUNCH_VALIDATOR_PUBKEYS', 'constant', [
    '61bbd679551e9c61e5a60efb21cb4014b26d4d58f331687c1f436b1604278bb3',
    '561d8500315b6b6d08d43008bd53b63362f7bf8e29d8a84a7cca4d13df1cda82',
    '3e57aea273a4dd4b8a437b5adc063a30430c5690f43f549d38051e04f20e2a3c',
    '7c5bc075de5a401873efc349696d8d448e37430d3d4b0a0b5e0cee4a50d53005',
    '7c0ed53b32fde969a44e03e6538f95994de32c27ecdb69409a287e5e3026ca36',
]);

// Arms the config blob schema check from genesis on mainnet and regtest, and at height 166300 on testnet.
// The reader passes no coin, so it reads the bare testnet key.
addGate('hub/config_blob_schema.JSON_BLOB_SCHEMA_ACTIVATION', 'height', {
    mainnet: 0,
    'BTC:testnet': 166300,
    'LTC:testnet': 5162100,
    'DOGE:testnet': 68166900,
    testnet: 166300,
    regtest: 0,
});

// Mainnet arms at BTC 981500 for 1.0.2, in step with the indexer mirror's revive row.
addGate('db/bridge_transfers.BRIDGE_REVIVE_ADMISSION_ACTIVATION', 'height', {
    mainnet: 981500,
    'BTC:testnet': 166300,
    'LTC:testnet': 5162100,
    'DOGE:testnet': 68166900,
    testnet: UNARMED,
    regtest: 0,
});

// validators/governance/rules
// R2-M2: snapshot-lock the electorate onto each proposal. Below the activation
// height a hub still ATTACHES and PERSISTS a validator_snapshot (harmless,
// additive) but tallies by the legacy live-set rule and accepts snapshotless
// proposals; at/above it the snapshot is REQUIRED and is the tally denominator,
// so validator-set churn between propose() and tally can no longer move the
// quorum/approval goalposts. Same shape + BTC-anchored gating discipline as
// STAKE_WEIGHTED_QUORUM_ACTIVATION. mainnet ARMED 2026-07-16, with the rest of
// that flag-day set: BTC 963000, RE-PINNED 2026-08-12 off 969500
// onto the shared pre-freeze train boundary, the one height the rest of that
// BTC-height cohort now carries; deploy every hub before this era.
addGate('validators/governance/rules.GOV_SNAPSHOT_ACTIVATION', 'height', { mainnet: 963000, testnet: 0, regtest: 0 });

// Activates ranked tally failover from genesis on mainnet and regtest.
// Activates it at height 156230 on testnet.
addGate('validators/governance/rules.GOV_TALLY_FAILOVER_ACTIVATION', 'height', { mainnet: 0, testnet: 156230, regtest: 0 });

addGate('cross_chain/bridge/proof_ready_snapshot.BRIDGE_PROOF_READY_SNAPSHOT_ACTIVATION', 'height', { mainnet: 0, 'BTC:testnet': 156230, 'LTC:testnet': 4912984, 'DOGE:testnet': 67989993, testnet: UNARMED, regtest: 0 });

// Stamps DOGE and LTC locks from finalized origin checkpoints at or above each configured source height.
// Arms mainnet and regtest from genesis, uses per-chain testnet cuts, and leaves generic testnet unarmed.
addGate('cross_chain/bridge/proof_ready_snapshot.BRIDGE_ANCHOR_PROOF_READY_ACTIVATION', 'height', { mainnet: 0, 'BTC:testnet': 157235, 'LTC:testnet': 4930600, 'DOGE:testnet': 68012800, testnet: UNARMED, regtest: 0 });

// Publishes the indexer's clear frontier when it leads delivered pushes at or above the gate.
// Arms mainnet and regtest from genesis, uses per-chain testnet cuts, and leaves generic testnet unarmed.
addGate('peers/hub_db/landing_watermark.LANDING_CLEAR_FRONTIER_ACTIVATION', 'height', { mainnet: 0, 'BTC:testnet': 156230, 'LTC:testnet': 4912984, 'DOGE:testnet': 67989993, testnet: UNARMED, regtest: 0 });

// Stamps reorg rollback rounds with a BTC height and derives membership and quorum from its snapshot.
// Arms mainnet and regtest from genesis and testnet at height 156230.
addGate('anchor/reorg_handler/snapshot_lock.REORG_SNAPSHOT_ACTIVATION', 'height', { mainnet: 0, testnet: 156230, regtest: 0 });

// Binds each stamped reorg round to its replacement hash and BTC snapshot height, not its reporter orphan hash.
// Arms mainnet and regtest from genesis and testnet from the configured cut heights.
addGate('anchor/reorg_handler/snapshot_round.REORG_DIGEST_V2_ACTIVATION', 'height', { mainnet: 0, 'BTC:testnet': 157073, 'LTC:testnet': 4928460, 'DOGE:testnet': 68009330, testnet: 157073, regtest: 0 });

// Enforces effective offer allowlists and blocklists from genesis on mainnet and at testnet cut heights.
// Leaves registry regtest unarmed and applies its configured activation through the read-time overlay.
addGate('cross_chain/dex/offer_lists.CROSS_CHAIN_OFFER_LIST_ENFORCEMENT', 'height', {
    mainnet: 0,
    'BTC:testnet': 156230,
    'LTC:testnet': 4912984,
    'DOGE:testnet': 67989993,
    testnet: 156230,
    regtest: UNARMED,
});

addGate('cross_chain/dex/offer_lists.CROSS_CHAIN_LIST_SOURCE_ACTIVATION', 'time', {
    mainnet: 0,
    testnet: 1794873600,
    regtest: 0,
});

// Extends federation detection beyond live quorum at the anchor height.
// Arms mainnet and regtest from genesis and testnet from the configured cut heights.
addGate('consensus/federation.FEDERATED_HUB_ACTIVATION', 'height', { mainnet: 0, 'BTC:testnet': 156230, 'LTC:testnet': 4912984, 'DOGE:testnet': 67989993, testnet: 156230, regtest: 0 });

// A proposal opens a new PBFT height at view zero. Elect its leader at that
// reset view instead of inheriting a stale view from an earlier round.
addGate('consensus/pbft/propose.NEW_PROPOSAL_VIEW_RESET_ACTIVATION', 'height', {
    mainnet: 0,
    'BTC:testnet': 166300,
    'LTC:testnet': 5162100,
    'DOGE:testnet': 68166900,
    testnet: 166300,
    regtest: 0,
});

// Bind every authored gossip envelope to this deployment network. For one day
// after activation upgraded hubs accept both forms and alarm on the legacy one;
// the dual signature keeps older hubs receiving heartbeats throughout the window.
addGate('peers/gossip/network_binding.ENVELOPE_NETWORK_BINDING_ACTIVATION', 'time', {
    mainnet: UNARMED,
    testnet: UNARMED,
    regtest: 0,
});

// Retire proof-less config view changes and retry abandoned config rounds at later sequences.
addGate('consensus/pbft/abandon_retry.CONFIG_ROUND_ABANDON_RETRY_ACTIVATION', 'time', {
    mainnet: UNARMED,
    testnet: UNARMED,
    regtest: 0,
});

// Stamp each config key with its writing sequence and keep last_seq forward-only.
// Public networks remain on legacy last-writer-wins behavior until a coordinated activation.
addGate('consensus/pbft/votes.ORDERED_CONFIG_APPLY_ACTIVATION', 'height', {
    mainnet: UNARMED,
    testnet: UNARMED,
    regtest: 0,
});

// Suppress a second bundle spend while an authenticated first anchor is still shallow.
addGate('anchor/publisher/ladder/bundle_content_age.PROVISIONAL_BUNDLE_FLOOR_ACTIVATION', 'height', {
    mainnet: UNARMED,
    testnet: UNARMED,
    regtest: 0,
});

// Require live count quorums to overlap in at least one honest member.
addGate('lib/bft_quorum.BFT_SAFE_QUORUM_ACTIVATION', 'height', {
    mainnet: UNARMED,
    testnet: UNARMED,
    regtest: 0,
});

// oracle/consensus/commit
// Count-mode quorum uses the verified signer set at and above this BTC height.
addGate('oracle/consensus/commit.COUNT_QUORUM_SIGNED_ACTIVATION', 'height', { mainnet: 0, 'BTC:testnet': 157073, 'LTC:testnet': 4928460, 'DOGE:testnet': 68009330, testnet: UNARMED, regtest: 0 });

// Keep a submission whose claimed sender address a different signing key already holds in the round.
// Judged on the round's canonical start instant.
addGate('oracle/round/submission_slot.CONTESTED_SUBMISSION_SLOT_ACTIVATION', 'time', {
    mainnet: UNARMED,
    testnet: UNARMED,
    regtest: 0,
});

// Reject non-canonical oracle round timestamps from genesis on mainnet and at testnet release heights.
// Exercise the same strict PROPOSE bytes from genesis on regtest.
addGate('oracle/consensus/round_time_gate.STRICT_WIRE_ROUND_TIME_ACTIVATION', 'height', {
    mainnet: 0,
    'BTC:testnet': 165450,
    'LTC:testnet': 5155700,
    'DOGE:testnet': 68153400,
    testnet: 165450,
    regtest: 0,
});

// Require authenticated v1 archive content from genesis on mainnet and at testnet release heights.
// Exercise the same complete-head binding from genesis on regtest.
addGate('anchor/publisher/archive/content_binding/content_binding_gate.V1_ARCHIVE_CONTENT_BINDING_ACTIVATION', 'height', {
    mainnet: 0,
    'BTC:testnet': 165450,
    'LTC:testnet': 5155700,
    'DOGE:testnet': 68153400,
    testnet: 165450,
    regtest: 0,
});

// Refuse second PRICE batch payloads from genesis on mainnet and at testnet release heights.
// Persist each slashable XORACLEB slot from genesis on regtest.
addGate('oracle/batch_signer/slot_claim.BATCH_SLOT_CLAIM_ACTIVATION', 'height', {
    mainnet: 0,
    'BTC:testnet': 165450,
    'LTC:testnet': 5155700,
    'DOGE:testnet': 68153400,
    testnet: 165450,
    regtest: 0,
});

// Bind federated reward snapshots from genesis on mainnet and at testnet release heights.
// Resolve the block-pinned oracle_publish set under the same rule from genesis on regtest.
addGate('anchor/publisher/reward/row_binding_gate.REWARD_ROW_BINDING_ACTIVATION', 'height', {
    mainnet: 0,
    'BTC:testnet': 165450,
    'LTC:testnet': 5155700,
    'DOGE:testnet': 68153400,
    testnet: 165450,
    regtest: 0,
});

// Mainnet arms at BTC 981500 for 1.0.2, the boundary at which indexers admit
// BODY_SHA256; a digest published earlier would be refused by every indexer.
addGate('anchor/publisher/archive/content_binding/body_digest_gate.ARCHIVE_BODY_DIGEST_ACTIVATION', 'height', {
    mainnet: 981500,
    'BTC:testnet': 166300,
    'LTC:testnet': 5162100,
    'DOGE:testnet': 68166900,
    testnet: UNARMED,
    regtest: 0,
});

// Count every capability-height read named by an archive before verification begins.
// Public networks remain on the legacy count until a coordinated activation.
addGate('anchor/publisher/archive/archive_row_caps.ARCHIVE_CAPABILITY_HEIGHT_PARITY_ACTIVATION', 'height', {
    mainnet: UNARMED,
    testnet: UNARMED,
    regtest: 0,
});

// Read stale-replay anchor statuses under the indexer's existing reward-derive gate.
addGate('anchor_replay_status_node_class_activation.ANCHOR_REPLAY_STATUS_NODE_CLASS_ACTIVATION', 'height', {
    mainnet: 981500,
    'BTC:mainnet': 981500,
    'LTC:mainnet': 3235500,
    'DOGE:mainnet': 6512500,
    'BTC:testnet': 166300,
    'LTC:testnet': 5162100,
    'DOGE:testnet': 68166900,
    testnet: UNARMED,
    regtest: 0,
});

addGate('anchor/publisher/bundle_done.BUNDLE_DONE_PUBLISHER_BIND_ACTIVATION', 'height', { mainnet: 0, 'BTC:testnet': 157073, 'LTC:testnet': 4928460, 'DOGE:testnet': 68009330, testnet: 157073, regtest: 0 });

addGate('anchor/snapshot_checkpoint/engine.SNAPSHOT_CHECKPOINT_ACTIVATION', 'height', { mainnet: 0, 'BTC:testnet': 157073, 'LTC:testnet': 4928460, 'DOGE:testnet': 68009330, testnet: UNARMED, regtest: 0 });

// Read by anchor/publisher/reward_defer.js under the indexer's key.
// The indexer's archive fold-term gate, copied so the reward drain screens the same anchor_archive
// rows the indexer screens. It keeps the indexer's key so set-activation-heights arms both rows at once;
// reward_drain_archive_term.test.js holds the two values equal.
addGate('anchor_archive_fold_term_activation.ANCHOR_ARCHIVE_FOLD_TERM_ACTIVATION', 'height', { mainnet: 0, 'BTC:testnet': 156230, 'LTC:testnet': 4912984, 'DOGE:testnet': 67989993, testnet: UNARMED, regtest: 0 });

// anchor/publisher/legacy_reward_pin: the time columns of the indexer's LEGACY_ANCHOR_REWARD_PIN protocol change.
// It keeps the hub's own key, since the activation census refuses a hub time row under a change key and
// set-activation-heights arms only the indexer row; reward_drain_legacy_pin.test.js holds the two equal.
addGate('anchor/publisher/legacy_reward_pin.LEGACY_ANCHOR_REWARD_PIN', 'time', { mainnet: 0, testnet: 1792454400, regtest: UNARMED });

// Bind revived cross-chain rows from genesis on mainnet and at testnet release heights.
// Activate the independently verified reorg generation from genesis on regtest.
addGate('revive_discriminator_activation.REVIVE_DISCRIMINATOR_ACTIVATION', 'height', {
    mainnet: 0,
    'BTC:testnet': 165450,
    'LTC:testnet': 5155700,
    'DOGE:testnet': 68153400,
    testnet: 165450,
    regtest: 0,
});

// The view-change half turns on as soon as an armed build boots, not at the testnet height.
// Flip the whole testnet hub fleet in one window.
addGate('consensus/pbft/future_view_activation.PBFT_CERTIFIED_VIEW_ACTIVATION', 'height', {
    mainnet: 0,
    'BTC:testnet': 166300,
    'LTC:testnet': 5162100,
    'DOGE:testnet': 68166900,
    testnet: 166300,
    regtest: 0,
});

// PRICE batch stamp admission: from this height a verified PRICE batch stamps its block clock
// on its rounds only from a coin in the network's price_fee_batch_landed_activation set. Read at
// the batch's signed BTC anchor. The indexer's price_batch_admission_activation row is the
// push-side companion.
addGate('oracle/price_batch_stamp_admission.PRICE_BATCH_STAMP_ADMISSION_ACTIVATION', 'height', {
    mainnet: UNARMED,
    testnet: UNARMED,
    regtest: 0,
});
