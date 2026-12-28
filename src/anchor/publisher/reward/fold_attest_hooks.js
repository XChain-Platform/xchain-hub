/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 **********************************************************************
 *
 * ANCHOR publisher - folded archive attestation hooks
 *
 ********************************************************************/

'use strict';

const { XANCPUB_SIGN_REQ, XANCPUB_SIGN } = require('../constants.js');

module.exports = function installFoldAttestHooks(attestRoundMethods){
    const openRound = attestRoundMethods.openAttestRound;
    const handleReq = attestRoundMethods.handleAttestSignReq;
    const handleSign = attestRoundMethods.handleAttestSign;
    attestRoundMethods.openAttestRound = function(...args){
        const peerManager = this.peerManager;
        const broadcast = peerManager && peerManager.broadcast;
        const foldArchiveRound = Reflect.get(this, '_foldArchiveRound');
        if(!broadcast || !foldArchiveRound) return openRound.apply(this, args);
        peerManager.broadcast = (type, data) => {
            if(type === XANCPUB_SIGN_REQ) data.archive = this.foldArchiveRequest(foldArchiveRound);
            return broadcast.call(peerManager, type, data);
        };
        try { return openRound.apply(this, args); }
        finally { peerManager.broadcast = broadcast; }
    };
    attestRoundMethods.handleAttestSignReq = async function(envelope){
        const verdict = handleReq.call(this, envelope).then(v => v === true);
        const archiveReply = this.coSignFoldArchiveRequest(envelope, verdict).catch(() => null);
        const peerManager = this.peerManager;
        const accepted = await verdict;
        const signed = await archiveReply;
        if(accepted && signed && peerManager){
            this.recordObservedArchiveLeader(signed.batchSeq, signed.sender, signed.cp);
            this.recordObservedFoldArchiveKey(signed.batchSeq, signed.sender, signed);
            this.recordObservedArchiveContent(signed.batchSeq, signed.sender, signed.archive);
            peerManager.broadcast(XANCPUB_SIGN, signed.reply);
        }
    };
    attestRoundMethods.handleAttestSign = async function(envelope){
        this.acceptFoldArchiveSignature(envelope && envelope.data);
        await handleSign.call(this, envelope);
    };
};
