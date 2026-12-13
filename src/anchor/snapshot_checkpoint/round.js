'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const ValidatorIdentity = require('../../validators/identity.js');
const {
    snapshotCheckpointBlock,
    snapshotCheckpointCanonical,
    snapshotCheckpointQuorum,
    snapshotCheckpointRoundId,
} = require('../../consensus/snapshot_checkpoint/canonical.js');
const { getLogger } = require('../../observability');
const { XSNP_SIGN_REQ, XSNP_SIGN, XSNP_FINALIZED } = require('./constants.js');
const { answerSnapshotSignRequest } = require('./cosigner.js');
const { buildSnapshotCosignView } = require('./cosign_view.js');
const { COSIGN_REFUSAL, snapshotCosignRefusal } = require('./cosign_policy.js');
const { acceptSnapshotFinalized } = require('./finalized_message.js');
const { ROUND_STATE, createSnapshotRound } = require('./round_state.js');
const snapshotStats = require('./stats.js');

const logger = getLogger();
// Sign requests this hub declines before reading its BTC view.
const COSIGN_HOLD = Object.freeze({
    CHECKPOINT_DISABLED: 'checkpoint_disabled',
    NOT_MEMBER: 'not_member',
});

const SNAPSHOT_MESSAGE_TYPES = new Set([XSNP_SIGN_REQ, XSNP_SIGN, XSNP_FINALIZED]);

function initialize(engine) {
    engine.snapshotRounds = new Map();
    engine.snapshotMessageHandler = null;
    // CHECKPOINT_ENABLED=false holds writes: peers' checkpoints are stored, none led or signed.
    engine.checkpointsHeld = Boolean(engine.source && engine.source.enabled === false);
}

// The listener the engine subscribes to its peer manager, or null when it already has one
// or there is no peer manager. Intake hooked onto the state checkpoint engine's handler
// would start only with that engine, which CHECKPOINT_ENABLED=false never starts, and a
// hub holding writes must still store the checkpoints its peers finalize.
function start(engine) {
    const peerManager = engine.peerManager;
    if (engine.snapshotMessageHandler || !peerManager ||
        typeof peerManager.on !== 'function') return null;
    engine.snapshotMessageHandler = envelope => {
        if (!envelope || !SNAPSHOT_MESSAGE_TYPES.has(envelope.type)) return;
        handleMessage(engine, envelope).catch(error => logger.error(
            'SnapshotCheckpointEngine: peer message error: ' +
            String(error && error.message || error)));
    };
    return engine.snapshotMessageHandler;
}

function stop(engine) {
    const peerManager = engine.peerManager;
    if (engine.snapshotMessageHandler && peerManager &&
        typeof peerManager.removeListener === 'function')
        peerManager.removeListener('message', engine.snapshotMessageHandler);
    engine.snapshotMessageHandler = null;
    for (const pending of engine.snapshotRounds.values()) clearTimeout(pending.timer);
    engine.snapshotRounds.clear();
}

async function handleMessage(engine, envelope) {
    if (!envelope || !envelope.data) return;
    if (envelope.type === XSNP_SIGN_REQ)
        await handleSignRequest(engine, envelope.data, envelope.sender);
    else if (envelope.type === XSNP_SIGN)
        await handleSignature(engine, envelope.data);
    else if (envelope.type === XSNP_FINALIZED)
        await persistFinalized(engine, envelope.data);
}

async function lead(engine, cp, validators, snapshotBlock, signature) {
    if (engine.checkpointsHeld ||
        !engine.peerManager || typeof engine.peerManager.broadcast !== 'function') return;
    const id = snapshotCheckpointRoundId(cp);
    if (engine.snapshotRounds.has(id)) return;

    signature = signature || {
        pubkey: engine.identity.getPubkeyHex().toLowerCase(),
        sig: engine.identity.sign(snapshotCheckpointCanonical(cp)),
    };
    const request = {
        snapshot_block: snapshotBlock,
        cp: {
            chain: cp.chain,
            network: cp.network,
            block_index: cp.block_index,
            block_hash: cp.block_hash,
            state_root: cp.state_root,
            state_root_version: cp.state_root_version,
        },
        pubkey: signature.pubkey,
        sig: signature.sig,
    };
    const round = createSnapshotRound({
        snapshotBlock,
        cp,
        trustSet: validators,
        verify: ValidatorIdentity.verify,
        network: engine.network,
        expectedBlock: snapshotCheckpointBlock(snapshotBlock, engine.network),
        startedAt: Date.now(),
        timeoutMs: engine.roundTimeoutMs,
    });
    round.add({
        snapshot_block: snapshotBlock,
        block_index: cp.block_index,
        pubkey: request.pubkey,
        sig: request.sig,
    });
    const pending = {
        id, cp, snapshotBlock, validators, round,
        checking: false, finishing: false, timer: null,
    };
    engine.snapshotRounds.set(id, pending);
    pending.timer = setTimeout(() => {
        if (engine.snapshotRounds.get(id) !== pending) return;
        // A quorum-met round still open here never finalized, so it is logged too.
        const reason = pending.round.status().quorumMet ? 'quorum_met_unfinalized' : 'below_quorum';
        logRoundTerminal(engine, pending, ROUND_STATE.EXPIRED, reason);
        closeRound(engine, pending);
    }, engine.roundTimeoutMs);
    if (pending.timer.unref) pending.timer.unref();

    engine.peerManager.broadcast(XSNP_SIGN_REQ, request);
    await advanceLeader(engine, pending);
}

