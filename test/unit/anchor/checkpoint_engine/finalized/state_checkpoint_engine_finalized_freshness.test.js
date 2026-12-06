'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const crypto = require('crypto');
const ValidatorIdentity = require('../../../../../src/validators/identity.js');
const canonicalForms = require('../../../../../src/anchor/checkpoint_engine/canonical_forms.js');
const finalizeMethods = require('../../../../../src/anchor/checkpoint_engine/finalize.js');

function checkpoint(snapshotBlock){
    return {
        chain: 'BTC', network: 'regtest', block_index: 490,
        block_hash: 'a'.repeat(64), ledger_hash: 'b'.repeat(64),
        actions_hash: 'c'.repeat(64), contract_hash: 'd'.repeat(64),
        checkpoint_seq: snapshotBlock, snapshot_block: snapshotBlock,
        state_root: 'e'.repeat(64), state_root_version: 1,
        block_merkle_root: 'f'.repeat(64), block_merkle_version: 1
    };
}

function harness(tip, snapshotBlock){
    const identity = new ValidatorIdentity(crypto.randomBytes(32).toString('hex'));
    const pubkey = identity.getPubkeyHex().toLowerCase();
    const cp = checkpoint(snapshotBlock);
    const validators = sinon.stub().resolves([{ pubkey, source: 'source', weight: '100' }]);
    const accepted = sinon.stub().resolves();
    const context = Object.assign({}, finalizeMethods, {
        network: 'regtest', cosignToleranceBlocks: 144,
        _malformedFinalized: 0, _subQuorumFinalized: 0,
        _staleFinalized: 0, _finalizedTipUnresolved: 0,
        normalizeFinalizedCheckpoint: () => cp,
        refuseSupersedeBelowGate: () => {}, assertCheckpointNetwork: () => {},
        resolveSnapshotBlock: sinon.stub().resolves(tip),
        resolveCapabilityValidators: validators,
        preAuthDeclineLogDue: () => false,
        acceptFinalized: accepted
    });
    const sig = identity.sign(canonicalForms.canonicalCheckpoint(cp));
    return { context, validators, accepted, envelope: { data: { checkpoint: cp, signatures: [{ pubkey, sig }] } } };
}

describe('StateCheckpointEngine finalized snapshot freshness', function () {
    it('drops a stale finalized checkpoint before the validator lookup', async function () {
        const h = harness(5000, 4855);
        await h.context.handleFinalized(h.envelope);
        expect(h.validators.called).to.equal(false);
        expect(h.accepted.called).to.equal(false);
    });

    it('fails closed when its own tip is unresolved', async function () {
        const h = harness(null, 5000);
        await h.context.handleFinalized(h.envelope);
        expect(h.validators.called).to.equal(false);
        expect(h.accepted.called).to.equal(false);
    });

    it('accepts a finalized checkpoint at the exact tolerance boundary', async function () {
        const h = harness(5000, 4856);
        await h.context.handleFinalized(h.envelope);
        expect(h.validators.calledOnce).to.equal(true);
        expect(h.accepted.calledOnce).to.equal(true);
    });
});
