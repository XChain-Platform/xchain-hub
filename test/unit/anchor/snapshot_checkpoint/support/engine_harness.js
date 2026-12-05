'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// The SnapshotCheckpointEngine test harness: a fake db, indexer, identity and peer manager
// around one engine, shared by the engine suites.

const { expect } = require('chai');
const sinon = require('sinon');
const SnapshotCheckpointEngine = require(
    '../../../../../src/anchor/snapshot_checkpoint/engine.js');

const key = character => character.repeat(64);
const hash = character => character.repeat(64);

function block(blockIndex, overrides = {}) {
    return Object.assign({
        block_index: blockIndex,
        block_hash: hash('a'),
        state_root: hash('b'),
        state_root_version: 1,
    }, overrides);
}

function checkpoint(network, blockIndex, overrides = {}) {
    return Object.assign({
        chain: 'BTC',
        network,
        block_index: blockIndex,
        block_hash: hash('a'),
        state_root: hash('b'),
        state_root_version: 1,
        validator_signatures: '[]',
    }, overrides);
}

function harness(options = {}) {
    const network = options.network || 'regtest';
    const pubkey = options.pubkey || key('1');
    const due = (options.due || [106]).slice();
    const rows = new Map();
    const invalidatedRows = [];
    const validators = options.validators || [{ pubkey }];
    let tip = options.tip === undefined ? 1000 : options.tip;
    let committedHeight = options.committedHeight === undefined ? tip : options.committedHeight;
    let chainHeight = options.chainHeight === undefined ? tip : options.chainHeight;
    let indexerBlock = options.block || null;
    let chainId = options.chainId || hash('1');

    for (const cp of options.stored || []) {
        rows.set([cp.chain, cp.network, cp.block_index].join('|'), cp);
    }
    const db = {
        listUncheckpointedSnapshotBlocks: sinon.spy(async () => due
            .filter(snapshotBlock => !rows.has(['BTC', network, snapshotBlock - 6].join('|')))
            .map(snapshotBlock => ({ snapshot_block: snapshotBlock }))),
        getSnapshotCheckpoint: sinon.spy(async (chain, cpNetwork, blockIndex) =>
            rows.get([chain, cpNetwork, blockIndex].join('|')) || null),
        getChainId: sinon.spy(async () => chainId),
        setChainId: sinon.spy(async (chain, cpNetwork, value) => { chainId = value; }),
        listActiveSnapshotCheckpoints: sinon.spy(async (chain, cpNetwork, scan = {}) =>
            [...rows.values()].filter(row => row.chain === chain && row.network === cpNetwork)
                .filter(row => !Number.isSafeInteger(scan.minBlockIndex) ||
                    row.block_index >= scan.minBlockIndex)
                .filter(row => !Number.isSafeInteger(scan.maxBlockIndex) ||
                    row.block_index <= scan.maxBlockIndex)
                .filter(row => !Number.isSafeInteger(scan.beforeBlockIndex) ||
                    row.block_index < scan.beforeBlockIndex)
                .sort((left, right) => right.block_index - left.block_index)
                .slice(0, scan.limit || 100)),
        invalidateSnapshotCheckpoint: sinon.spy(async (chain, cpNetwork, blockIndex, blockHash) => {
            const rowKey = [chain, cpNetwork, blockIndex].join('|');
            const row = rows.get(rowKey);
            if (!row || row.block_hash !== blockHash) return false;
            rows.delete(rowKey);
            invalidatedRows.push(Object.assign({}, row, { invalidated_at: new Date() }));
            return true;
        }),
        insertSnapshotCheckpoint: sinon.spy(async cp => {
            const rowKey = [cp.chain, cp.network, cp.block_index].join('|');
            if (rows.has(rowKey)) return false;
            rows.set(rowKey, Object.assign({}, cp));
            return true;
        }),
        insertStateCheckpoint: sinon.spy(async () => true),
    };
    const peerManager = { broadcast: sinon.spy() };
    const identity = {
        getPubkeyHex: sinon.stub().returns(pubkey),
        sign: sinon.stub().returns('f'.repeat(128)),
    };
    const source = {
        db,
        peerManager,
        identity,
        network,
        confirmations: options.confirmations === undefined ? 6 : options.confirmations,
        pollMs: options.pollMs === undefined ? 60000 : options.pollMs,
        resolveSnapshotBlock: sinon.spy(async () => tip),
        resolveSnapshotCheckpointHeights: sinon.spy(async () => ({
            committedHeight,
            chainHeight,
        })),
        resolveCapabilityValidators: sinon.spy(async () => validators),
        indexerCall: sinon.spy(async (chain, method, params) => {
            expect(chain).to.equal('BTC');
            expect(method).to.equal('getblockhashes');
            if (typeof options.indexerCall === 'function')
                return options.indexerCall(params.block_index);
            const answer = params.block_index === 1
                ? block(1, { block_hash: options.indexerChainId || chainId })
                : indexerBlock && indexerBlock.block_index === params.block_index
                    ? indexerBlock
                    : block(params.block_index);
            return Object.assign({}, answer);
        }),
    };
    const engine = new SnapshotCheckpointEngine(source);
    return {
        engine,
        source,
        db,
        rows,
        invalidatedRows,
        identity,
        peerManager,
        setTip(value) {
            tip = value;
            committedHeight = value;
            chainHeight = value;
        },
        setHeights(committed, chain) {
            committedHeight = committed;
            chainHeight = chain;
        },
        setBlock(value) { indexerBlock = value; },
    };
}

module.exports = { key, hash, block, checkpoint, harness };
