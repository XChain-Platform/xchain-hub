'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// The BTC chain identity (the hash of block 1, else of the network's consensus first block,
// on the chain this hub's BTC indexer follows) learned from that indexer directly. The indexer
// pushes the same value with its chain tip, but only to one hub; every other hub never
// stored it, so every capability set it wrote carried btc_chain_id NULL, the uncheckpointed-
// snapshot scan (which joins on the id) found nothing due, and the hub never led its own
// checkpoint slots. Reading it here gives every hub with a BTC indexer the id the pushed hub has.

const nodeUtil = require('node:util');
const coins = require('../../coins');
const { getLogger } = require('../../observability');

const logger = getLogger();
const HEX_64 = /^[0-9a-f]{64}$/;
// Block 1 only changes when a regtest chain is re-genesised, so a minute between reads
// keeps a stuck or absent indexer to one call a minute however often the engine ticks.
const REREAD_MS = 60000;

// A getblockhashes read yields the lowercased hash, ABSENT when the indexer names the
// height as not indexed, or null on any fault or a reply for another block or chain.
const ABSENT = 'absent';
const NOT_INDEXED = /^block not indexed\b/;
// The most getblockhashes reads one identity read makes: block 1, then the block below
// the consensus first block and the first block itself. Reconcile budgets against it.
const CHAIN_IDENTITY_READS = 3;

function blockHashFromReply(engine, block, height) {
    if (!block || typeof block !== 'object') return null;
    if (typeof block.error === 'string') return NOT_INDEXED.test(block.error) ? ABSENT : null;
    if (Number(block.block_index) !== height) return null;
    if (block.coin && String(block.coin).toUpperCase() !== 'BTC') return null;
    if (block.network && block.network !== engine.network) return null;
    const hash = typeof block.block_hash === 'string' ? block.block_hash.toLowerCase() : '';
    return HEX_64.test(hash) ? hash : null;
}

async function readBlockHash(engine, height) {
    try {
        const block = await engine.indexerCall('getblockhashes', { block_index: height });
        return blockHashFromReply(engine, block, height);
    } catch (_) {
        return null;
    }
}

// The bundled consensus height BTC indexing starts at on this network, the block the
// decoder begins at and the indexer takes its own pushed identity from. Null when the
// network is unknown or the chain starts at genesis, as regtest does.
function consensusFirstBlock(network) {
    let first;
    try {
        first = coins.consensusSubset('BTC', network).firstBlock;
    } catch (_) {
        return null;
    }
    return Number.isSafeInteger(first) && first > 1 ? first : null;
}

// The consensus first block's hash, accepted only when the block below it is not indexed,
// so the identity rests on consensus alone, never on gaps in this indexer. An indexer that
// starts lower or higher, an empty one, or any fault yields null and nothing is stored.
async function readFirstBlockChainId(engine) {
    const first = consensusFirstBlock(engine.network);
    if (first === null) return null;
    if (await readBlockHash(engine, first - 1) !== ABSENT) return null;
    const hash = await readBlockHash(engine, first);
    return hash === ABSENT ? null : hash;
}

// Block 1's hash, or the consensus first block's when block 1 is not indexed (public
// chains start above genesis); block 1 stays first so a genesis-start chain keeps its
// identity. Null on any fault or on a reply for another block, coin or network.
async function readIndexerChainId(engine) {
    const hash = await readBlockHash(engine, 1);
    if (hash !== ABSENT) return hash;
    return readFirstBlockChainId(engine);
}

// A regtest chain re-genesised under the same network name leaves the dead chain's rows
// behind; drop them before storing the new id, exactly as pushchaintip does on the hub
// the indexer pushes to (src/api/rpc/feed.js). Testnet and mainnet never purge.
async function purgeDeadChainRows(db, network) {
    if (typeof db.deleteCrossChainMatchesByNetwork === 'function')
        await db.deleteCrossChainMatchesByNetwork(network);
    if (typeof db.deleteCrossChainCallsByNetwork === 'function')
        await db.deleteCrossChainCallsByNetwork(network);
    if (typeof db.deleteAllCapabilitySnapshots === 'function')
        await db.deleteAllCapabilitySnapshots();
    if (typeof db.deleteSnapshotCheckpointsByChainAndNetwork === 'function')
        await db.deleteSnapshotCheckpointsByChainAndNetwork('BTC', network);
}

