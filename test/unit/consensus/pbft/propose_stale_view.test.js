'use strict';
const sinon = require('sinon');
const { expect } = require('chai');
const Consensus = require('../../../../src/consensus/pbft');
const gateRegistry = require('../../../../src/consensus/gate_registry');
const { createMockHub } = require('../../../helpers/mockHub');
const { VALIDATORS_4, makeFederationSnapshot } = require('../../../helpers/fixtures');
const BLOCK = 800000;
const GATE = 'consensus/pbft/propose.NEW_PROPOSAL_VIEW_RESET_ACTIVATION';

describe('propose after a view change', function () {
    async function proposalAttempts(network) {
        const hub = createMockHub({ network });
        const peers = hub.getPeerManager();
        const c = new Consensus(hub);
        c.setValidatorSet(VALIDATORS_4);
        const snapshot = makeFederationSnapshot(VALIDATORS_4, BLOCK);
        hub.capabilitySnapshot = { getActiveValidatorSnapshot: sinon.stub().resolves(snapshot),
            getActiveWeightSnapshot: sinon.stub().resolves(snapshot), getQuorum: sinon.stub().returns(3) };
        hub.resolveBtcLatestBlock.resolves(BLOCK);
        c.lastAppliedSeq = 5; c.seq = 5; c.view = 1;
        const out = [];
        for (const v of VALIDATORS_4) {
            peers.validatorAddr = v.addr;
            hub.getIdentity = () => ({ getPubkeyHex: () => v.pubkey, sign: () => 'sig' });
            c.seq = 5; c.view = 1; peers.broadcast.resetHistory();
            c.propose({ z: 1 }).catch(e => e.message);
            await new Promise(r => setTimeout(r, 30));
            const pp = peers.broadcast.getCalls().find(k => k.args[0] === 'PBFT_PRE_PREPARE');
            out.push(v.addr + ' -> ' + (pp ? 'PRE_PREPARE seq ' + pp.args[1].seq + ' view ' + pp.args[1].view : 'no PRE_PREPARE'));
            for (const prop of c.pendingProposals.values()) clearTimeout(prop.timer);
            c.pendingProposals.clear();
        }
        await c.stop();
        return out;
    }

    it('elects a mainnet proposal at reset view zero instead of the stale prior view', async function () {
        expect(await proposalAttempts('mainnet')).to.deep.equal([
            VALIDATORS_4[0].addr + ' -> no PRE_PREPARE',
            VALIDATORS_4[1].addr + ' -> no PRE_PREPARE',
            VALIDATORS_4[2].addr + ' -> PRE_PREPARE seq 6 view 0',
            VALIDATORS_4[3].addr + ' -> no PRE_PREPARE'
        ]);
    });

    it('retains stale-view election while the reset rule is unarmed on testnet', async function () {
        expect(await proposalAttempts('testnet')).to.deep.equal([
            VALIDATORS_4[0].addr + ' -> no PRE_PREPARE',
            VALIDATORS_4[1].addr + ' -> no PRE_PREPARE',
            VALIDATORS_4[2].addr + ' -> no PRE_PREPARE',
            VALIDATORS_4[3].addr + ' -> PRE_PREPARE seq 6 view 0'
        ]);
    });

    it('ships the reset rule armed on mainnet and regtest but unarmed on testnet', function () {
        expect(gateRegistry.get(GATE)).to.deep.equal({
            mainnet: 0,
            testnet: gateRegistry.UNARMED,
            regtest: 0
        });
        expect(gateRegistry.activeAt(GATE, 'mainnet', 'BTC', 0, null)).to.equal(true);
        expect(gateRegistry.activeAt(GATE, 'regtest', 'BTC', 0, null)).to.equal(true);
        expect(gateRegistry.activeAt(GATE, 'testnet', 'BTC', 0, null)).to.equal(false);
    });
});
