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
 **********************************************************************
 *
 * ANCHOR bundle publish workflow
 *
 ********************************************************************/

'use strict';

const { activeAt } = require('../../../consensus/gate_registry.js');
const { prepareBundleFoldArchive, reconcileFoldArchiveAdoption } = require('../fold/adoption.js');
const { getLogger } = require('../../../observability');
const logger = getLogger();

const BUNDLE_DONE_PUBLISHER_BIND_GATE = 'anchor/publisher/bundle_done.BUNDLE_DONE_PUBLISHER_BIND_ACTIVATION';

function buildPublishPayload(publisher, context){
    const { group, me, attestation, chains, network, snapshotBlock, foldActive } = context;
    let { archiveSection } = context;
    let payload = publisher.buildBundleWire(group, me, attestation.attestSigs, chains, network,
                                            snapshotBlock, foldActive, archiveSection,
                                            archiveSection === null);
    if(payload === null && archiveSection){
        publisher['_foldArchiveDroppedOversize']++;
        logger.error('StateAnchorPublisher: folded archive batch ' + archiveSection.batchSeq + ' exceeded its reserved head room (' + archiveSection.headChars + ' characters); dropping it from this cycle');
        archiveSection = null;
        payload = publisher.buildBundleWire(group, me, attestation.attestSigs, chains, network,
                                            snapshotBlock, foldActive, null);
    }
    return { payload, archiveSection };
}

async function recordPublishedBundle(publisher, context){
    const {
        group, order, result, network, snapshotBlock, chains, txid, me,
        attestation, foldActive, stampedAllSections
    } = context;
    publisher.noteBundlePublished(group, order, result, network, snapshotBlock, chains, txid);
    const anchorVersion = result && result.exists && Number.isFinite(result.version)
        ? result.version : (publisher.hasSupersessionMarker(group) ? 4 : (foldActive ? 3 : 0));
    const adoptedOwner = await publisher.recordBundleReward(group, me, attestation.attested,
        attestation.attestSigs, result, network, snapshotBlock, txid, anchorVersion,
        stampedAllSections);
    const suppressPeerAnnouncement = result && result.exists && adoptedOwner === 'peer' &&
        activeAt(BUNDLE_DONE_PUBLISHER_BIND_GATE, network, null, snapshotBlock, null);
    if(!suppressPeerAnnouncement) publisher.announceBundleDone(group, network, snapshotBlock, txid);
}

async function publishBundle(publisher, signer, network, group, btcBlock, failoverOnly, anchored, skipped, fold){
    const chains = group.map(s => String(s.chain)).join(',');
    let sentArchiveSection = null;
    let archiveSendReturned = false;
    try {
        const snapshotBlock = group.reduce((m, s) => Math.max(m, Number(s.snapshot_block)), 0);
        const markerWire = publisher.hasSupersessionMarker(group);
        const foldActive = !!(fold && fold.active) && !markerWire;
        const order = await publisher.bundlePublisherOrder(network, snapshotBlock, chains);
        if(!order) return;
        const since = Number.isFinite(btcBlock) ? btcBlock - snapshotBlock : null;
        if(publisher.standsDownFromBundle(order, group, since, failoverOnly, skipped)) return;
        if(await publisher.bundleHeldByIntent(group, chains, network, snapshotBlock, foldActive)) return;

        const me = publisher.identity ? publisher.identity.getPubkeyHex().toLowerCase() : null;
        let archiveSection = await prepareBundleFoldArchive(
            publisher, group, network, snapshotBlock, foldActive, signer);
        const attestation = await publisher.collectBundleAttestation(group, me, chains, network, snapshotBlock);
        if(!attestation){
            if(archiveSection) publisher.finishFoldArchiveRound(archiveSection, null);
            return;
        }
        if(archiveSection) archiveSection = await archiveSection.result;
        if(foldActive) publisher.suppressLegacyArchiveLeg();
        const builtPayload = buildPublishPayload(publisher, {
            group, me, attestation, chains, network, snapshotBlock, foldActive, archiveSection
        });
        const payload = builtPayload.payload;
        archiveSection = builtPayload.archiveSection;
        if(payload === null) return;
        sentArchiveSection = archiveSection;
        const result = await publisher.sendBundle(signer, group, payload, archiveSection);
        archiveSendReturned = Boolean(sentArchiveSection);
        const txid = publisher.bundleResultTxid(result, network, snapshotBlock, chains, foldActive);
        if(!txid){
            if(sentArchiveSection)
                publisher.markOwnArchiveSeqFloorUnknown(sentArchiveSection.batchSeq, 'folded archive send returned no txid');
            archiveSendReturned = false;
            return;
        }
        archiveSection = await reconcileFoldArchiveAdoption(
            publisher, archiveSection, result, network);
        if(!archiveSection) archiveSendReturned = false;
        const stampedAllSections = await publisher.stampBundleSections(group, txid, anchored);
        await recordPublishedBundle(publisher, {
            group, order, result, network, snapshotBlock, chains, txid, me,
            attestation, foldActive, stampedAllSections
        });
        // BUNDLE_DONE is the checkpoint settlement signal and must leave before any
        // archive mirror or FINALIZED traffic. Archive delivery is independently
        // repairable; losing this announcement keeps every peer's ladder live.
        await publisher.completeFoldArchive(archiveSection, signer, txid);
        archiveSendReturned = false;
    } catch(e){
        if(archiveSendReturned && sentArchiveSection)
            publisher.markOwnArchiveSeqFloorUnknown(sentArchiveSection.batchSeq, 'post-send folded archive failure');
        if(e && e.anchorNoConfirmedUtxo) publisher.noteNoConfirmedUtxo('the ' + network + ' bundle');
        else logger.error('StateAnchorPublisher: bundle publish failed for ' + network + ': ' + (e && e.message));
    }
}

module.exports = { publishBundle };
