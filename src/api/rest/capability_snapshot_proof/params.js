/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************/

'use strict';

const BAD_PARAMS = Object.freeze({ error: 'BAD_PARAMS' });
const DECIMAL_INTEGER = /^[0-9]+$/;
const PUBKEY = /^[0-9a-fA-F]{64}$/;

function hasCapability(configuredCapabilities, capability) {
    if (Array.isArray(configuredCapabilities)) return configuredCapabilities.includes(capability);
    if (configuredCapabilities instanceof Set) return configuredCapabilities.has(capability);
    return false;
}

function parseSnapshotBlock(value) {
    if (typeof value !== 'string' || !DECIMAL_INTEGER.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
}

function parsePubkeys(query) {
    if (!Object.prototype.hasOwnProperty.call(query, 'pubkeys')) return null;
    if (typeof query.pubkeys !== 'string' || query.pubkeys.length === 0) return false;
    const pubkeys = query.pubkeys.split(',');
    if (pubkeys.length > 256 || pubkeys.some(pubkey => !PUBKEY.test(pubkey))) return false;
    return pubkeys;
}

function parseCapabilityProofQuery(query, configuredCapabilities) {
    if (!query || typeof query !== 'object' || Array.isArray(query)) return BAD_PARAMS;
    const snapshotBlock = parseSnapshotBlock(query.snapshot_block);
    const capability = query.capability;
    if (snapshotBlock === null || typeof capability !== 'string' ||
        capability.length === 0 || capability.length > 64 ||
        !hasCapability(configuredCapabilities, capability)) return BAD_PARAMS;
    const pubkeys = parsePubkeys(query);
    if (pubkeys === false) return BAD_PARAMS;
    return { snapshotBlock, capability, pubkeys };
}

// Snapshot blocks one batch request may name; the BTC indexer proves at most this many per call.
const MAX_PROOF_BLOCKS = 32;

// Distinct snapshot blocks from a comma list of 1 to MAX_PROOF_BLOCKS, or null.
function parseSnapshotBlocks(value) {
    if (typeof value !== 'string' || value.length === 0) return null;
    const parts = value.split(',');
    if (parts.length > MAX_PROOF_BLOCKS) return null;
    const blocks = parts.map(parseSnapshotBlock);
    if (blocks.some(block => block === null)) return null;
    return new Set(blocks).size === blocks.length ? blocks : null;
}

// The batch route's query: one capability, its snapshot blocks and the keys to prove.
// Keys are required here, since the client always names the rows it holds.
function parseCapabilityProofBatchQuery(query, configuredCapabilities) {
    if (!query || typeof query !== 'object' || Array.isArray(query)) return BAD_PARAMS;
    const capability = query.capability;
    if (typeof capability !== 'string' || capability.length === 0 || capability.length > 64 ||
        !hasCapability(configuredCapabilities, capability)) return BAD_PARAMS;
    const snapshotBlocks = parseSnapshotBlocks(query.snapshot_blocks);
    const pubkeys = parsePubkeys(query);
    if (snapshotBlocks === null || !pubkeys) return BAD_PARAMS;
    return { snapshotBlocks, capability, pubkeys };
}

module.exports = { MAX_PROOF_BLOCKS, parseCapabilityProofQuery, parseCapabilityProofBatchQuery };
