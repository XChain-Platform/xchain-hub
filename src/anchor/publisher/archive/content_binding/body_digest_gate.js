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
 * Archive body digest activation.
 *
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const gateRegistry = require('../../../../consensus/gate_registry');

const ARCHIVE_BODY_DIGEST_GATE =
    'anchor/publisher/archive/content_binding/body_digest_gate.ARCHIVE_BODY_DIGEST_ACTIVATION';

function archiveBodyDigestActive(snapshotBlock, network){
    if(!Number.isSafeInteger(snapshotBlock) || snapshotBlock < 0) return false;
    return gateRegistry.activeAt(ARCHIVE_BODY_DIGEST_GATE, network, 'BTC', snapshotBlock, null);
}

function archiveBodySha256(json){
    return crypto.createHash('sha256').update(json, 'utf8').digest('hex');
}

function archiveBodyDigestFields(json, cp){
    return archiveBodyDigestActive(Number(cp.snapshot_block), cp.network)
        ? { body_sha256: archiveBodySha256(json) } : {};
}

function archiveBodyDigestAdmitted(request, cp){
    return archiveBodyDigestActive(Number(cp.snapshot_block), cp.network)
        ? typeof request.body_sha256 === 'string' && /^[0-9a-f]{64}$/.test(request.body_sha256)
        : request.body_sha256 == null;
}

module.exports = {
    ARCHIVE_BODY_DIGEST_GATE, archiveBodyDigestActive, archiveBodySha256,
    archiveBodyDigestFields, archiveBodyDigestAdmitted
};
