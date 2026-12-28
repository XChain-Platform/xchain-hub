/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 **********************************************************************
 *
 * ANCHOR publisher - bundle attestation selector parity
 *
 ********************************************************************/

'use strict';

const { getLogger } = require('../../../observability');
const logger = getLogger();

module.exports = {

    // True when every section is the row this hub's own bundle selector would publish for
    // its chain: the newest anchor-eligible unanchored checkpoint. An older unanchored seq is
    // superseded and never anchored, so a bundle built on one is declined, with a warning.
    async sectionsAreSelectorRows(network, snapshotBlock, rows){
        let eligible;
        try {
            eligible = await this.findAnchorEligibleSections();
        } catch(err){
            logger.warn('StateAnchorPublisher: declining XANCPUB co-sign for ' + network + ' @ ' + snapshotBlock +
                        ': the bundle selector could not be read (' + (err && err.message) + ')');
            return false;
        }
        const newest = new Map();
        for(const r of (eligible || [])) if(String(r.network) === network) newest.set(String(r.chain), r);
        for(const row of rows){
            const sel = newest.get(String(row.chain));
            if(sel && Number(sel.block_index) === Number(row.block_index) &&
               Number(sel.checkpoint_seq) === Number(row.checkpoint_seq)) continue;
            logger.warn('StateAnchorPublisher: declining XANCPUB co-sign for ' + network + ' @ ' + snapshotBlock +
                        ': section ' + row.chain + ' seq ' + row.checkpoint_seq + ' is not the newest eligible ' +
                        'unanchored checkpoint here (' + (sel ? 'selector holds seq ' + sel.checkpoint_seq : 'none') + ')');
            return false;
        }
        return true;
    }

};