async function handleSignRequest(engine, request, sender) {
    if (!request || !Number.isSafeInteger(request.snapshot_block) ||
        request.snapshot_block < 0 || !request.cp) {
        engine.noteSkip('sign_request_malformed', { sender });
        return;
    }
    const myPubkey = String(engine.identity && engine.identity.getPubkeyHex()).toLowerCase();
    if (request.pubkey === myPubkey) return;
    // A write hold answers nothing and signs nothing, not even into the local record.
    if (engine.checkpointsHeld) {
        snapshotStats.recordSkip(engine, 'sign_request_' + COSIGN_HOLD.CHECKPOINT_DISABLED);
        return;
    }

    const validators = await engine.resolveValidators(request.snapshot_block);
    // Only a member of the set resolved at this snapshot co-signs it; checked before the
    // BTC view is read, so a hub outside the set spends no indexer call on the request.
    if (!validators.some(validator => validator.pubkey === myPubkey)) {
        engine.noteSkip('sign_request_' + COSIGN_HOLD.NOT_MEMBER, {
            snapshotBlock: request.snapshot_block,
            blockIndex: request.cp.block_index,
            sender,
        });
        return;
    }
    const expectedBlock = snapshotCheckpointBlock(request.snapshot_block, engine.network);
    let view = await cosignView(engine, request, expectedBlock);
    if (view && view.stored && request.cp &&
        !samePayload(view.stored, request.cp) &&
        Number.isSafeInteger(request.cp.block_index) && request.cp.block_index >= 0) {
        await engine.reconcileCheckpointHeight(request.cp.block_index);
        view = await cosignView(engine, request, expectedBlock);
    }
    const result = answerSnapshotSignRequest(request, {
        identity: engine.identity,
        validators,
        verify: ValidatorIdentity.verify,
        record: engine.signedRecord,
        view,
    });
    if (!result.reply) {
        engine.noteSkip('sign_request_' + result.refusal, {
            snapshotBlock: request.snapshot_block,
            blockIndex: request.cp.block_index,
            sender,
        });
    } else if (engine.peerManager) {
        engine.peerManager.broadcast(XSNP_SIGN, result.reply);
    }
}

async function handleSignature(engine, reply) {
    if (!reply) return;
    const pending = [...engine.snapshotRounds.values()].find(candidate =>
        candidate.snapshotBlock === reply.snapshot_block &&
        candidate.cp.block_index === reply.block_index);
    if (!pending || pending.finishing) return;
    if (pending.round.add(reply) !== null) return;
    await advanceLeader(engine, pending);
}

async function advanceLeader(engine, pending) {
    if (pending.checking || pending.finishing ||
        engine.snapshotRounds.get(pending.id) !== pending) return;
    pending.checking = true;
    try {
        const stored = await engine.db.getSnapshotCheckpoint(
            pending.cp.chain, pending.cp.network, pending.cp.block_index);
        const decision = pending.round.decide({
            gateActive: engine.gateActive(pending.snapshotBlock),
            stored,
            nowMs: Date.now(),
        });
        if (decision.state === ROUND_STATE.PENDING) return;
        if (decision.state !== ROUND_STATE.FINALIZE) {
            logRoundTerminal(engine, pending, decision.state, decision.reason);
            closeRound(engine, pending);
            return;
        }

        const signed = Object.assign({}, pending.cp, {
            validator_signatures: decision.msg.signatures,
        });
        if (!snapshotCheckpointQuorum(signed, pending.validators, ValidatorIdentity.verify)) {
            logRoundTerminal(engine, pending, ROUND_STATE.ABORT, 'quorum_recheck_failed');
            closeRound(engine, pending);
            return;
        }
        pending.finishing = true;
        if (await persistFinalized(engine, decision.msg))
            engine.peerManager.broadcast(XSNP_FINALIZED, decision.msg);
        closeRound(engine, pending);
    } finally {
        pending.checking = false;
        if (pending.finishing) closeRound(engine, pending);
    }
}

