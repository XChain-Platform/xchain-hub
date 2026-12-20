'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('crypto');
const { expect } = require('chai');
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher.js');
const canonicalForms = require('../../../../../../src/anchor/publisher/canonical_forms.js');
const checkpointForms = require('../../../../../../src/anchor/checkpoint_engine/canonical_forms.js');
const { archiveRootCommitment } = require('../../../../../../src/anchor/publisher/archive/root/row_root.js');
const { foldArchiveSuffix } = require('../../../../../../src/anchor/publisher/fold/wrapper_canonical.js');
const { ANCHOR_BUNDLE_MAX_BYTES } = require('../../../../../../src/anchor/publisher/constants.js');

const KINDS = ['matches', 'calls', 'rewards', 'bridge_transfers', 'policy_snapshots',
    'state_checkpoints', 'price_snapshots', 'price_tombstones', 'list_snapshots',
    'capability_snapshots'];

function sha(bytes){ return crypto.createHash('sha256').update(bytes).digest(); }
function leaf(bytes){ return sha(Buffer.concat([Buffer.from([0]), bytes])); }
function node(left, right){ return sha(Buffer.concat([Buffer.from([1]), left, right])); }
const empty = sha(Buffer.concat([Buffer.from([2]), Buffer.from('XCHAIN_EMPTY_LEAF')]));
function join(fields){ return Buffer.from(fields.map(String).join('\0')); }
function helpers(){
    return {
        archiveRowLeaves(body){
            const leaves = [];
            for(const kind of KINDS)
                for(const row of (body[kind] || []))
                    leaves.push(leaf(join(['XCAROW', '1', kind, JSON.stringify(row)])));
            return leaves;
        },
        fixedMerkleRoot(leaves){
            let layer = leaves.slice();
            let width = 1;
            while(width < layer.length) width *= 2;
            while(layer.length < width) layer.push(empty);
            while(layer.length > 1){
                const next = [];
                for(let index = 0; index < layer.length; index += 2)
                    next.push(node(layer[index], layer[index + 1]));
                layer = next;
            }
            return layer[0];
        }
    };
}

function hex(length, value = 'a'){ return value.repeat(length); }
function signatures(count){
    return Array.from({ length: count }, (_, index) => ({
        pubkey: hex(64, String(index % 10)), sig: hex(128, String(index % 10))
    }));
}
function section(chain, signerCount){
    return {
        chain, network: 'mainnet', block_index: 9625000,
        block_hash: hex(64), ledger_hash: hex(64), actions_hash: hex(64), contract_hash: hex(64),
        checkpoint_seq: 962500, snapshot_block: 981600,
        state_root: hex(64), state_root_version: 1,
        block_merkle_root: hex(64), block_merkle_version: 1,
        validator_signatures: JSON.stringify(signatures(signerCount))
    };
}

describe('StateAnchorPublisher row-root wire', function () {
    it('commits every archive row in the frozen kind and array order', function () {
        const body = {
            v: 1, network: 'regtest', batch_seq: 7,
            matches: [{ match_id: 'm1' }, { match_id: 'm2' }],
            rewards: [{ reward_type: 'anchor_bundle' }],
            capability_snapshots: [{ signing_pubkey: '11' }]
        };
        const commitment = archiveRootCommitment(body, helpers());
        expect(commitment.rowCount).to.equal(4);
        expect(commitment.matchCount).to.equal(2);
        expect(commitment.rowRoot).to.match(/^[0-9a-f]{64}$/);
        const reordered = Object.assign({}, body, { matches: body.matches.slice().reverse() });
        expect(archiveRootCommitment(reordered, helpers()).rowRoot).not.to.equal(commitment.rowRoot);
    });

    it('uses the disjoint root suffix and equivocation round marker', function () {
        const root = hex(64, 'b');
        expect(foldArchiveSuffix({ ARCHIVE_COUNT: 2, MATCH_BATCH_SEQ: 7,
            ROW_COUNT: 4, MATCH_COUNT: 2, ROW_ROOT: root }))
            .to.equal('|XCAROOT1|7|4|2|' + root);
        const checkpoint = Object.assign(section('BTC', 1), {
            checkpoint_seq: 9, snapshot_block: 1
        });
        expect(canonicalForms.rootArchiveRoundId(checkpoint, 7))
            .to.equal(checkpointForms.archiveRoundId(checkpoint, 7) + '|R');
    });

    it('keeps five- and eight-signer root bundles inside the action budget', function () {
        const publisher = new StateAnchorPublisher({ db: {}, p2pConfig: { DOGE_ADDRESS: 'Droot' } });
        const sizes = [];
        for(const count of [5, 8]){
            const archive = {
                form: 2, wrapperSectionIndex: 0, batchSeq: 42,
                rowCount: 10000, matchCount: 1000, rowRoot: hex(64, 'b'),
                signatures: signatures(count)
            };
            const payload = publisher.buildV3Payload(null,
                ['BTC', 'LTC', 'ZEC'].map(chain => section(chain, count)),
                archive, hex(64), signatures(count));
            expect(payload).to.include('|2|0|42|10000|1000|' + hex(64, 'b') + '|');
            sizes.push(Buffer.byteLength(payload, 'utf8'));
        }
        expect(sizes).to.deep.equal([5321, 7649]);
        expect(sizes[1]).to.be.at.most(ANCHOR_BUNDLE_MAX_BYTES);
    });
});
