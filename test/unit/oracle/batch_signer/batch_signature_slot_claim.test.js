'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const { expect } = require('chai');
const {
    OracleBatchSigner,
    canonicalBuilder,
    buildCanonical,
    baseRounds,
    clone,
    buildMesh
} = require('../oracle_batch_signer.test.js');
const gateRegistry = require('../../../../src/consensus/gate_registry.js');

const GATE_KEY = 'oracle/batch_signer/slot_claim.BATCH_SLOT_CLAIM_ACTIVATION';
const RELEASE_ROW = {
    mainnet: 0,
    'BTC:testnet': 165450,
    'LTC:testnet': 5155700,
    'DOGE:testnet': 68153400,
    testnet: 165450,
    regtest: 0
};

function slotDb() {
    const rows = new Map();
    return {
        rows,
        async createConsensusStateIfAbsent(key, value) {
            if(!rows.has(key)) rows.set(key, value);
        },
        async findConsensusState(key) {
            return rows.has(key) ? [{ value: rows.get(key) }] : [];
        }
    };
}

function signerWithDb(db, network) {
    return new OracleBatchSigner({
        db,
        network: network || 'regtest',
        p2pConfig: {},
        oracleConsensus: canonicalBuilder
    });
}

function conflictingCanonicals() {
    const first = baseRounds().slice(0, 5);
    const second = clone(baseRounds());
    return [
        buildCanonical(100, 105, 5005, first),
        buildCanonical(100, 105, 5005, second)
    ];
}

describe('OracleBatchSigner durable signature slot claim', function () {
    it('keeps the first digest across a signer restart', async function () {
        const db = slotDb();
        const [first, second] = conflictingCanonicals();
        expect(await signerWithDb(db).claimBatchSignature(first, 5005)).to.equal(true);
        expect(await signerWithDb(db).claimBatchSignature(second, 5005)).to.equal(false);
        expect(await signerWithDb(db).claimBatchSignature(first, 5005)).to.equal(true);
    });

    it('lets only the first of two concurrent signers sharing a database claim the slot', async function () {
        const db = slotDb();
        const firstSigner = signerWithDb(db);
        const secondSigner = signerWithDb(db);
        const [first, second] = conflictingCanonicals();
        const claims = await Promise.all([
            firstSigner.claimBatchSignature(first, 5005),
            secondSigner.claimBatchSignature(second, 5005)
        ]);
        expect(claims).to.deep.equal([true, false]);
    });

    it('registers an unarmed public-network gate and arms regtest at zero', function () {
        const row = gateRegistry.get(GATE_KEY);
        expect(row).to.deep.equal(RELEASE_ROW);
    });

    it('does no durable or asynchronous work while the gate is unarmed', function () {
        const db = {
            async createConsensusStateIfAbsent() { throw new Error('unexpected durable write'); },
            async findConsensusState() { throw new Error('unexpected durable read'); }
        };
        const signer = signerWithDb(db, 'devnet');
        const [first, second] = conflictingCanonicals();
        expect(signer.claimBatchSignature(first, 5005)).to.equal(true);
        expect(signer.claimBatchSignature(second, 5005)).to.equal(true);
    });

    it('fails closed when the durable claim cannot be written', async function () {
        const db = {
            async createConsensusStateIfAbsent() { throw new Error('database unavailable'); },
            async findConsensusState() { return []; }
        };
        const [first] = conflictingCanonicals();
        expect(await signerWithDb(db).claimBatchSignature(first, 5005)).to.equal(false);
    });

    it('routes both leader and follower signatures through the shared claim', async function () {
        const mesh = buildMesh(2);
        let leaderClaims = 0;
        let followerClaims = 0;
        mesh.nodes[0].signer.claimBatchSignature = async () => { leaderClaims++; return true; };
        mesh.nodes[1].signer.claimBatchSignature = async () => { followerClaims++; return true; };
        await mesh.nodes[0].signer.collectBatchSignatures(100, 105, 5005, baseRounds());
        mesh.stop();
        expect(leaderClaims).to.equal(1);
        expect(followerClaims).to.equal(1);
    });
});
