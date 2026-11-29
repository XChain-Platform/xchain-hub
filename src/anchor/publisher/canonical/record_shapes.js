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
 * ANCHOR fixed-key-order record shapes
 *
 ********************************************************************/

'use strict';

const { MATCH_KEYS, CALL_KEYS } = require('../constants.js');
const rewardMembershipKeys = require('../archive/reward_membership/keys.js');

function serializeMatch(m){
    const out = {};
    for(const k of MATCH_KEYS){
        const v = m[k];
        if(k === 'id' || k === 'a_action_index' || k === 'b_action_index' || k === 'snapshot_block' || k === 'effective_time')
            out[k] = Number(v);
        else if(k === 'finalizing_view')
            out[k] = Number(v) || 0;
        else if(k === 'a_ownership' || k === 'b_ownership')
            out[k] = Number(v) ? 1 : 0;
        else if(k === 'a_tick' || k === 'b_tick')
            out[k] = (v == null) ? null : String(v);
        else if(k === 'a_payout_legs' || k === 'b_payout_legs'){
            if(v != null) out[k] = String(v);
        } else {
            out[k] = String(v == null ? '' : v);
        }
    }
    return out;
}

function serializeCall(c){
    const out = {};
    for(const k of CALL_KEYS){
        const v = c[k];
        if(k === 'id' || k === 'snapshot_block' || k === 'source_action_index' || k === 'source_contract_index' ||
           k === 'target_contract_index' || k === 'gas_limit' || k === 'cross_hops' || k === 'effective_time')
            out[k] = Number(v);
        else if(k === 'finalizing_view')
            out[k] = Number(v) || 0;
        else if(k === 'result_status' || k === 'return_payload_b64')
            out[k] = (v == null) ? null : String(v);
        else
            out[k] = String(v == null ? '' : v);
    }
    return out;
}

function serializeReward(r, source){
    return {
        validator_pubkey: String(r.validator_pubkey).toLowerCase(),
        source:           String(source),
        round_number:     Number(r.round_number),
        reward_type:      String(r.reward_type),
        amount:           String(r.amount),
        block_index:      Number(r.block_index)
    };
}

module.exports = {
    serializeMatch,
    serializeCall,
    serializeReward,
    archiveBodyRewardKey: rewardMembershipKeys.archiveBodyRewardKey,
    finalizedRewardKey: rewardMembershipKeys.finalizedRewardKey
};
