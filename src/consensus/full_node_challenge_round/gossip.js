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
 * XChain Hub - Full-Node Challenge Round: gossip reliability
 *
 * The reasons a SIGN_REQ is refused, the named rate-limited log line, and the
 * bounded re-send of the leader's SIGN_REQ.
 *
 * Neither touches a signed byte. The verdict canonical is built from
 * (challengeId, epoch, sorted PASS list) alone, and a re-send carries the one
 * payload closeCollection already built, so no second distinct signed payload can
 * exist for an epoch. That is why this needs no activation gate.
 *
 * src/consensus/full_node_challenge_round.js installs every method below on
 * FullNodeChallengeRound.prototype, non-enumerable like the class's own methods,
 * so callers and tests keep reaching them as round.<method>().
 *
 ********************************************************************/

'use strict';

const { getLogger } = require('../../observability');
const logger = getLogger();

const { XNODE_SIGN_REQ } = require('./message_types.js');

// One warn per (message kind, reason) per window. A peer that floods junk, or a
// reason that is a standing condition (a light mirror with no coin RPC), would
// otherwise emit a line per message.
const DROP_LOG_THROTTLE_MS = 60000;

// The drop line echoes two peer-supplied fields, and a payload may run to a full
// P2P frame, so each is reduced to a short fixed shape before it is logged. The
// rate limit caps lines; these cap the bytes in each line.
function dropLogEpoch(d){
    const n = d ? Number(d.epoch) : NaN;
    return Number.isSafeInteger(n) ? String(n) : 'invalid';
}

function dropLogFrom(d){
    if(!d || d.sig_pubkey === undefined || d.sig_pubkey === null) return 'unknown';
    const head = String(d.sig_pubkey).slice(0, 16);
    return /^[0-9a-fA-F]+$/.test(head) ? head.toLowerCase() : 'non-hex';
}

module.exports = {

    // Log a dropped message once per window with the reason that dropped it, then
    // count the repeats it swallowed into the next line. Returns undefined so a
    // handler can `return this.noteDrop(...)`.
    noteDrop(kind, reason, d){
        if(!this._dropLog) this._dropLog = new Map();
        let key = kind + '|' + reason;
        let now = Date.now();
        let rec = this._dropLog.get(key);
        if(rec && (now - rec.at) < DROP_LOG_THROTTLE_MS){ rec.suppressed++; return; }
        let suppressed = rec ? rec.suppressed : 0;
        this._dropLog.set(key, { at: now, suppressed: 0 });
        logger.warn('FullNodeChallengeRound: dropped ' + kind + ' reason=' + reason + ' epoch=' + dropLogEpoch(d) +
                    ' from=' + dropLogFrom(d) + (suppressed > 0 ? ' (+' + suppressed + ' more in the last window)' : ''));
    },

    // Why a leader's XNODE_SIGN_REQ is not acted on before any PASS entry is checked,
    // or null. A sender that is not the elected leader is refused here so an eligible
    // non-leader cannot lock in a censoring pass list ahead of the real proposal.
    signReqGateReason(state, d, myPubkey){
        if(!state) return 'no-round';
        if(state.finalized) return 'round-finalized';
        if(!myPubkey || !state.eligible.has(myPubkey)) return 'not-eligible-verifier';
        if(String(d.challengeId) !== state.challengeId) return 'challenge-mismatch';
        let leader = String(d.sig_pubkey || '').toLowerCase();
        if(!state.eligible.has(leader)) return 'sender-not-eligible';
        if(leader !== this.electedLeader(state)) return 'sender-not-elected-leader';
        if(!this.coinRpcUrl) return 'no-coin-rpc';
        return null;
    },

    // Why we refuse to sign a leader's PASS list, or null when every entry is
    // independently confirmed against OUR OWN node's answer. Completeness (R2-FN3):
    // the list must also be a superset of every claimant we confirmed, or a censoring
    // leader could exclude an honest full node with our signature. Answers still in
    // flight are not yet in our set, so this never forces a premature refusal.
    passRefusalReason(state, pass){
        let passSet = new Set(pass);
        for(let pk of pass){
            if(!state.claimants.has(pk)) return 'outsider-in-pass-list';
            let a = state.answers.get(pk);
            if(a === undefined) return 'pass-entry-has-no-answer';
            if(a !== this.answerDigest(state.challengeId, pk, state.myAnswer)) return 'pass-entry-digest-mismatch';
        }
        for(let [pk, a] of state.answers){
            if(state.claimants.has(pk) && a === this.answerDigest(state.challengeId, pk, state.myAnswer) && !passSet.has(pk))
                return 'pass-list-omits-confirmed-claimant';
        }
        return null;
    },

    // Repeat the leader's own SIGN_REQ while the round is still short of quorum and
    // the verdict window is open. The payload is the object closeCollection stored
    // at proposal time, so every send is the same bytes; nothing is rebuilt from
    // state that could have moved since. Followers that already signed re-send the
    // same deterministic signature, which lands on the same sigs entry.
    resendSignReq(epoch, state, tipBlock){
        let req = state.signReq;
        if(!req || state.finalized || req.sent >= this.signReqResendMax) return false;
        if((tipBlock - epoch) > this.acceptWindow) return false;
        let myPubkey = this.identity ? this.identity.getPubkeyHex().toLowerCase() : null;
        if(!this.isLeader(state, myPubkey)) return false;
        if(state.sigs.size >= Math.floor((2 * state.eligible.size) / 3) + 1) return false;
        if((Date.now() - req.at) < this.signReqResendMs) return false;
        req.sent++;
        req.at = Date.now();
        this.peerManager && this.peerManager.broadcast(XNODE_SIGN_REQ, req.payload);
        logger.info('FullNodeChallengeRound: re-sent SIGN_REQ epoch=' + epoch + ' attempt=' + req.sent + '/' +
                    this.signReqResendMax + ' sigs=' + state.sigs.size);
        return true;
    }
};
