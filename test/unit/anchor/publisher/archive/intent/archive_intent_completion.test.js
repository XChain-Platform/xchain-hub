'use strict';

const { expect } = require('chai');
const {
    ARCHIVE_ROWS, mkDb, mkPub, mkRound, seedSavedIntent, prepareResume, sqlHits
} = require('./helpers/archive_intent_harness.js');

describe('StateAnchorPublisher: durable archive completion replay', function(){
    registerEarlyFinalizedCrashTest();
    registerCompletionStageTests();
    registerTwoHubFailoverTest();
    registerLegacyResumeRowTest();
});

function registerEarlyFinalizedCrashTest(){
    it('keeps a recovered intent open when FINALIZED crashes before reward bookkeeping', async function(){
        const { db, marker } = await seedSavedIntent(['head-body']);
        const restarted = mkPub(db).pub;
        prepareResume(restarted, () => { throw new Error('process stopped during FINALIZED'); });
        let rewards = 0;
        restarted.recordArchivePublish = () => { rewards++; };
        let failed = false;
        try { await restarted.resumeArchiveIntent(marker, { broadcastFn: async () => ({ txid: 'unused' }) }); }
        catch(error){ failed = error.message === 'process stopped during FINALIZED'; }
        expect(failed).to.equal(true);
        expect(marker.settled_at, 'the durable intent must remain resumable').to.equal(null);
        expect(rewards, 'reward bookkeeping has not run yet').to.equal(0);
    });
}

function registerCompletionStageTests(){
    const stages = [
        ['backfill', 'markArchiveBackfilled'],
        ['FINALIZED', 'markArchiveFinalized'],
        ['reward bookkeeping', 'markArchiveRewarded']
    ];
    for(const [label, method] of stages){
        it('replays safely after a crash following ' + label, async function(){
            const { db, marker } = await seedSavedIntent(['head-body']);
            let finalized = 0, rewards = 0;
            const first = mkPub(db).pub;
            prepareResume(first, () => { finalized++; });
            first.recordArchivePublish = async () => { rewards++; };
            const mark = first[method].bind(first);
            first[method] = async (...args) => {
                await mark(...args);
                throw new Error('process stopped after ' + label);
            };
            try { await first.resumeArchiveIntent(marker, { broadcastFn: async () => ({ txid: 'unused' }) }); }
            catch(error){ expect(error.message).to.equal('process stopped after ' + label); }
            expect(marker.settled_at).to.equal(null);
            const second = mkPub(db).pub;
            prepareResume(second, () => { finalized++; });
            second.recordArchivePublish = async () => { rewards++; };
            expect(await second.resumeArchiveIntent(marker, {
                broadcastFn: async () => { throw new Error('complete batch sent no chunk'); }
            })).to.equal('resumed');
            expect(sqlHits(db, 'UPDATE cross_chain_matches SET batch_seq')).to.have.length(1);
            expect(finalized, 'FINALIZED is emitted once after its durable marker').to.equal(1);
            expect(rewards, 'reward bookkeeping is run once after its durable marker').to.equal(1);
            expect(marker.settled_at).to.not.equal(null);
        });
    }
}

function registerTwoHubFailoverTest(){
    it('lets a second hub finish one head with one reward and eventual FINALIZED', async function(){
        const db = mkDb({ rows: ARCHIVE_ROWS });
        const hub1 = mkPub(db);
        let heads = 0, finalized = 0, rewards = 0;
        hub1.pub.peerManager = { broadcast(){ finalized++; } };
        hub1.pub.recordArchivePublish = async () => { rewards++; };
        const markFinalized = hub1.pub.markArchiveFinalized.bind(hub1.pub);
        hub1.pub.markArchiveFinalized = async (...args) => {
            await markFinalized(...args);
            throw new Error('hub one stopped after FINALIZED');
        };
        try {
            await hub1.pub.publishArchive(mkRound(hub1.pub, hub1.identity, async () => {
                heads++;
                return { txid: 'first-head' };
            }, 7, ['head-body']));
        } catch(error){ expect(error.message).to.equal('hub one stopped after FINALIZED'); }
        const marker = db.archives[0];
        const hub2 = mkPub(db).pub;
        prepareResume(hub2, () => { finalized++; });
        hub2.recordArchivePublish = async () => { rewards++; };
        await hub2.resumeArchiveIntent(marker, {
            broadcastFn: async () => { throw new Error('failover sent a second head or chunk'); }
        });
        expect(heads).to.equal(1);
        expect(finalized).to.equal(1);
        expect(rewards).to.equal(1);
        expect(marker.settled_at).to.not.equal(null);
    });
}

function registerLegacyResumeRowTest(){
    it('resumes a version-one row that predates completion timestamps', async function(){
        const { db, marker } = await seedSavedIntent(['head-body']);
        const saved = JSON.parse(marker.resume_json);
        saved.v = 1;
        delete saved.publisher;
        marker.resume_json = JSON.stringify(saved);
        delete marker.backfilled_at;
        delete marker.finalized_at;
        delete marker.rewarded_at;
        const restarted = mkPub(db).pub;
        prepareResume(restarted);
        restarted.recordArchivePublish = async () => {};
        expect(await restarted.resumeArchiveIntent(marker, {
            broadcastFn: async () => { throw new Error('legacy complete batch sent a chunk'); }
        })).to.equal('resumed');
        expect(marker.settled_at).to.not.equal(null);
    });
}