// This hub's own BTC view of the checkpoint a peer message names.
function cosignView(engine, message, expectedBlock) {
    return buildSnapshotCosignView(message, {
        stateCheckpoints: engine.source,
        db: engine.db,
        network: engine.network,
        confirmations: engine.confirmations,
        gateActive: engine.gateActive(message.snapshot_block),
        expectedBlock,
    });
}

function logRoundTerminal(engine, pending, state, reason) {
    if (pending.terminalLogged) return;
    pending.terminalLogged = true;
    snapshotStats.recordRoundTerminal(engine, state, reason);
    const tally = pending.round.status();
    const stake = tally.stakeTally === null || tally.totalStake === null
        ? 'unavailable'
        : tally.stakeTally + '/' + tally.totalStake;
    const action = state === ROUND_STATE.EXPIRED ? 'expired' : 'aborted';
    logger.warn('SnapshotCheckpointEngine: round ' + pending.id + ' ' + action +
        ' at snapshot block ' + pending.snapshotBlock + ' (checkpoint block ' +
        pending.cp.block_index + '); signers collected ' + tally.signerCount + '/' +
        tally.validatorCount + '; stake tallied ' + stake +
        ' (quorum needs more than two-thirds); reason ' + reason);
}

function closeRound(engine, pending) {
    clearTimeout(pending.timer);
    if (engine.snapshotRounds.get(pending.id) === pending)
        engine.snapshotRounds.delete(pending.id);
}

async function persistFinalized(engine, message) {
    return (await persistFinalizedVerdict(engine, message)).stored;
}

// Why a finalize message was or was not stored. The peer catch-up reads the refusal: a
// shallow BTC view, or a local indexer read that failed, is retried rather than blamed
// on the peer that served the message.
async function persistFinalizedVerdict(engine, message) {
    if (!message || !Number.isSafeInteger(message.snapshot_block) ||
        message.snapshot_block < 0 || !message.cp) return refused('malformed');
    const expectedBlock = snapshotCheckpointBlock(message.snapshot_block, engine.network);
    const validators = await engine.resolveValidators(message.snapshot_block);
    let view = await cosignView(engine, message, expectedBlock);
    if (view && view.stored && message.cp &&
        !samePayload(view.stored, message.cp) &&
        Number.isSafeInteger(message.cp.block_index) && message.cp.block_index >= 0) {
        await engine.reconcileCheckpointHeight(message.cp.block_index);
        view = await cosignView(engine, message, expectedBlock);
    }
    const signed = engine.signedRecord.held(engine.network, message.cp.block_index);
    const refusal = snapshotCosignRefusal(message, Object.assign({}, view, { signed }));
    if (refusal !== null) {
        return refused(refusal, !view ||
            (refusal === COSIGN_REFUSAL.LOCAL_MISMATCH && view.local === null));
    }

    const accepted = acceptSnapshotFinalized(message, {
        network: engine.network,
        gateActive: view && view.gateActive,
        expectedBlock,
        trustSet: validators,
        verify: ValidatorIdentity.verify,
        stored: view && view.stored,
    });
    if (!accepted.row) return refused(accepted.refusal);
    if (engine.signedRecord.claim(message.cp) !== true) return refused('conflicting_claim');
    const inserted = await engine.db.insertSnapshotCheckpoint(accepted.row);
    if (inserted) return { stored: true, refusal: null, localUnavailable: false };
    const stored = await engine.db.getSnapshotCheckpoint(
        message.cp.chain, message.cp.network, message.cp.block_index);
    return samePayload(stored, message.cp)
        ? { stored: true, refusal: null, localUnavailable: false }
        : refused('conflicting_payload');
}

// localUnavailable: this hub could not read its own BTC view, so the refusal says
// nothing about the message.
function refused(refusal, localUnavailable = false) {
    return { stored: false, refusal, localUnavailable };
}

function samePayload(stored, cp) {
    try {
        return snapshotCheckpointCanonical(stored) === snapshotCheckpointCanonical(cp);
    } catch (_) {
        return false;
    }
}

module.exports = {
    COSIGN_HOLD,
    handleMessage, initialize, lead, persistFinalized, persistFinalizedVerdict, start, stop,
};
