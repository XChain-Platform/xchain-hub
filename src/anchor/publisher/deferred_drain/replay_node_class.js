'use strict';

const { activeAt } = require('../../../consensus/gate_registry.js');
const { REPLAY_STALE_STATUS } = require('../../anchor_proof_binding.js');

const REPLAY_NODE_CLASS_GATE =
    'anchor_replay_status_node_class_activation.ANCHOR_REPLAY_STATUS_NODE_CLASS_ACTIVATION';
const TIP_MARGIN = 6;

// Detect anchor rows whose binding changes at the replay-status gate.
function hasReplayStaleRow(anchors){
    return Array.isArray(anchors) && anchors.some(a => REPLAY_STALE_STATUS.test(String((a && a.status) || '')));
}

// Prove the height gate on from a reorg-resistant BTC tip, or distinguish an unarmed network.
async function replayNodeClassGateProven(indexerCall, network, provenNetworks){
    if(activeAt(REPLAY_NODE_CLASS_GATE, network, 'BTC', 0, null)) return 'on';
    if(!activeAt(REPLAY_NODE_CLASS_GATE, network, 'BTC', Number.MAX_SAFE_INTEGER, null)) return 'off';
    if(provenNetworks.has(network)) return 'on';
    const tip = await indexerCall('BTC', 'getblockhashes', {});
    if(!tip || String(tip.network) !== network) return 'unproven';
    const height = Number(tip.block_index) - TIP_MARGIN;
    if(!Number.isSafeInteger(height) || height < 0) return 'unproven';
    if(!activeAt(REPLAY_NODE_CLASS_GATE, network, 'BTC', height, null)) return 'unproven';
    provenNetworks.add(network);
    return 'on';
}

// Resolve the replay-status gate without treating an indexer failure as an inactive gate.
async function replayNodeClassGateState(publisher, network, logger){
    if(!publisher.replayNodeClassProven) publisher.replayNodeClassProven = new Set();
    try {
        return await replayNodeClassGateProven(
            (coin, method, params) => publisher.indexerCall(coin, method, params),
            String(network || ''), publisher.replayNodeClassProven);
    } catch(err){
        logger.warn('StateAnchorPublisher: replay-status node class not proven from the BTC indexer (' +
                    (err && err.message) + '); affected reward attestations stay queued');
        return 'unproven';
    }
}

// Judge both gate outcomes when a future derive block can cross an unproven activation.
async function judgeWithReplayNodeClass(publisher, anchors, expect, judge, logger){
    if(!hasReplayStaleRow(anchors)) return await judge(anchors, expect);
    const state = await replayNodeClassGateState(publisher, expect.network, logger);
    if(state === 'on') return await judge(anchors, Object.assign({}, expect, { replayNodeClass: true }));
    if(state === 'off') return await judge(anchors, expect);
    const current = await judge(anchors, expect);
    const enabled = await judge(anchors, Object.assign({}, expect, { replayNodeClass: true }));
    return current === enabled ? current : 'unknown';
}

module.exports = {
    REPLAY_NODE_CLASS_GATE, TIP_MARGIN, hasReplayStaleRow, replayNodeClassGateProven,
    replayNodeClassGateState, judgeWithReplayNodeClass
};
