'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// Archive rewards are identified by batch number, so the indexer pays each batch number once.
// When a head is found mined after its rows were archived under another batch, completing its
// bookkeeping must not claim a second reward for the same rows, here or on a peer.

const { expect } = require('chai');
const { mkPub, seedSavedIntent, prepareResume } = require('./helpers/archive_intent_harness.js');

async function resume(rowsHeld, attested){
    const { db, marker } = await seedSavedIntent(['head-body']);
    const saved = JSON.parse(marker.resume_json);
    Object.assign(saved, attested ? { attested: true, attestSigs: [{ pubkey: 'a'.repeat(64), sig: 'b'.repeat(128) }] } : {});
    marker.resume_json = JSON.stringify(saved);
    db.hasRowsArchivedInBatch = async seq => { expect(seq).to.equal(7); return rowsHeld; };
    const { pub } = mkPub(db);
    const seen = { rewards: [], attestations: [], announced: 0 };
    prepareResume(pub, () => { seen.announced++; });
    pub.hub.rewardTracker.recordAnchorReward = async (type, seq) => { seen.rewards.push(type + '/' + seq); };
    pub.deferRewardAttestation = async entry => { seen.attestations.push(entry.rewardType + '/' + entry.roundReference); };
    const outcome = await pub.resumeArchiveIntent(marker, { broadcastFn: async () => ({ txid: 'unused' }) });
    return { outcome, marker, seen };
}

describe('StateAnchorPublisher: one reward for one set of archived rows', function(){
    it('claims the reward when the resumed batch archived its rows', async function(){
        const { outcome, marker, seen } = await resume(true, true);
        expect(outcome).to.equal('resumed');
        expect(seen).to.deep.equal({ rewards: ['anchor_archive/7'], attestations: ['anchor_archive/7'], announced: 1 });
        expect(marker.settled_at).to.not.equal(null);
    });

    for(const attested of [true, false]){
        it('claims and announces nothing when another batch archived them first' + (attested ? ', attested' : ''), async function(){
            const { outcome, marker, seen } = await resume(false, attested);
            expect(outcome).to.equal('resumed');
            expect(seen).to.deep.equal({ rewards: [], attestations: [], announced: 0 });
            expect(marker.settled_at, 'the batch is closed all the same').to.not.equal(null);
        });
    }
});
