/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 **********************************************************************
 *
 * ANCHOR publisher - archive round admission and recovery
 *
 ********************************************************************/

'use strict';

const { selectArchiveRoundInput } = require('../round_selection.js');

module.exports = async function prepareArchiveStart(ctx, signer, electionBlock){
    if(Reflect.get(ctx, '_archiveRound') || Reflect.get(ctx, '_archivePublishing'))
        return { status: ctx.archiveFlushStatus('round_pending', 'round_or_publish_pending') };
    if(ctx.archiveTipUnresolved(electionBlock))
        return { status: ctx.archiveFlushStatus('none', 'tip_unresolved') };

    const electionPubkeys = await ctx.archiveElectionPubkeys(electionBlock, ctx.network);
    const me = ctx.identity ? String(ctx.identity.getPubkeyHex()).toLowerCase() : null;
    if(!ctx.archiveElectionAdmits(electionPubkeys, me, electionBlock))
        return { status: ctx.archiveFlushStatus('none', 'election_not_admitted') };

    const selected = await selectArchiveRoundInput(ctx);
    if(selected.status) return { status: selected.status };
    const { cps, network, rows } = selected;
    const cp = ctx.cpFromRow(cps[0]);
    const liveIntent = await ctx.getLiveArchiveIntent(network);
    if(ctx.archiveRoundIntentHeld(liveIntent, network))
        return { status: ctx.archiveFlushStatus('intent_held', 'live_intent_held') };
    if(liveIntent){
        const resumed = await ctx.resolveExpiredArchiveIntent(liveIntent, signer);
        if(resumed === 'held') return { status: ctx.archiveFlushStatus('intent_held', 'resume_lookup_held') };
        if(resumed === 'resumed') return { status: ctx.archiveFlushStatus('published', 'saved_round_resumed') };
    }
    return { electionPubkeys, me, network, rows, cp };
};
