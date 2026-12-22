'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const Consensus = require('../../../../../src/consensus/pbft.js');
const gateRegistry = require('../../../../../src/consensus/gate_registry.js');

function makeConsensus(network) {
    const hub = {
        network,
        db: {},
        getPeerManager: () => ({ validatorAddr: 'self' }),
        applyConfig: sinon.stub().resolves()
    };
    const consensus = new Consensus(hub);
    sinon.stub(consensus, 'quorumMet').returns(true);
    sinon.stub(consensus, 'saveSeq').resolves();
    return { consensus, hub };
}

function proposal(seq, height, reject) {
    return {
        config: { value: seq },
        btcBlockHeight: height,
        prepares: new Set(),
        commits: new Set(['a']),
        quorum: 1,
        applied: false,
        resolved: false,
        reject
    };
}

function registerGateAndLateRoundTests() {
    it('registers a dark fleet gate that is active from regtest genesis', function () {
        const row = gateRegistry.get('consensus/pbft/votes.ORDERED_CONFIG_APPLY_ACTIVATION');
        expect(row).to.deep.equal({
            mainnet: gateRegistry.UNARMED,
            testnet: gateRegistry.UNARMED,
            regtest: 0
        });
    });

    it('still applies a late committed round after activation and persists its seq forward-only', async function () {
        const { consensus, hub } = makeConsensus('regtest');
        let resolved = false;
        consensus.lastAppliedSeq = 1130;
        const late = proposal(1129, 0, () => {});
        late.resolve = () => { resolved = true; };
        consensus.pendingProposals.set(1129, late);

        consensus.checkCommitQuorum(1129);
        await settle();

        expect(hub.applyConfig.calledOnce).to.equal(true);
        expect(consensus.saveSeq.calledOnceWithExactly(1129, true)).to.equal(true);
        expect(consensus.lastAppliedSeq).to.equal(1130);
        expect(resolved).to.equal(true);
        expect(consensus.pendingProposals.has(1129)).to.equal(false);
    });
}

const settle = () => new Promise(resolve => setImmediate(resolve));

// One hub with an in-memory configs map and a last_seq row that honours the
// forward-only write the way the MariaDB statement does.
function storeHub(network) {
    const configs = {};
    const disk = {};
    const hub = {
        network,
        db: {},
        getPeerManager: () => ({ validatorAddr: 'self' }),
        applyConfig: async (config) => { Object.assign(configs, config); }
    };
    const consensus = new Consensus(hub);
    sinon.stub(consensus, 'quorumMet').returns(true);
    consensus.db.setConsensusState = async (key, value) => { disk[key] = Number(value); };
    consensus.db.advanceConsensusSeq = async (key, seq) => {
        if (!(disk[key] >= seq)) disk[key] = seq;
    };
    for (const [seq, key] of [[10, 'keyA'], [11, 'keyB']]) {
        consensus.pendingProposals.set(seq, Object.assign(proposal(seq, 0), { config: { [key]: 'from' + seq } }));
    }
    return { consensus, configs, disk };
}

async function commitInOrder(node, order) {
    for (const seq of order) {
        node.consensus.checkCommitQuorum(seq);
        await settle();
    }
}

function registerTwoHubTests() {
    it('converges two hubs that commit disjoint-key rounds in opposite orders after activation', async function () {
        const x = storeHub('regtest');
        const y = storeHub('regtest');

        await commitInOrder(x, [11, 10]);
        await commitInOrder(y, [10, 11]);

        expect(x.configs).to.deep.equal({ keyA: 'from10', keyB: 'from11' });
        expect(y.configs).to.deep.equal(x.configs);
        expect(x.disk.last_seq).to.equal(11);
        expect(y.disk.last_seq).to.equal(11);
        expect(x.consensus.lastAppliedSeq).to.equal(11);
    });

    it('lets a late lower round lower the stored last_seq below activation', async function () {
        const x = storeHub('testnet');
        x.consensus.pendingProposals.forEach(p => { p.btcBlockHeight = 1; });

        await commitInOrder(x, [11, 10]);

        expect(x.configs).to.deep.equal({ keyA: 'from10', keyB: 'from11' });
        expect(x.disk.last_seq).to.equal(10);
        expect(x.consensus.lastAppliedSeq).to.equal(11);
    });
}

function registerPersistenceTests() {
    it('preserves legacy out-of-order apply behavior below activation', async function () {
        const { consensus, hub } = makeConsensus('testnet');
        consensus.lastAppliedSeq = 1130;
        consensus.pendingProposals.set(1129, proposal(1129, 1));

        consensus.checkCommitQuorum(1129);
        await Promise.resolve();
        await Promise.resolve();

        expect(hub.applyConfig.calledOnce).to.equal(true);
        expect(consensus.saveSeq.calledOnceWithExactly(1129, false)).to.equal(true);
    });

    it('routes activated sequence persistence through the forward-only DB method', async function () {
        const { consensus } = makeConsensus('regtest');
        consensus.saveSeq.restore();
        consensus.db.advanceConsensusSeq = sinon.stub().resolves();
        consensus.db.setConsensusState = sinon.stub().resolves();

        await consensus.saveSeq(1130, true);

        expect(consensus.db.advanceConsensusSeq.calledOnceWithExactly('last_seq', 1130)).to.equal(true);
        expect(consensus.db.setConsensusState.called).to.equal(false);
    });
}

describe('ordered PBFT config apply activation', function () {
    afterEach(() => sinon.restore());
    registerGateAndLateRoundTests();
    registerTwoHubTests();
    registerPersistenceTests();
});
