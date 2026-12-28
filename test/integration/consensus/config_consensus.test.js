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

const sinon          = require('sinon');
const { expect }     = require('chai');
const testDb         = require('../../helpers/testDb');
const { signedEnvelope } = require('../../helpers/testPeerNetwork');
const { waitUntil }  = require('../../helpers/waitUntil');
const { VALIDATORS_1, VALIDATORS_4 } = require('../../helpers/fixtures');
const Consensus      = require('../../../src/consensus/pbft');
const { createIntegrationHub, federationOf } = require('../../helpers/integrationHub');

// applyConfig must write through to the real DB (the assertions read the rows
// back), so the shared integration hub is handed a live implementation for it.
function createTestHub(db, validatorAddr, overrides = {}) {
    return createIntegrationHub(db, validatorAddr, {
        identity:    null,
        applyConfig: async function (json) {
            let SHARED_PARAMS = ['GAS_PRICE', 'ACTIVATION_DELAY_BLOCKS', 'EXPIRATION_FEE_PER_DAY'];
            for (let coin in json) {
                if (coin === '') continue;
                for (let network in json[coin]) {
                    for (let module in json[coin][network]) {
                        for (let param of SHARED_PARAMS) {
                            let value = json[coin][network][module][param];
                            if (value !== null && value !== undefined) {
                                await db.setParam(coin, network, module, param, value);
                            }
                        }
                    }
                }
            }
        },
        ...overrides
    });
}

// The PBFT leader for a sequence is set[(seq + view) % N]; a fresh consensus
// starts at seq 0 / view 0, so the first proposal runs at seq 1 and index 0 is
// NOT the leader. Tests that must propose have to speak as this node.
const FIRST_SEQ_LEADER = 1 % VALIDATORS_4.length;
// Two peers that are NOT this node, to inject PREPARE/COMMIT from.
const PEER_IDXS = VALIDATORS_4.map((_, i) => i).filter(i => i !== FIRST_SEQ_LEADER).slice(0, 2);

describe('Integration: Config Consensus (SC-6.x)', function () {

    before(async function () {
        try { await testDb.setup(); } catch (e) {
            console.warn('MariaDB unavailable; skipping config consensus tests');
        }
    });

    after(async function () { await testDb.teardown(); });
    beforeEach(async function () {
        if (!testDb.isAvailable()) return this.skip();
        await testDb.truncateAll();
    });
    afterEach(function () { sinon.restore(); });

    registerPbftConfigTests();
    registerSingleNodeConfigTests();
    registerConsensusTimeoutTests();
    registerConfigRoundTripTests();
});

// SC-6.1: Config update via PBFT (multi-validator)
function registerPbftConfigTests() {
    describe('SC-6.1: PBFT config consensus', function () {
        it('applies config after PREPARE and COMMIT quorum', async function () {
            let db = testDb.getDb();
            let hub = createTestHub(db, VALIDATORS_4[FIRST_SEQ_LEADER].addr,
                federationOf(VALIDATORS_4, FIRST_SEQ_LEADER));

            let consensus = new Consensus(hub);
            consensus.setValidatorSet(VALIDATORS_4);
            await consensus.start();

            let config = { BTC: { mainnet: { fees: { GAS_PRICE: '8333' } } } };

            // Leader proposes (returns a promise)
            let proposePromise = consensus.propose(config);

            await waitUntil(() => consensus.pendingProposals.size > 0, { label: 'the leader proposal round to open' });

            // Get the pending proposal
            let seq = consensus.seq;
            let pending = consensus.pendingProposals.get(seq);
            expect(pending).to.exist;

            // Inject PREPARE from 2 other validators (quorum = 3 for N=4)
            for (let i of PEER_IDXS) {
                hub._peerManager.emit('message', signedEnvelope('PBFT_PREPARE', {
                    seq: seq,
                    configDigest: pending.digest
                }, VALIDATORS_4[i]));
            }

            await waitUntil(() => pending.prepares.size >= 3, { label: 'the PREPARE quorum to be tallied' });

            // Inject COMMIT from 2 other validators
            for (let i of PEER_IDXS) {
                hub._peerManager.emit('message', signedEnvelope('PBFT_COMMIT', {
                    seq: seq,
                    configDigest: pending.digest
                }, VALIDATORS_4[i]));
            }

            let result = await proposePromise;
            expect(result).to.be.true;

            // Verify config persisted in DB
            let stored = await db.getConfig('BTC', 'mainnet', 'fees');
            expect(stored.GAS_PRICE).to.equal('8333');

            // Verify sequence persisted
            let seqRows = await db.doQuery("SELECT value FROM consensus_state WHERE key_name = 'last_seq'");
            expect(seqRows).to.have.lengthOf(1);
            expect(parseInt(seqRows[0].value)).to.equal(seq);

            await consensus.stop();
        });
    });
}

