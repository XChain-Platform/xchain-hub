'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const archiveSign = require('../../../../../../src/anchor/publisher/archive/sign.js');

function publisherWithTip(tip){
    const electionLookups = sinon.stub().resolves([]);
    return {
        publisher: Object.assign({}, archiveSign, {
            identity: { getPubkeyHex: () => '11'.repeat(33) },
            hub: { resolveBtcLatestBlock: async () => tip },
            network: 'mainnet',
            electionToleranceBlocks: 36,
            archiveFollowerPubkeys: electionLookups,
            noteArchiveSignReqRefusal: sinon.stub()
        }),
        electionLookups
    };
}

function signRequest(){
    return { data: {
        checkpoint: { network: 'mainnet' },
        election_block: 1000,
        sig_pubkey: '22'.repeat(33)
    }};
}

describe('archive follower election tip guard', function () {
    it('fails closed before a peer-chosen election lookup when its own tip is unresolved', async function () {
        for(const tip of [null, 'not-a-height']){
            const { publisher, electionLookups } = publisherWithTip(tip);
            await publisher.handleSignReq(signRequest());
            expect(electionLookups.called, String(tip)).to.equal(false);
        }

        const { publisher, electionLookups } = publisherWithTip(1000);
        await publisher.handleSignReq(signRequest());
        expect(electionLookups.calledOnceWith(1000, 'mainnet', 'archive_publish')).to.equal(true);
    });
});
