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
 *
 * ANCHOR publisher - archive co-sign refusals
 *
 * Signed refusals a follower broadcasts for a round it will not co-sign, and the leader side
 * that records them against the round quorum.
 *
 ********************************************************************/

'use strict';

const swq = require('../../../../consensus/stake_weighted_quorum.js');
const { XANC_SIGN } = require('../../constants.js');
const { getLogger } = require('../../../../observability');
const logger = getLogger();

// The rows of one kind in the archive body. The kind comes from a signed refusal, so an
// inherited name or a body field that is not a row list reads as no rows.
function archiveRowsOfKind(body, kind){
    const rows = body && Object.hasOwn(body, kind) ? body[kind] : null;
    return Array.isArray(rows) ? rows : [];
}

module.exports = {

    // Answer a SIGN_REQ we refuse on stale-seq grounds. Deliberately rides the EXISTING
    // XANC_SIGN message as optional fields (`consumed_seq` + `refusal_sig`, with `sig`
    // empty) rather than introducing a new p2p type: an un-upgraded leader runs this
    // through handleSign's `ValidatorIdentity.verify(round.canonical, '')`, which is
    // false, so it drops the message exactly as it drops any other unusable co-signature.
    // A signed refusal removes that member from the reachable signing set. It ends the
    // round only once the remaining count or stake can no longer meet quorum.
    broadcastSeqRefusal(batchSeq, consumedSeq){
        if(!this.peerManager || !this.identity) return;
        this.peerManager.broadcast(XANC_SIGN, {
            batch_seq: Number(batchSeq),
            sig_pubkey: this.identity.getPubkeyHex().toLowerCase(),
            sig: '',
            consumed_seq: Number(consumedSeq),
            refusal_sig: this.identity.sign(this.seqRefusalCanonical(Number(batchSeq), Number(consumedSeq)))
        });
    },

    broadcastArchiveRowRefusal(batchSeq, refused){
        if(!this.peerManager || !this.identity) return;
        const rows = this.normalizedRefusedRows(refused);
        if(rows.length === 0) return;
        this.peerManager.broadcast(XANC_SIGN, {
            batch_seq: Number(batchSeq),
            sig_pubkey: this.identity.getPubkeyHex().toLowerCase(),
            sig: '',
            refused_rows: rows,
            refusal_sig: this.identity.sign(this.archiveRowRefusalCanonical(Number(batchSeq), rows))
        });
    },

    async recordArchiveRowRefusal(round, pubkey, refused){
        if(!(round.rowRefusals instanceof Map)) round.rowRefusals = new Map();
        const all = round.validators.map(v => v.pubkey);
        const reachable = pubkeys => round.weighted
            ? swq.meetsStakeThreshold(round.validators, pubkeys)
            : (Number.isSafeInteger(round.quorum) && pubkeys.length >= round.quorum);
        for(const row of refused){
            const id = row.kind + '\0' + row.key;
            if(!round.rowRefusals.has(id)) round.rowRefusals.set(id, new Set());
            round.rowRefusals.get(id).add(pubkey);
            const possible = all.filter(key => !round.rowRefusals.get(id).has(key) || round.signatures.has(key));
            if(reachable(possible)) continue;
            const source = archiveRowsOfKind(round.archiveBody, row.kind)
                .find(candidate => this.archiveRowKey(row.kind, candidate) === row.key);
            await this.quarantineArchiveRows(round.cp.network, [{ ...row, row: source || {} }]);
            if(Number(round.form) === 2) return this.endRefusedRootRound(round);
            round.done = true;
            if(round.timer){ clearTimeout(round.timer); round.timer = null; }
            if(this._archiveRound === round) this._archiveRound = null;
            this._leaderRetryDue = true;
            logger.warn('StateAnchorPublisher: archive row refusal made quorum unreachable for kind=' +
                row.kind + ' key=' + row.key + '; quarantined and abandoned batch ' + round.batchSeq);
            return;
        }
    },

    recordArchiveSeqRefusal(round, pubkey, consumedSeq){
        if(!(round.refusals instanceof Map)) round.refusals = new Map();
        if(round.refusals.has(pubkey)) return;
        round.refusals.set(pubkey, consumedSeq);
        logger.warn('StateAnchorPublisher: archive round (batch ' + round.batchSeq + ') recorded refusal from ' +
                    pubkey.substring(0, 12) + '..., which holds batch seq ' + consumedSeq + ' as consumed');

        let signatures = round.signatures instanceof Map ? round.signatures : new Map();
        let all = Array.isArray(round.validators) ? round.validators.map(v => v.pubkey) : [];
        let reachable = pubkeys => round.weighted
            ? swq.meetsStakeThreshold(round.validators, pubkeys)
            : (Number.isSafeInteger(round.quorum) && pubkeys.length >= round.quorum);
        if(!reachable(all)) return;
        let possible = all.filter(key => !round.refusals.has(key) || signatures.has(key));
        if(reachable(possible)) return;

        let counted = all.filter(key => round.refusals.has(key) && !signatures.has(key));
        let floor = Math.min(...counted.map(key => round.refusals.get(key)));
        logger.warn('StateAnchorPublisher: archive round (batch ' + round.batchSeq + ') has ' + counted.length +
                    ' signing-set refusal(s), so quorum is unreachable; abandoning above consumed seq ' + floor);
        this.noteConsumedBatchSeq(floor, 'blocking co-sign refusals from ' + counted.length + ' signing-set members',
                                  'archive-refusal-quorum');
        round.done = true;
        if(round.timer){ clearTimeout(round.timer); round.timer = null; }
        if(this._archiveRound === round) this._archiveRound = null;
    },

};
