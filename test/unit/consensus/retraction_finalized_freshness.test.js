'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const crypto = require('crypto');
const ValidatorIdentity = require('../../../src/validators/identity.js');
const RetractionConsensus = require('../../../src/consensus/retraction.js');
const cosign = require('../../../src/consensus/retraction/cosign.js');

const BASE = {
    table: 'cross_chain_calls', source_chain: 'DOGE', from_action_index: 42,
    to_action_index: 99, retraction_generation: 7, snapshot_block: 5000
};

function harness(tip){
    const identity = new ValidatorIdentity(crypto.randomBytes(32).toString('hex'));
    const pubkey = identity.getPubkeyHex().toLowerCase();
    const finalized = sinon.stub().resolves();
    const validators = sinon.stub().resolves([{ pubkey, source: 'source', weight: '100' }]);
    const context = Object.assign({}, cosign, {
        network: 'regtest', finalized: new Set(),
        roundId: value => crypto.createHash('sha256').update(value).digest('hex'),
        resolveSnapshotBlock: sinon.stub().resolves(tip),
        resolveCapabilityValidators: validators,
        finalize: finalized
    });
    return { identity, pubkey, context, validators, finalized };
}

function envelope(identity, pubkey, snapshotBlock){
    const retraction = Object.assign({}, BASE, { snapshot_block: snapshotBlock });
    const canonical = RetractionConsensus.canonicalRetraction(retraction);
    return { data: { retraction, signatures: [{ pubkey, sig: identity.sign(canonical) }] } };
}

describe('RetractionConsensus finalized snapshot freshness', function () {
    for(const [label, tip, block] of [
        ['stale', 5000, 4855], ['future', 5000, 5145], ['unresolved', null, 5000]
    ]){
        it('refuses a ' + label + ' finalized validator snapshot before resolving members', async function () {
            const h = harness(tip);
            await h.context.handleFinalized(envelope(h.identity, h.pubkey, block));
            expect(h.validators.called).to.equal(false);
            expect(h.finalized.called).to.equal(false);
            expect(h.context.finalized.size).to.equal(0);
        });
    }

    it('keeps the exact tolerance boundary admissible', async function () {
        const h = harness(5000);
        await h.context.handleFinalized(envelope(h.identity, h.pubkey, 4856));
        expect(h.validators.calledOnce).to.equal(true);
        expect(h.finalized.calledOnce).to.equal(true);
    });
});
