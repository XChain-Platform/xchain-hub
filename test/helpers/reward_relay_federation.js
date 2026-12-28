'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.
//
// One receiving hub, an honest member and several hostile members of the same
// oracle_publish set, over a database that outlives a restart of the hub. Every
// relay goes through handleRewardAttestation with real signatures. A test can hold or
// fail the journal's statements through store.beforeRead, beforeWrite and beforeDelete.

const crypto = require('crypto');
const StateAnchorPublisher = require('../../src/anchor/publisher');
const ValidatorIdentity    = require('../../src/validators/identity');
const { DB_METHODS }       = require('./mockHub.js');
const { CP_ROW }           = require('./anchor_mesh.js');

const JOURNAL_PREFIX = 'xancreward_pending:';
const GENUINE_TXID = 'ab'.repeat(32);
const SNAPSHOT = CP_ROW.snapshot_block;

const newIdentity  = () => new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex);
const keyOf        = identity => identity.getPubkeyHex().toLowerCase();
const inventedTxid = n => (n + 1).toString(16).padStart(64, '0');
const queued       = pub => [...pub._deferredRewardAttest.values()];
const queuedTxids  = pub => queued(pub).map(e => e.txid);

function makeDb(store) {
    return { ...DB_METHODS,
        async doQuery(sql, params) {
            if (sql.startsWith('INSERT INTO consensus_state')) {
                if (store.beforeWrite) await store.beforeWrite();
                store.state.set(params[0], params[1]);
            }
            else if (sql.startsWith('INSERT IGNORE INTO consensus_state')) {
                if (!store.state.has(params[0])) store.state.set(params[0], params[1]);
            }
            else if (sql.startsWith('DELETE FROM consensus_state')) {
                if (store.beforeDelete) await store.beforeDelete();
                store.state.delete(params[0]);
            }
            else if (sql.startsWith('SELECT key_name, value FROM consensus_state WHERE key_name LIKE')) {
                if (store.beforeRead) await store.beforeRead();
                return [...store.state].filter(([k]) => k.startsWith(JOURNAL_PREFIX)).map(([k, v]) => ({ key_name: k, value: v }));
            }
            else if (sql.startsWith('SELECT * FROM state_checkpoints'))
                return [Object.assign({}, CP_ROW, { chain: params[0], anchor_txid: GENUINE_TXID })];
            else if (sql.startsWith('SELECT MAX(snapshot_block)')) return [{ last_block: SNAPSHOT }];
            else if (sql.startsWith('INSERT IGNORE INTO anchor_reward_attestations')) store.inserts.push(params);
            else if (sql.startsWith('SELECT')) return [];
            return { affectedRows: 1 };
        }
    };
}

// Start the receiving hub over `fed`'s keys and database: called again, it is a restart.
function startHub(fed) {
    const pub = new StateAnchorPublisher({ db: makeDb(fed.store), getIdentity: () => null });
    pub.identity          = fed.self;
    pub.peerManager       = { broadcast: (type, data) => fed.sent.push({ type, data }), on: () => {} };
    pub.indexers.DOGE     = { url: 'http://doge.indexer.invalid', key: '' };
    pub.dogeConfirmations = 60;
    pub.network           = CP_ROW.network;
    pub.announceQueueMax  = fed.queueMax;
    pub.resolveCapabilitySet = async () => fed.members.map(id => ({ pubkey: keyOf(id), source: keyOf(id), amount: '1' }));
    fed.pub = pub;
    return pub;
}

function makeFederation({ attackers = 1, queueMax = 5 } = {}) {
    const fed = { store: { state: new Map(), inserts: [] }, sent: [], quorums: new Map(), queueMax,
        self: newIdentity(), honest: newIdentity(), attackers: Array.from({ length: attackers }, newIdentity) };
    fed.members = [fed.self, fed.honest, ...fed.attackers];
    startHub(fed);
    return fed;
}

async function restart(fed) {
    await Promise.all(fed.pub.rewardJournalWrites().values());
    startHub(fed);
    await fed.pub.restoreDeferredRewardAttest();
}

