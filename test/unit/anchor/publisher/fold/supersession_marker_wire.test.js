'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const StateAnchorPublisher = require('../../../../../src/anchor/publisher');
const ar = require('../../../../../src/consensus/gates/anchor_reward_gate.js');
const { SUPERSESSION_MARKER, armGate } = require('../../../../helpers/armed_gates.js');
const bundle = require('../../../../../src/anchor/publisher/bundle.js');

const SECTION = { chain: 'BTC', network: 'regtest', block_index: 90, checkpoint_seq: 9, snapshot_block: 100 };

function publisher(){
    return new StateAnchorPublisher({ db: {}, p2pConfig: { DOGE_ADDRESS: 'Dpub1' } });
}

// A DOGE indexer whose unfiltered answer is always an archive head, so every lookup
// falls through to the version filtered reads that `asked` records.
async function versionsAsked(lookup){
    const pub = publisher();
    const asked = [];
    pub.indexers = { DOGE: { url: 'http://doge-indexer' } };
    pub.indexerCall = async (coin, method, params) => {
        asked.push(params.version === undefined ? null : params.version);
        return params.version === undefined ? { exists: true, version: 1, txid: 'ab'.repeat(32), status: 'valid' }
            : { exists: false };
    };
    await lookup(pub);
    return asked;
}

function rewardTuple(over){
    return publisher().federatedRewardTuple(Object.assign({
        chain: 'BTC', network: 'regtest', reward_type: 'anchor_bundle', round_reference: 42, snapshot_block: 42,
        publisher: 'aa'.repeat(32), doge_anchor_txid: 'bb'.repeat(32), anchor_version: 4, block_index: 42,
        checkpoint_seq: 7, attest_sigs: [{ pubkey: 'cc'.repeat(32), sig: 'dd'.repeat(64) }], sig_pubkey: 'ee'.repeat(32)
    }, over));
}

async function drained(version){
    const pub = publisher();
    pub.dogeConfirmations = 6;
    pub.db = { getStateCheckpointByChain: async () => [{ chain: 'BTC' }] };
    pub.verifyAnchorOnChain = async () => 'verified';
    pub.indexerCall = async () => ({ exists: true, truncated: false, anchors: [{ version, status: 'valid',
        checkpoint_network: 'regtest', publisher: 'cd'.repeat(32), snapshot_block: 100, action_index: 0, confirmations: 10 }] });
    const written = [];
    pub.recordRewardAttestation = async (...a) => { written.push(a[7]); };
    pub._deferredRewardAttest.set('k', { chain: 'BTC', network: 'regtest', blockIndex: 494, checkpointSeq: 7,
        txid: 'ab'.repeat(32), anchorVersion: version, rewardType: 'anchor_bundle', roundReference: 100,
        snapshotBlock: 100, publisher: 'cd'.repeat(32), attestSigs: [], at: Date.now() });
    await pub.runRewardAttestDrain();
    return written.length;
}

describe('ANCHOR supersession marker gate', function(){
    afterEach(() => sinon.restore());

    it('looks an existing anchor up under version 4 only from the gate at the bundle header', async function(){
        const older = Object.assign({}, SECTION, { chain: 'LTC', snapshot_block: 40 });
        const single = pub => pub.findExistingCheckpointAnchor(SECTION);
        const bundled = pub => pub.findExistingBundle([older, SECTION]);
        expect(await versionsAsked(single)).to.deep.equal([null, 0]);
        expect(await versionsAsked(bundled)).to.deep.equal([null, 0]);
        armGate(sinon, SUPERSESSION_MARKER, 100);
        expect(await versionsAsked(single)).to.deep.equal([null, 0, 4]);
        expect(await versionsAsked(bundled)).to.deep.equal([null, 0, 4]);
        expect(await versionsAsked(pub => pub.findExistingBundle([older]))).to.deep.equal([null, 0]);
    });

    it('takes a version 4 reward tuple only from the gate at its snapshot block', function(){
        sinon.stub(ar, 'isAnchorRewardDeriveActive').returns(true);
        expect(rewardTuple()).to.equal(null);
        armGate(sinon, SUPERSESSION_MARKER, 42);
        expect(rewardTuple()).to.include({ rewardType: 'anchor_bundle', version: 4 });
        expect(rewardTuple({ snapshot_block: 41, round_reference: 41 })).to.equal(null);
        expect(rewardTuple({ reward_type: 'anchor_archive' })).to.equal(null);
    });

    it('drains a version 4 bundle reward only from the gate at its snapshot block', async function(){
        expect(await drained(0)).to.equal(1);
        expect(await drained(4)).to.equal(0);
        armGate(sinon, SUPERSESSION_MARKER, 100);
        expect(await drained(4)).to.equal(1);
    });

    it('carries a marker only as a complete pair at an armed height', function(){
        const row = { network: 'regtest', snapshot_block: 100, supersedes_from: 90, rules_digest: 'c'.repeat(64) };
        expect(bundle.hasSupersessionMarker([row])).to.equal(false);
        armGate(sinon, SUPERSESSION_MARKER, 100);
        expect(bundle.hasSupersessionMarker([row])).to.equal(true);
        expect(bundle.hasSupersessionMarker([Object.assign({}, row, { rules_digest: null })])).to.equal(false);
        expect(bundle.hasSupersessionMarker([Object.assign({}, row, { supersedes_from: null })])).to.equal(false);
        expect(bundle.hasSupersessionMarker([Object.assign({}, row, { snapshot_block: 99 })])).to.equal(false);
    });
});

describe('ANCHOR supersession marker wire', function(){
    it('commits the signed supersession pair in a v4 section', function(){
        const row = {
            chain: 'BTC', network: 'regtest', block_index: 500,
            block_hash: '1'.repeat(64), ledger_hash: '2'.repeat(64),
            actions_hash: '3'.repeat(64), contract_hash: '4'.repeat(64),
            checkpoint_seq: 120, snapshot_block: 120,
            state_root: 'a'.repeat(64), state_root_version: 2,
            block_merkle_root: 'b'.repeat(64), block_merkle_version: 1,
            supersedes_from: 450, rules_digest: 'c'.repeat(64),
            validator_signatures: JSON.stringify([{ pubkey: 'd'.repeat(64), sig: 'e'.repeat(128) }]),
        };
        const payload = bundle.buildV4Payload.call({ parseSigs: JSON.parse },
            [row], 'f'.repeat(64), [{ pubkey: '9'.repeat(64), sig: '8'.repeat(128) }]);
        const fields = payload.split('|');
        expect(fields[1]).to.equal('4');
        expect(fields[17]).to.equal('450');
        expect(fields[18]).to.equal('c'.repeat(64));
        expect(fields[19]).to.equal('1');
    });

    it('does not query markers while the network gate is unarmed', async function(){
        const rows = [{ chain: 'BTC', network: 'mainnet', checkpoint_seq: 7 }];
        const ctx = {
            network: 'mainnet', checkpointIntervalBlocks: 1, anchorEveryNCheckpoints: 1,
            db: {
                findAnchorEligibleUnanchoredCheckpointsByNetwork: async () => rows,
                findUnanchoredSupersessionMarkersByNetwork: async () => {
                    throw new Error('marker query must stay dark');
                }
            }
        };
        const selected = await bundle.findAnchorEligibleSections.call(ctx);
        expect(selected).to.equal(rows);
    });
});