// SC-6.2: Config update without P2P (direct write)
function registerSingleNodeConfigTests() {
    describe('SC-6.2: Single-node config update', function () {
        it('applies config directly when quorum is 0', async function () {
            let db = testDb.getDb();
            let hub = createTestHub(db);

            let consensus = new Consensus(hub);
            consensus.setValidatorSet(VALIDATORS_1);
            await consensus.start();

            let config = { LTC: { testnet: { fees: { GAS_PRICE: '12', ACTIVATION_DELAY_BLOCKS: '3307' } } } };

            let result = await consensus.propose(config);
            expect(result).to.be.true;

            // Verify config persisted
            let stored = await db.getConfig('LTC', 'testnet', 'fees');
            expect(stored.GAS_PRICE).to.equal('12');
            expect(stored.ACTIVATION_DELAY_BLOCKS).to.equal('3307');

            await consensus.stop();
        });
    });
}

// SC-6.3: Config update with consensus timeout
function registerConsensusTimeoutTests() {
    describe('SC-6.3: Consensus timeout', function () {
        it('rejects proposal after PBFT timeout and initiates view change', async function () {
            let db = testDb.getDb();
            let hub = createTestHub(db, VALIDATORS_4[FIRST_SEQ_LEADER].addr,
                federationOf(VALIDATORS_4, FIRST_SEQ_LEADER));

            let consensus = new Consensus(hub);
            consensus.setValidatorSet(VALIDATORS_4);
            consensus.timeout = 500; // Short timeout for testing
            await consensus.start();

            let config = { BTC: { mainnet: { fees: { GAS_PRICE: '9999' } } } };

            try {
                await consensus.propose(config);
                expect.fail('Should have thrown on timeout');
            } catch (e) {
                expect(e.message).to.include('Consensus timeout');
            }

            // Verify config was NOT persisted
            let stored = await db.getConfig('BTC', 'mainnet', 'fees');
            expect(stored.GAS_PRICE).to.be.undefined;

            // Verify view change was broadcast
            let viewChangeCalls = hub._peerManager.broadcast.getCalls()
                .filter(c => c.args[0] === 'PBFT_VIEW_CHANGE');
            expect(viewChangeCalls.length).to.be.greaterThan(0);

            await consensus.stop();
        });
    });
}

// SC-6.4: Config round-trip via getAllConfigs
function registerConfigRoundTripTests() {
    describe('SC-6.4: Config round-trip', function () {
        it('retrieves applied config via getAllConfigs', async function () {
            let db = testDb.getDb();
            let hub = createTestHub(db);

            let consensus = new Consensus(hub);
            consensus.setValidatorSet(VALIDATORS_1);
            await consensus.start();

            // Apply multiple configs
            await consensus.propose({ BTC: { mainnet: { fees: { GAS_PRICE: '8332' } } } });
            await consensus.propose({ LTC: { mainnet: { fees: { GAS_PRICE: '9332' } } } });

            let all = await db.getAllConfigs();

            expect(all.BTC).to.exist;
            expect(all.BTC.mainnet.fees.GAS_PRICE).to.equal('8332');
            expect(all.LTC.mainnet.fees.GAS_PRICE).to.equal('9332');

            await consensus.stop();
        });
    });
}
