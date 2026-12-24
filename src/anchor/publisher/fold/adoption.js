'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { getLogger } = require('../../../observability');
const logger = getLogger();

// A fold carries an archive head too, so an earlier unsettled head must be resolved first.
// Held: the bundle publishes its checkpoints without an archive.
async function collectClearFoldArchive(ctx, group, network, signer) {
    const marker = await ctx.getLiveArchiveIntent(network);
    if (marker) {
        if (ctx.archiveRoundIntentHeld(marker, network)) return null;
        const outcome = await ctx.resolveExpiredArchiveIntent(marker, signer || ctx.resolveSigner());
        if (outcome !== 'released') return null;
    }
    return ctx.collectFoldArchive(group, network);
}

async function prepareFoldArchive(ctx, group, network, snapshotBlock, active, signer) {
    if (!active) return null;
    const section = await collectClearFoldArchive(ctx, group, network, signer).catch((error) => {
        logger.warn(
            'StateAnchorPublisher: folded archive preparation failed for ' +
                network +
                '; publishing checkpoints without it: ' +
                (error && error.message),
        );
        return null;
    });
    if (section) {
        const arm = Number(section.form) === 2 ? 'armRootArchiveRound' : 'armFoldArchiveRound';
        ctx[arm](section, { network, snapshot_block: snapshotBlock });
    }
    return section;
}

async function prepareBundleFoldArchive(ctx, group, network, snapshotBlock, active, signer) {
    if (!active) return prepareFoldArchive(ctx, group, network, snapshotBlock, false, signer);
    let adoption = null;
    try {
        adoption = await ctx.findExistingBundle(group);
    } catch (_error) {
        adoption = null;
    }
    if (adoption && adoption.exists && Number(adoption.version) !== 3) return null;
    return prepareFoldArchive(ctx, group, network, snapshotBlock, true, signer);
}

async function reconcileFoldArchiveAdoption(ctx, archiveSection, result, network) {
    if (!archiveSection || !(result && result.exists) || Number(result.version) === 3) return archiveSection;
    logger.warn('StateAnchorPublisher: adopted a non-v3 bundle; withdrawing the unused folded archive intent');
    await ctx.withdrawArchiveIntent(network, archiveSection.batchSeq);
    return null;
}

module.exports = { prepareBundleFoldArchive, reconcileFoldArchiveAdoption };
