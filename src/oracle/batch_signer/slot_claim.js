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
 * XChain Hub - durable PRICE batch signature slot claim
 *
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const gateRegistry = require('../../consensus/gate_registry.js');
const { getLogger } = require('../../observability');
const logger = getLogger();

const BATCH_SLOT_CLAIM_KEY = 'oracle/batch_signer/slot_claim.BATCH_SLOT_CLAIM_ACTIVATION';
const BATCH_SLOT_KEY_PREFIX = 'xoracleb_slot:';
const BATCH_SLOT_MEMORY = 4096;

function sha256Hex(text) {
    return crypto.createHash('sha256').update(String(text)).digest('hex');
}

module.exports = {

    batchSignatureSlot(canonical) {
        const text = String(canonical);
        if(!text.startsWith('EQUIV|XORACLEB|')) return null;
        const end = text.indexOf('||');
        return end < 0 ? null : text.slice(0, end + 2);
    },

    claimBatchSignature(canonical, anchor) {
        if(!gateRegistry.activeAt(BATCH_SLOT_CLAIM_KEY, this.network, null, anchor, null)) return true;
        return this.claimArmedBatchSignature(canonical);
    },

    async claimArmedBatchSignature(canonical) {
        const slot = this.batchSignatureSlot(canonical);
        if(slot === null) return this.refuseBatchSignatureSlot('invalid XORACLEB canonical');
        const digest = sha256Hex(canonical);
        const slots = this.batchSignatureSlots || (this.batchSignatureSlots = new Map());
        const held = slots.get(slot);
        if(held && held.digest !== digest) return this.refuseBatchSignatureSlot(slot, held);
        if(held) return (await held.stored) === digest;
        const entry = { digest, stored: null, refused: false };
        entry.stored = this.persistBatchSignatureSlot(slot, digest);
        slots.set(slot, entry);
        while(slots.size > BATCH_SLOT_MEMORY) slots.delete(slots.keys().next().value);
        const stored = await entry.stored;
        if(stored === digest) return true;
        if(slots.get(slot) === entry) slots.delete(slot);
        if(stored === null) return false;
        const prior = { digest: stored, stored: Promise.resolve(stored), refused: false };
        slots.set(slot, prior);
        return this.refuseBatchSignatureSlot(slot, prior);
    },

    async persistBatchSignatureSlot(slot, digest) {
        const key = BATCH_SLOT_KEY_PREFIX + sha256Hex(slot).slice(0, 48);
        try {
            await this.db.createConsensusStateIfAbsent(key, digest);
            const rows = await this.db.findConsensusState(key);
            const stored = rows && rows.length ? String(rows[0].value || '') : '';
            if(!stored) throw new Error('consensus_state row ' + key + ' absent after insert');
            return stored;
        } catch(e) {
            logger.error('OracleBatchSigner: cannot record XORACLEB slot ' + slot +
                         ' (' + (e && e.message) + '); not signing until the record succeeds');
            return null;
        }
    },

    refuseBatchSignatureSlot(slot, held) {
        if(!held || !held.refused) {
            if(held) held.refused = true;
            logger.error('OracleBatchSigner: refusing a second XORACLEB payload in slot ' + slot);
        }
        return false;
    }
};
