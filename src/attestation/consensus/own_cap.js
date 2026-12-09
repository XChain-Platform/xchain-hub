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
 * XChain Hub - Attestation Consensus Own-Proposal Cap
 *
 * The size checks this hub runs on its OWN candidate before it signs or
 * proposes it: the body ceiling of the round's era and, in the chain era, the
 * whole response wire at the round's redundancy. A peer's proposal is measured
 * by the inbound gate in propose.js, not here.
 *
 ********************************************************************/

'use strict';
const { bodyByteLength, bodyCapForEra, assertBodyWithinCap, assertChainWireWithinCap } = require('../attest_response_body_cap.js');
const { encodeAdmitBlocks } = require('../../consensus/gates/mirror_admission_gate.js');
const { getLogger } = require('../../observability');
const logger = getLogger();

module.exports = {
    responseBodyWithinCap(body, chainEra){
        return assertBodyWithinCap(body, chainEra);
    },

    responseWireWithinCap(fields){
        return assertChainWireWithinCap(fields);
    },

    // Whether this hub may sign its own candidate: the body fits the era's cap
    // and, in the chain era, the signed wire fits at the round's redundancy.
    ownProposalWithinCap(rid, roundState, own){
        return this.responseBodyWithinCap(own.body, own.chainEra) && (!own.chainEra || this.responseWireWithinCap({
            requestId: rid,
            providerId: roundState.providerId,
            body: own.body,
            status: own.status,
            meta: own.meta,
            effectiveTime: own.effectiveTime,
            admitBlocks: encodeAdmitBlocks(own.admitBlocks),
            signatureCount: roundState.redundancy
        }));
    },

    // LEADER gate (spec §5.3, D40/D41, row 9): refuse to propose a body over
    // ATTEST_RESPONSE_BODY_MAX_BYTES rather than let it finalize and die at the
    // publisher's post-finalization wire check (AttestationPublisher.js:319-324).
    // Scoped to THIS hub's own candidate only, not the whole round: a peer's body
    // may still be within cap, so this hub still opens the round and can sign for
    // a peer's in-cap proposal even though it has none of its own to offer.
    ownBodyOverCap(rid, roundState, my){
        let { myBody, myMeta, myStatus, chainEra, myEffective, myAdmit } = my;
        let myBodyOverCap = !!myBody && (!assertBodyWithinCap(myBody, chainEra) ||
            (chainEra && !assertChainWireWithinCap({
                requestId: rid,
                providerId: roundState.providerId,
                body: myBody,
                status: myStatus,
                meta: myMeta,
                effectiveTime: myEffective,
                admitBlocks: encodeAdmitBlocks(myAdmit),
                signatureCount: roundState.redundancy
            })));
        if(myBodyOverCap){
            this.bodyOverCapRejectCount++;
            logger.warn('AttestationConsensus: refusing to propose ' + rid.substring(0,16) +
                '... (own body is ' + bodyByteLength(myBody) + ' bytes, over response body cap=' +
                bodyCapForEra(chainEra) + '; request is not proposable by this hub)');
        }
        return myBodyOverCap;
    }
};
