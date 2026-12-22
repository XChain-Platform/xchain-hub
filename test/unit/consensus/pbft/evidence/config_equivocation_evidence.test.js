'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md.

const { expect } = require('chai');
const ValidatorIdentity = require('../../../../../src/validators/identity.js');
const eq = require('../../../../../src/consensus/equivocation_header.js');
const evidence = require('../../../../../src/consensus/pbft/equivocation_evidence.js');
const Consensus = require('../../../../../src/consensus/pbft.js');
const { buildRpcController } = require('../../../../../src/api/rpc');

const HEIGHT = 480;
const VIEW = 2;
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const signer = new ValidatorIdentity('11'.repeat(32));
const otherSigner = new ValidatorIdentity('22'.repeat(32));

function canonical(seq, digest) {
    return eq.buildEquivCanonical(eq.ENGINE_TAGS.CONFIG, seq, VIEW, HEIGHT + '|' + digest);
}

function envelope(seq, digest, options = {}) {
    const identity = options.identity || signer;
    const sig = options.sig || identity.sign(canonical(seq, digest));
    return {
        sender: 'validator-a',
        sig_pubkey: identity.getPubkeyHex(),
        data: {
            seq,
            view: VIEW,
            btcBlockHeight: HEIGHT,
            configDigest: digest,
            equiv_pubkey: options.equivPubkey || identity.getPubkeyHex(),
            equiv_sig: sig
        }
    };
}

function proposal(digest = DIGEST_A) {
    return {
        digest,
        view: VIEW,
        btcBlockHeight: HEIGHT,
        prepares: new Set(),
        commits: new Set(),
        preparePubkeys: new Set(),
        commitPubkeys: new Set(),
        resolved: false,
        applied: false,
        quorum: 3
    };
}

function harness() {
    let slashWrites = 0;
    const peers = {
        validatorAddr: 'self',
        validatorPubkeys: new Map(),
        getPeerStatus: () => []
    };
    const hub = {
        network: 'regtest',
        getPeerManager: () => peers,
        getIdentity: () => null,
        db: { createSlashProposal: async () => { slashWrites++; } }
    };
    const consensus = new Consensus(hub);
    consensus.isKnownSender = () => true;
    consensus.checkPrepareQuorum = () => {};
    return { consensus, slashWrites: () => slashWrites };
}

describe('config PBFT equivocation evidence', function () {
    it('stores a verified same-signer pair for manual export only', function () {
        const { consensus, slashWrites } = harness();
        consensus.pendingProposals.set(7, proposal());

        consensus.handlePrepare(envelope(7, DIGEST_A));
        consensus.handlePrepare(envelope(7, DIGEST_B));

        const rows = consensus.exportConfigEquivocationEvidence();
        expect(rows).to.have.lengthOf(1);
        const row = rows[0];
        expect(row).to.include({ offender_pubkey: signer.getPubkeyHex(), seq: 7,
            view: VIEW, height: HEIGHT, capability: 'config' });
        const messageA = Buffer.from(row.msg_a, 'base64url').toString('utf8');
        const messageB = Buffer.from(row.msg_b, 'base64url').toString('utf8');
        expect(ValidatorIdentity.verify(messageA, row.sig_a, row.offender_pubkey)).to.equal(true);
        expect(ValidatorIdentity.verify(messageB, row.sig_b, row.offender_pubkey)).to.equal(true);
        expect(slashWrites()).to.equal(0);
    });

    it('exports the signed pair through the operator RPC without a slash write', async function () {
        const { consensus, slashWrites } = harness();
        consensus.pendingProposals.set(11, proposal());
        consensus.handlePrepare(envelope(11, DIGEST_A));
        consensus.handlePrepare(envelope(11, DIGEST_B));

        const controller = buildRpcController({ hub: { consensus } });
        const rows = await controller.getconfigequivocationevidence({});
        expect(rows).to.have.lengthOf(1);
        expect(rows[0]).to.include({ seq: 11, offender_pubkey: signer.getPubkeyHex() });
        rows[0].sig_a = 'changed';
        const again = await controller.getconfigequivocationevidence({});
        expect(again[0].sig_a).to.not.equal('changed');
        expect(slashWrites()).to.equal(0);
    });

    it('rejects tampered signatures and mismatched equivocation keys', function () {
        const { consensus } = harness();
        consensus.pendingProposals.set(8, proposal());
        consensus.handlePrepare(envelope(8, DIGEST_A));
        consensus.handlePrepare(envelope(8, DIGEST_B, { sig: '00'.repeat(64) }));
        expect(consensus.exportConfigEquivocationEvidence()).to.have.lengthOf(0);

        consensus.pendingProposals.set(9, proposal());
        consensus.handlePrepare(envelope(9, DIGEST_A));
        consensus.handlePrepare(envelope(9, DIGEST_B, {
            equivPubkey: otherSigner.getPubkeyHex()
        }));
        expect(consensus.exportConfigEquivocationEvidence()).to.have.lengthOf(0);
    });
});

describe('config PBFT equivocation evidence', function () {
    it('captures a verified pair before discarding a conflicting held proposal', function () {
        const { consensus } = harness();
        consensus.view = 0;
        consensus.leaderIdentityOk = () => true;

        expect(consensus.holdUncertifiedPrePrepare(envelope(10, DIGEST_A), new Set())).to.equal(true);
        expect(consensus.holdUncertifiedPrePrepare(envelope(10, DIGEST_B), new Set())).to.equal(true);

        const held = [...consensus.futurePrePrepares.values()];
        expect(held).to.have.lengthOf(1);
        expect(held[0].envelope).to.equal(null);
        expect(consensus.exportConfigEquivocationEvidence()).to.have.lengthOf(1);
    });

    it('caps a valid evidence flood per signer and exports defensive copies', function () {
        const { consensus, slashWrites } = harness();
        const count = evidence.MAX_EVIDENCE_PER_SIGNER + 24;
        for (let seq = 1; seq <= count; seq++) {
            const first = seq.toString(16).padStart(64, '0');
            const second = (seq + 1000).toString(16).padStart(64, '0');
            consensus.pendingProposals.set(seq, proposal(first));
            consensus.handlePrepare(envelope(seq, first));
            consensus.handlePrepare(envelope(seq, second));
        }

        const exported = consensus.exportConfigEquivocationEvidence();
        expect(exported).to.have.lengthOf(evidence.MAX_EVIDENCE_PER_SIGNER);
        expect(exported[0].seq).to.equal(1);
        expect(exported.at(-1).seq).to.equal(evidence.MAX_EVIDENCE_PER_SIGNER);
        exported[0].sig_a = 'changed';
        expect(consensus.exportConfigEquivocationEvidence()[0].sig_a).to.not.equal('changed');
        expect(slashWrites()).to.equal(0);
    });
});
