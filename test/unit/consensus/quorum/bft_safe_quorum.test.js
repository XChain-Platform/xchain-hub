'use strict';

const { expect } = require('chai');
const gateRegistry = require('../../../../src/consensus/gate_registry.js');
const {
    BFT_SAFE_QUORUM_ACTIVATION,
    bftQuorum,
    bftSafeQuorum,
    bftSafeQuorumOrSingle
} = require('../../../../src/lib/bft_quorum.js');
const snapshotLock = require('../../../../src/anchor/reorg_handler/snapshot_lock.js');
const quorumMethods = require('../../../../src/validators/capability_snapshot/quorum.js');
const attestationMembership = require('../../../../src/cross_chain/attest/membership.js');

describe('safe-overlap count quorum', function () {
    it('keeps an honest member in every quorum intersection without losing BFT liveness', function () {
        for (let n = 2; n <= 5000; n++) {
            const f = Math.floor((n - 1) / 3);
            const quorum = bftSafeQuorum(n);
            expect(2 * quorum - n, `overlap at ${n}`).to.be.at.least(f + 1);
            expect(quorum, `liveness at ${n}`).to.be.at.most(n - f);
            expect(quorum, `legacy floor at ${n}`).to.be.at.least(bftQuorum(n));
        }
    });

    it('uses the expected threshold table and caller-selected single-node value', function () {
        const expected = [2, 2, 3, 4, 4, 5, 6, 6, 7, 8, 8, 9, 10, 10];
        expect(Array.from({ length: 14 }, (_, i) => bftSafeQuorum(i + 2))).to.deep.equal(expected);
        expect(bftSafeQuorumOrSingle(0, 0)).to.equal(0);
        expect(bftSafeQuorumOrSingle(1, 1)).to.equal(1);
    });

    it('gates the safe threshold for snapshot-locked reorg rounds', function () {
        const members = new Set(['a', 'b', 'c', 'd', 'e']);
        expect(snapshotLock.snapshotQuorum(members, 0, 'mainnet')).to.equal(3);
        expect(snapshotLock.snapshotQuorum(members, 0, 'testnet')).to.equal(3);
        expect(snapshotLock.snapshotQuorum(members, 0, 'regtest')).to.equal(4);
        expect(BFT_SAFE_QUORUM_ACTIVATION).to.deep.equal({
            mainnet: gateRegistry.UNARMED,
            testnet: gateRegistry.UNARMED,
            regtest: 0
        });
    });

    it('routes cross-chain attestation snapshots through the gated safe threshold', async function () {
        const snapshot = {
            blockIndex: 0,
            count: 5,
            validators: Array.from({ length: 5 }, (_, i) => ({ pubkey: String(i) }))
        };
        const hub = { network: 'regtest' };
        hub.capabilitySnapshot = {
            hub,
            getSnapshot: async () => snapshot,
            getQuorum: quorumMethods.getQuorum
        };
        const engine = { hub };

        const quorum = await attestationMembership.resolveQuorum.call(engine, 'BTC', 'LTC', 0);

        expect(quorum).to.equal(4);
    });
});
