'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const methods = require('../../../../src/db/anchor_root.js');

function ids(count) {
    const rows = Array.from({ length: count }, (_, i) => ({
        match_id: 'm' + i, status: 'finalized', call_id: 'c' + i, phase: 'dispatch',
        reward_type: 'anchor_bundle', round_number: i, validator_pubkey: 'a'.repeat(64),
        has_qualifier: 0, transfer_id: 'b' + i, snapshot_id: 's' + i,
        chain: 'BTC', network: 'regtest', checkpoint_seq: i,
        coin_pair: 'BTC-USD-' + i, batch_block_time: 1, proof_sha: 'f'.repeat(64),
        reference_block: 1, source_action_index: i
    }));
    return { matches: rows, calls: rows, rewards: rows, bridges: rows, policies: rows,
        checkpoints: rows, prices: rows, tombstones: rows, lists: rows };
}

function columnTypes() {
    const legacy = 'CHARACTER SET utf8mb3 COLLATE utf8mb3_general_ci';
    const current = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci';
    return {
        'cross_chain_matches.match_id': legacy, 'cross_chain_matches.status': legacy,
        'cross_chain_calls.call_id': legacy, 'cross_chain_calls.phase': legacy,
        'cross_chain_calls.status': legacy,
        'validator_rewards.reward_type': current, 'validator_rewards.validator_pubkey': current,
        'bridge_transfers.transfer_id': legacy, 'bridge_transfers.status': legacy,
        'policy_snapshots.snapshot_id': legacy,
        'state_checkpoints.chain': legacy, 'state_checkpoints.network': legacy,
        'price_snapshots.coin_pair': current, 'price_snapshots.status': current,
        'price_snapshots.consensus_proof': current,
        'archive_price_tombstones.coin_pair': legacy, 'list_snapshots.snapshot_id': legacy
    };
}

describe('anchor root bulk backfill', function () {
    for(const count of [2, 7000]) {
        it('uses one statement per table for ' + count + ' rows', async function () {
            const query = sinon.stub().resolves();
            const db = {
                getAnchorRootBulkColumnTypes: sinon.stub().resolves(columnTypes()),
                withTransaction: work => work({ query })
            };
            await methods.updateAnchorRootBatchRows.call(db, 18, 'f'.repeat(64), ids(count));
            expect(query.callCount).to.equal(9);
            for(const call of query.getCalls())
                expect(call.args[0]).to.include('JSON_TABLE');
        });
    }
});
