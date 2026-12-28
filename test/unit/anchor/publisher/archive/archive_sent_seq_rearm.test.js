'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const StateAnchorPublisher = require('../../../../../src/anchor/publisher');
const ValidatorIdentity = require('../../../../../src/validators/identity');

function makePublisher(rows, override){
    const identity = new ValidatorIdentity('11'.repeat(32));
    const db = {
        findAnchorPublishedArchiveBySeq: sinon.stub().resolves(rows || []),
        setAnchorPublishedArchive: sinon.stub().resolves(),
        setAnchorPublishedArchiveForRegtestOverride: sinon.stub().resolves()
    };
    const pub = new StateAnchorPublisher({
        db, network: 'regtest', p2pConfig: {}, getIdentity: () => identity,
        getPeerManager: () => ({ on(){}, removeListener(){}, broadcast(){} }),
        rewardTracker: { anchorReward: '10.00000000', resolveSourceByPubkey: async () => 'src' },
        resolveBtcLatestBlock: async () => 100
    });
    pub.archiveNextSeqOverride = () => override == null ? null : override;
    return { pub, db };
}

describe('archive sent-sequence rearm guard', function () {
    it('refuses a sent sequence and never reaches the upsert', async function () {
        const { pub, db } = makePublisher([{ batch_seq: 7, txid: 'paid', sent_at: new Date() }]);
        let err;
        try { await pub.recordArchiveIntent('mainnet', 7); }
        catch (cause) { err = cause; }
        expect(err && err.code).to.equal('ARCHIVE_SEQ_ALREADY_SENT');
        expect(db.setAnchorPublishedArchive.called).to.equal(false);
        expect(db.setAnchorPublishedArchiveForRegtestOverride.called).to.equal(false);
    });

    it('rearms an unsent stale marker through the preserving upsert', async function () {
        const { pub, db } = makePublisher([{ batch_seq: 7, txid: null, sent_at: null }]);
        await pub.recordArchiveIntent('mainnet', 7);
        expect(db.setAnchorPublishedArchive.calledOnceWith('mainnet', 7)).to.equal(true);
    });

    it('allows a sent sequence only under the explicit regtest override', async function () {
        const { pub, db } = makePublisher([{ batch_seq: 7, txid: 'paid', sent_at: new Date() }], 7);
        await pub.recordArchiveIntent('regtest', 7);
        expect(db.findAnchorPublishedArchiveBySeq.called).to.equal(false);
        expect(db.setAnchorPublishedArchiveForRegtestOverride.calledOnceWith('regtest', 7)).to.equal(true);
    });
});