// Regtest only, as on the pushed hub: a set written before the id was known is this
// chain's, and left NULL its snapshot would never be checkpointed. Only the newest NULL
// set is stamped, so a hub with a long backlog leads its current slot instead of clearing
// old slots oldest first; a db without the newest-only method stamps every NULL set.
async function stampNewestNullSnapshot(db, chainId) {
    if (typeof db.stampNewestNullCapabilitySnapshotChainId === 'function')
        return db.stampNewestNullCapabilitySnapshotChainId(chainId);
    if (typeof db.stampNullCapabilitySnapshotChainId === 'function')
        return db.stampNullCapabilitySnapshotChainId(chainId);
}

async function adoptChainId(engine, stored, resolved) {
    const db = engine.db;
    const regtest = engine.network === 'regtest';
    if (resolved !== stored) {
        if (stored && regtest) await purgeDeadChainRows(db, engine.network);
        await db.setChainId('BTC', engine.network, resolved);
        logger.info('SnapshotCheckpointEngine: BTC/' + engine.network + ' chain id ' +
            resolved.slice(0, 12) + ' read from the BTC indexer' +
            (stored ? ' (was ' + stored.slice(0, 12) + ')' : ''));
    }
    if (regtest && engine.chainIdBackfill !== resolved) {
        await stampNewestNullSnapshot(db, resolved);
        engine.chainIdBackfill = resolved;
    }
}

// Resolves the id used on cross-chain rows and snapshot envelopes. A pushed tip is the
// first source for compatibility with existing hubs; followers that receive no tip use
// the standalone chain id learned from their own BTC indexer.
async function resolveBtcChainId(db, network) {
    if (!db) return null;
    if (typeof db.getChainTip === 'function') {
        try {
            const tip = await db.getChainTip('bitcoin', network);
            if (tip && tip.chainId) return tip.chainId;
        } catch (_) { /* the standalone id can still be readable */ }
    }
    if (typeof db.getChainId === 'function') {
        try {
            return (await db.getChainId('bitcoin', network)) || null;
        } catch (_) { /* an unreadable identity remains unknown */ }
    }
    return null;
}

// Stores the indexer's id when it is new or changed and returns the id now in force (the
// stored one when the read fails or is not due yet). Never throws: an unknown id only
// leaves the scan as it was. A db without the id methods is left alone.
async function learnBtcChainId(engine) {
    const db = engine && engine.db;
    if (!db || typeof db.getChainId !== 'function' || typeof db.setChainId !== 'function')
        return null;
    try {
        const stored = await db.getChainId('BTC', engine.network);
        const now = Date.now();
        if (engine.chainIdReadAt !== undefined && now - engine.chainIdReadAt < REREAD_MS) {
            if (stored) engine.btcChainId = stored;
            return stored || engine.btcChainId || null;
        }
        engine.chainIdReadAt = now;
        const resolved = await readIndexerChainId(engine);
        if (!resolved) {
            if (stored) engine.btcChainId = stored;
            return stored || engine.btcChainId || null;
        }
        await adoptChainId(engine, stored, resolved);
        engine.btcChainId = resolved;
        engine.reconcileIdentityActual = resolved;
        engine.reconcileIdentityReady = true;
        return resolved;
    } catch (error) {
        logger.warn(nodeUtil.format(
            'SnapshotCheckpointEngine: could not store the BTC chain id:', error && error.message));
        return null;
    }
}

module.exports = {
    learnBtcChainId, readIndexerChainId, resolveBtcChainId, REREAD_MS, CHAIN_IDENTITY_READS,
};
