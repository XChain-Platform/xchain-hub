/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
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
 * Attestation response stored-body validation
 *
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const { ATTEST_RESPONSE_BODY_MAX_BYTES } = require('../attest_response_body_cap.js');

function storedBodyVerdict(row){
    const bodyBytes = Buffer.from(String(row.response_payload == null ? '' : row.response_payload), 'utf8');
    if(bodyBytes.length > ATTEST_RESPONSE_BODY_MAX_BYTES)
        return { ok: false, error: 'body ' + bodyBytes.length + ' bytes over the ' +
            ATTEST_RESPONSE_BODY_MAX_BYTES + '-byte cap', bodyBytes };
    const echoHash = crypto.createHash('sha256').update(bodyBytes).digest('hex');
    if(echoHash !== row.response_hash)
        return { ok: false, error: 'response_hash does not match the stored body', bodyBytes };
    return { ok: true, error: null, bodyBytes };
}

module.exports = { storedBodyVerdict };
