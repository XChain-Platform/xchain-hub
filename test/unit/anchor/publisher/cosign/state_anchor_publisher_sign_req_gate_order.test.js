'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.
//
// StateAnchorPublisher rejects oversized, duplicate, non-member and unsigned
// XANCPUB requests before reading any checkpoint rows.

const { expect } = require('chai');
const arMod = require('../../../../../src/consensus/gates/anchor_reward_gate.js');
const ValidatorIdentity = require('../../../../../src/validators/identity');
const { ALLOWED_CHAINS } = require('../../../../../src/anchor/checkpoint_engine/constants.js');
const { buildMesh, v0Order, registerMeshHooks } = require('../../../../helpers/anchor_mesh.js');

// Build a three-node mesh and a valid XANCPUB request that counts checkpoint reads.
function setup() {
    const bus = buildMesh(3, { btcBlock: 100 });
    const order = v0Order(bus);
    const publisher = order[0];
    const follower = order[1];
    const row = publisher.db.checkpoints[0];
    const cp = publisher.pub.cpFromRow(row);
    const canonical = publisher.pub.attestationCanonical(cp, publisher.pubkey);
    const sent = [];
    let dbCalls = 0;
    let membershipCalls = 0;
    const read = follower.pub.db.getStateCheckpointByChain.bind(follower.pub.db);
    const resolve = follower.pub.getActiveOraclePublishPubkeys.bind(follower.pub);
    follower.pub.db.getStateCheckpointByChain = async (...args) => { dbCalls++; return read(...args); };
    follower.pub.getActiveOraclePublishPubkeys = async (...args) => {
        membershipCalls++;
        return resolve(...args);
    };
    follower.pub.peerManager.broadcast = (type, data) => { sent.push({ type, data }); };
    const req = { data: {
        network: row.network, snapshot_block: Number(row.snapshot_block),
        publisher: publisher.pubkey, sig_pubkey: publisher.pubkey,
        sections: [{ chain: row.chain, block_index: row.block_index, checkpoint_seq: row.checkpoint_seq }],
        body: publisher.pub.buildV7Payload([row], publisher.pubkey, []),
        sig: publisher.identity.sign(canonical)
    }};
    return { follower, publisher, row, req, sent,
             dbCalls: () => dbCalls, membershipCalls: () => membershipCalls };
}

function registerShapeAndAuthenticationCases() {
    it('keeps the valid request path reading and co-signing', async function () {
            const { follower, req, sent, dbCalls } = setup();
            await follower.pub.handleAttestSignReq(req);
            expect(dbCalls(), 'the valid request reads its checkpoint').to.equal(1);
            expect(sent.length, 'the valid request is co-signed').to.equal(1);
    });

    it('rejects duplicate sections before a checkpoint read', async function () {
            const { follower, req, dbCalls } = setup();
            req.data.sections = Array.from({ length: 1000 }, () => Object.assign({}, req.data.sections[0]));
            await follower.pub.handleAttestSignReq(req);
            expect(dbCalls(), 'duplicate sections spend no DB work').to.equal(0);
    });

    it('rejects more sections than anchorable chains before a checkpoint read', async function () {
            const { follower, req, dbCalls } = setup();
            req.data.sections = Array.from({ length: ALLOWED_CHAINS.length + 1 }, (_, i) => ({
                chain: 'UNKNOWN' + i, block_index: i, checkpoint_seq: i
            }));
            await follower.pub.handleAttestSignReq(req);
            expect(dbCalls(), 'oversized section lists spend no DB work').to.equal(0);
    });

    it('rejects a non-member before a checkpoint read', async function () {
            const { follower, row, req, dbCalls, membershipCalls } = setup();
            const outsider = new ValidatorIdentity('99'.repeat(32));
            const pubkey = outsider.getPubkeyHex().toLowerCase();
            req.data.publisher = pubkey;
            req.data.sig_pubkey = pubkey;
            req.data.sig = outsider.sign(follower.pub.attestationCanonical(req.data, pubkey));
            req.data.body = follower.pub.buildV7Payload([row], pubkey, []);
            await follower.pub.handleAttestSignReq(req);
            expect(dbCalls(), 'authenticated rows bind before membership').to.equal(1);
            expect(membershipCalls(), 'a locally bound non-member reaches membership').to.equal(1);
    });

    it('rejects an invalid proposer signature before a checkpoint read', async function () {
            const { follower, req, dbCalls, membershipCalls } = setup();
            req.data.sig = 'invalid';
            await follower.pub.handleAttestSignReq(req);
            expect(dbCalls(), 'invalid signatures spend no DB work').to.equal(0);
            expect(membershipCalls(), 'invalid signatures spend no snapshot lookup').to.equal(0);
    });
}

function registerLocalBindingCases() {
    it('rejects unheld and stamped rows without a snapshot lookup', async function () {
        for(const state of ['missing', 'stamped']) {
            const { follower, row, req, membershipCalls } = setup();
            follower.pub.db.getStateCheckpointByChain = async () =>
                state === 'missing' ? [] : [Object.assign({}, row, { anchor_txid: 'ab'.repeat(32) })];
            await follower.pub.handleAttestSignReq(req);
            expect(membershipCalls(), state).to.equal(0);
        }
    });

    it('rejects selector, body and snapshot mismatches without a snapshot lookup', async function () {
        for(const state of ['selector', 'body', 'snapshot']) {
            const { follower, publisher, req, membershipCalls } = setup();
            if(state === 'selector') follower.pub.sectionsAreSelectorRows = async () => false;
            if(state === 'body') req.data.body = 'mismatch';
            if(state === 'snapshot') {
                req.data.snapshot_block++;
                req.data.sig = publisher.identity.sign(
                    follower.pub.attestationCanonical(req.data, publisher.pubkey));
            }
            await follower.pub.handleAttestSignReq(req);
            expect(membershipCalls(), state).to.equal(0);
        }
    });
}

function registerAcceptanceTruthTable() {
    it('preserves the signature and membership acceptance truth table', async function () {
        for(const signatureValid of [false, true]) {
            for(const member of [false, true]) {
                const { follower, publisher, req, sent } = setup();
                const me = follower.pub.identity.getPubkeyHex().toLowerCase();
                follower.pub.getActiveOraclePublishPubkeys = async () =>
                    member ? [me, publisher.pubkey] : [me];
                if(!signatureValid) req.data.sig = 'invalid';
                await follower.pub.handleAttestSignReq(req);
                expect(sent.length, JSON.stringify({ signatureValid, member }))
                    .to.equal(signatureValid && member ? 1 : 0);
            }
        }
    });
}

describe('StateAnchorPublisher', function () {
    registerMeshHooks();

    describe('XANCPUB request gates before checkpoint reads', function () {
        beforeEach(function () { arMod.ANCHOR_REWARD_ACTIVATION.regtest = 0; });
        registerShapeAndAuthenticationCases();
        registerLocalBindingCases();
        registerAcceptanceTruthTable();
    });
});
