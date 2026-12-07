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
 * XChain Hub - CapabilitySnapshot request helpers
 *
 * Private transport and JSON-RPC error helpers shared by the snapshot
 * fetch paths.
 *
 ********************************************************************/

// The indexer answered but the JSON-RPC body is unusable. Keep the reported
// error text short: it lands in a log line, and the useful part is which of the
// two cases happened (no result at all vs. an explicit error).
function rpcErrorDetail(result) {
    if (!result) return 'The indexer returned no JSON-RPC result (empty or non-JSON body).';
    let msg = result.error && (result.error.message || result.error);
    return 'The indexer returned a JSON-RPC error: ' + String(msg).slice(0, 200) + '.';
}

async function postWith429Retry(client, url, body, config) {
    for (let attempt = 0; attempt < 3; attempt++) {
        try { return await client.post(url, body, config); }
        catch (err) {
            if (!err || !err.response || err.response.status !== 429 || attempt === 2) throw err;
            await new Promise(resolve => setTimeout(resolve, 50 * Math.pow(2, attempt)));
        }
    }
}

module.exports = { rpcErrorDetail, postWith429Retry };
