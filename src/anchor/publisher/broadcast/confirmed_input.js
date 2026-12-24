/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 **********************************************************************
 *
 * ANCHOR publisher - confirmed input admission
 *
 ********************************************************************/

'use strict';

const { summarizeUtxoConfirmations } = require('../../../lib/utxo_balance.js');

module.exports = {

    // Check immediately before a broadcast is built or signed. The flush-level
    // gate saw the wallet before this pass started spending, so a later anchor
    // can observe that the final confirmed output was already consumed.
    refuseWhenNoConfirmedInput(utxos, allowUnconfirmed){
        if(allowUnconfirmed || !Array.isArray(utxos)) return;
        const summary = summarizeUtxoConfirmations(utxos, 1);
        this.lastUtxoReserve = { total: summary.total, confirmed: summary.confirmed,
                                 unconfirmed: summary.unconfirmed, known: summary.known, at: summary.at };
        if(summary.known && summary.total > 0 && summary.confirmed === 0){
            const error = new Error('NO_CONFIRMED_UTXO: every spendable output at ' + this.dogeAddress + ' is unconfirmed');
            error.anchorNoConfirmedUtxo = true;
            throw error;
        }
    }

};