// The quorum over one reward, signed once: replaying it is what an attacker does.
function quorumFor(fed, d) {
    const canonical = fed.pub.archiveAttestationCanonical(
        { network: d.network, snapshot_block: d.snapshot_block }, d.round_reference, d.publisher);
    if (!fed.quorums.has(canonical))
        fed.quorums.set(canonical, fed.members.map(id => ({ pubkey: keyOf(id), sig: id.sign(canonical) })));
    return fed.quorums.get(canonical);
}

// `sender` relays an archive reward: the honest member's batch 42 unless `over` says otherwise.
function relay(fed, sender, txid, over) {
    const d = Object.assign({
        chain: CP_ROW.chain, network: CP_ROW.network, reward_type: 'anchor_archive', round_reference: 42,
        snapshot_block: SNAPSHOT, publisher: keyOf(fed.honest), doge_anchor_txid: txid, anchor_version: 1,
        block_index: CP_ROW.block_index, checkpoint_seq: CP_ROW.checkpoint_seq
    }, over || {});
    d.attest_sigs = quorumFor(fed, d);
    d.sig_pubkey  = keyOf(sender);
    d.sig         = sender.sign(fed.pub.rewardFederationCanonical(d));
    return fed.pub.handleRewardAttestation({ data: d });
}

// Every attacker in turn relays the honest member's genuine quorum under invented txids.
async function flood(fed, count, from = 0) {
    for (let n = from; n < from + count; n++)
        await relay(fed, fed.attackers[n % fed.attackers.length], inventedTxid(n));
}

// A reward this hub published itself, as the publish path queues it.
function localEntry(fed, txid, round = 7) {
    return {
        chain: CP_ROW.chain, network: CP_ROW.network, blockIndex: CP_ROW.block_index,
        checkpointSeq: CP_ROW.checkpoint_seq, txid, anchorVersion: 1, rewardType: 'anchor_archive',
        roundReference: round, snapshotBlock: SNAPSHOT, publisher: keyOf(fed.self),
        attestSigs: [{ pubkey: keyOf(fed.self), sig: 'ef'.repeat(64) }], federate: true
    };
}

// Write the journal rows the released hub wrote for relays: the same JSON, with no sender in it.
function seedOldJournal(fed, count, over) {
    const txids = [];
    for (let n = 0; n < count; n++) {
        const e = Object.assign({
            chain: CP_ROW.chain, network: CP_ROW.network, blockIndex: CP_ROW.block_index,
            checkpointSeq: CP_ROW.checkpoint_seq, txid: crypto.createHash('sha256').update('old' + n).digest('hex'),
            anchorVersion: 1, rewardType: 'anchor_archive', roundReference: 1000 + n, snapshotBlock: SNAPSHOT,
            publisher: keyOf(fed.honest), attestSigs: [{ pubkey: keyOf(fed.honest), sig: 'ef'.repeat(64) }],
            at: Date.now() - 1000 + n
        }, over || {});
        const key = [e.rewardType, e.roundReference, e.snapshotBlock, e.publisher, e.txid].join('|');
        const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 44);
        fed.store.state.set(JOURNAL_PREFIX + digest, JSON.stringify({ key, entry: e }));
        txids.push(e.txid);
    }
    return txids;
}

// Drain with a chain that carries only the genuine anchor, on the checkpoint it was built for.
async function drainGenuine(fed) {
    fed.pub.verifyAnchorOnChain = async (row, want) =>
        (want.txid !== GENUINE_TXID ? 'absent' : row.chain === CP_ROW.chain ? 'verified' : 'rejected:mismatch');
    fed.pub.drainBindingVerdict = async () => 'verified';
    await fed.pub.drainDeferredRewardAttest();
}

module.exports = {
    GENUINE_TXID, SNAPSHOT, keyOf, inventedTxid, queued, queuedTxids, makeFederation, startHub, restart, relay, flood,
    quorumFor, localEntry, seedOldJournal, drainGenuine
};
