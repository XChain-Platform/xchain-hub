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
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher');

const SEQ = 12;
const CP = { chain: 'BTC', network: 'regtest', block_index: 100, checkpoint_seq: 4,
    snapshot_block: 100 };

function publisher(){
    const pub = Object.create(StateAnchorPublisher.prototype);
    pub._ownArchiveBatchSeq = -1;
    pub._ownArchiveSeqFloorKnown = true;
    pub.dogeAddress = 'Dpub1';
    pub.indexers = { DOGE: { url: 'http://indexer.invalid' } };
    pub.archiveNextSeqOverride = () => null;
    return pub;
}

function foldPublisher(result, stampError){
    const pub = publisher();
    pub.identity = { getPubkeyHex: () => 'aa' };
    pub._foldArchiveDroppedOversize = 0;
    pub.bundlePublisherOrder = async () => ['aa'];
    pub.standsDownFromBundle = () => false;
    pub.bundleHeldByIntent = async () => false;
    pub.findExistingBundle = async () => null;
    pub.getLiveArchiveIntent = async () => null;
    pub.collectFoldArchive = async () => ({ result: Promise.resolve({ cp: CP, batchSeq: SEQ, headChars: 1 }) });
    pub.armFoldArchiveRound = () => {};
    pub.collectBundleAttestation = async () => ({ attested: false, attestSigs: [] });
    pub.suppressLegacyArchiveLeg = () => {};
    pub.buildBundleWire = () => 'ANCHOR|3|regtest|100|0|1';
    pub.sendBundle = async () => result;
    pub.notePendingConfirmation = () => {};
    pub.stampBundleSections = async () => {
        pub.stampAttempted = true;
        if(stampError) throw stampError;
    };
    pub.completeFoldArchive = async () => {};
    pub.noteBundlePublished = () => {};
    pub.recordBundleReward = async () => null;
    pub.announceBundleDone = () => {};
    return pub;
}

describe('StateAnchorPublisher: possibly sent archive seq floor', function () {
    it('marks the floor unknown after ambiguous v1 and fold send failures', async function () {
        for(const kind of ['head', 'fold']){
            const pub = publisher();
            pub.recordArchiveIntent = async () => {};
            pub.recordAnchorIntent = async () => {};
            pub.withdrawArchiveIntent = async () => {};
            pub.withdrawAnchorIntent = async () => {};
            pub.broadcastWithRetry = async () => {
                const error = new Error('ambiguous');
                error.anchorAmbiguousSend = true;
                throw error;
            };
            try {
                if(kind === 'head') await pub.sendArchiveHead('regtest', { batchSeq: SEQ }, null, 'head', CP);
                else await pub.sendBundle({}, [CP], 'bundle', { cp: CP, batchSeq: SEQ });
            } catch(error){ expect(error.message).to.equal('ambiguous'); }
            expect(pub.ownArchiveSeqFloorUnknown(), kind).to.equal(true);
        }
    });

    it('records a returned v1 head before a later database write can fail', async function () {
        const pub = publisher();
        pub.getLiveArchiveIntent = async () => null;
        pub.collectArchiveAttestation = async () => ({ attested: false, sigs: [] });
        pub.sendArchiveHead = async () => ({ txid: 'txid' });
        pub.markArchiveSent = async () => { throw new Error('db down'); };
        const round = { cp: CP, batchSeq: SEQ, count: 0, crc: '0', chunks: ['body'],
            signatures: new Map(), signer: {} };
        try { await pub.publishArchive(round); } catch(error){ expect(error.message).to.equal('db down'); }
        expect(pub.ownArchiveSeqFloor()).to.equal(SEQ);
    });

    it('marks the floor unknown on a null txid or a post-send fold failure', async function () {
        const group = [CP];
        const nullTxid = foldPublisher({ txid: null });
        await nullTxid.publishBundle({}, 'regtest', group, 100, false, [], {}, { active: true });
        expect(nullTxid.ownArchiveSeqFloorUnknown()).to.equal(true);

        const postSend = foldPublisher({ txid: 'txid' }, new Error('db down'));
        await postSend.publishBundle({}, 'regtest', group, 100, false, [], {}, { active: true });
        expect(postSend.stampAttempted).to.equal(true);
        expect(postSend.ownArchiveSeqFloorUnknown()).to.equal(true);
    });
});
