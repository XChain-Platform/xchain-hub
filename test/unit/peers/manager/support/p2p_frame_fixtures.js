'use strict';

const { ATTEST_RESPONSE_BODY_MAX_BYTES } =
    require('../../../../../src/attestation/attest_response_body_cap.js');
const { PRICE_BATCH_MAX_ROUND_COUNT } = require('../../../../../src/price_batch_compression.js');
const { COIN_PAIRS } = require('../../../../../src/oracle/price_fetcher/pairs.js');

const ALL_P2P_MESSAGE_TYPES = Object.freeze([
    'HEARTBEAT', 'CAPABILITY_ACTIVATED', 'CAPABILITY_DEACTIVATED', 'CAPABILITY_SELF_TEST',
    'XCHK_SIGN_REQ', 'XCHK_SIGN', 'XCHK_FINALIZED',
    'XANC_SIGN_REQ', 'XANC_SIGN', 'XANC_FINALIZED', 'XANC_BUNDLE_DONE',
    'XANCPUB_SIGN_REQ', 'XANCPUB_SIGN', 'XANCARCHPUB_SIGN_REQ', 'XANCARCHPUB_SIGN',
    'XANCROOT_SIGN_REQ', 'XANCROOT_SIGN', 'XANCROWS_REQ', 'XANCROWS', 'XANCREWARD',
    'REORG_ALERT', 'XCHAIN_REORG_PREPARE', 'XCHAIN_REORG_COMMIT',
    'XSNP_SIGN_REQ', 'XSNP_SIGN', 'XSNP_FINALIZED',
    'XATTESTB_SIGN_REQ', 'XATTESTB_SIGN',
    'ATTEST_PROPOSE', 'ATTEST_PREPARE', 'ATTEST_COMMIT', 'ATTEST_RESULT',
    'XNODE_ANSWER', 'XNODE_SIGN_REQ', 'XNODE_SIGN', 'XNODE_DONE',
    'PBFT_PRE_PREPARE', 'PBFT_PREPARE', 'PBFT_COMMIT', 'PBFT_VIEW_CHANGE', 'PBFT_NEW_VIEW',
    'XRETRACT_SIGN_REQ', 'XRETRACT_SIGN', 'XRETRACT_FINALIZED',
    'XCHAIN_ATTEST_PROPOSE', 'XCHAIN_ATTEST_PREPARE', 'XCHAIN_ATTEST_COMMIT',
    'XDEX_MATCH_PROPOSE', 'XDEX_MATCH_PREPARE', 'XDEX_MATCH_COMMIT',
    'XDEX_MATCH_VIEW_CHANGE', 'XDEX_MATCH_NEW_VIEW', 'XDEX_MATCH_FINAL_SYNC',
    'XBRIDGE_TRANSFER_PROPOSE', 'XBRIDGE_TRANSFER_PREPARE', 'XBRIDGE_TRANSFER_COMMIT',
    'XBRIDGE_TRANSFER_VIEW_CHANGE', 'XBRIDGE_TRANSFER_NEW_VIEW', 'XBRIDGE_TRANSFER_FINAL_SYNC',
    'XPOLICY_SNAPSHOT_PROPOSE', 'XPOLICY_SNAPSHOT_PREPARE', 'XPOLICY_SNAPSHOT_COMMIT',
    'XPOLICY_SNAPSHOT_VIEW_CHANGE', 'XPOLICY_SNAPSHOT_NEW_VIEW', 'XPOLICY_SNAPSHOT_FINAL_SYNC',
    'XCALL_RELAY_PROPOSE', 'XCALL_RELAY_PREPARE', 'XCALL_RELAY_COMMIT',
    'XCALL_RELAY_VIEW_CHANGE', 'XCALL_RELAY_NEW_VIEW', 'XCALL_RELAY_FINAL_SYNC',
    'XLISTSHARE_SNAPSHOT_PROPOSE', 'XLISTSHARE_SNAPSHOT_PREPARE', 'XLISTSHARE_SNAPSHOT_COMMIT',
    'XLISTSHARE_SNAPSHOT_VIEW_CHANGE', 'XLISTSHARE_SNAPSHOT_NEW_VIEW',
    'XLISTSHARE_SNAPSHOT_FINAL_SYNC',
    'XREMOTE_TOKEN_PROPOSE', 'XREMOTE_TOKEN_PREPARE', 'XREMOTE_TOKEN_COMMIT',
    'XREMOTE_TOKEN_VIEW_CHANGE', 'XREMOTE_TOKEN_NEW_VIEW', 'XREMOTE_TOKEN_FINAL_SYNC',
    'ATTEST_RELAY_PROPOSE', 'ATTEST_RELAY_PREPARE', 'ATTEST_RELAY_COMMIT',
    'ATTEST_RELAY_VIEW_CHANGE', 'ATTEST_RELAY_NEW_VIEW', 'ATTEST_RELAY_FINAL_SYNC',
    'XPRICEB_FILL_REQ', 'XPRICEB_FILL', 'XPRICEB_SIGN_REQ', 'XPRICEB_SIGN',
    'ORACLE_PROPOSE', 'ORACLE_PREPARE', 'ORACLE_COMMIT', 'ORACLE_PRICE_SUBMIT',
    'XROLLCALL_SIGN', 'XROLLCALL_SYNC',
    'GOV_PROPOSE', 'GOV_VOTE', 'GOV_RESULT_REQ', 'GOV_RESULT',
    'P2P_RELAY_AUTH'
]);

function attestationSignRequest() {
    const rows = Array.from({ length: 60 }, (_, i) => ({
        network: 'mainnet', request_id: i.toString(16).padStart(64, '0'),
        request_action_index: i, request_block_index: 981282,
        provider_id: 'provider-' + String(i).padStart(3, '0'), status: 'ok',
        response_payload: 'x'.repeat(ATTEST_RESPONSE_BODY_MAX_BYTES),
        response_hash: 'a'.repeat(64), meta: 'm'.repeat(64), effective_time: 1730000000 + i,
        admit_block_btc: 981282, signer_pubkeys: JSON.stringify(['b'.repeat(64)]),
        signatures: JSON.stringify(['c'.repeat(128)]), widen: 0
    }));
    return { network: 'mainnet', window_start: 1730000000, window_end: 1730003600,
        row_count: rows.length, btc_block_height: 981282, rows };
}

function priceBatchRounds() {
    return Array.from({ length: PRICE_BATCH_MAX_ROUND_COUNT }, (_, round) => ({
        round, timestamp: 1730000000 + round, btcBlockHeight: 981282 + round,
        pairs: COIN_PAIRS.map(coinPair => ({ coinPair, price: '999999999999.99999999' }))
    }));
}

function maximumFixtures() {
    const rounds = priceBatchRounds();
    return [
        ['XATTESTB_SIGN_REQ', attestationSignRequest()],
        ['XPRICEB_SIGN_REQ', { first_round: 0, last_round: PRICE_BATCH_MAX_ROUND_COUNT - 1,
            btc_block_height: 981282, rounds }],
        ['XPRICEB_FILL', { first_round: 0, last_round: PRICE_BATCH_MAX_ROUND_COUNT - 1,
            held: rounds.map(row => row.round), rounds }],
        ['ORACLE_PROPOSE', { round: Number.MAX_SAFE_INTEGER,
            prices: COIN_PAIRS.map(coinPair => ({ coinPair, price: '999999999999.99999999' })),
            digest: 'd'.repeat(64), btcBlockHeight: 981282, btcBlockTime: 1730000000,
            submissionKeys: Array.from({ length: 200 }, (_, i) =>
                'ws://validator-' + String(i).padStart(3, '0') + '.example.invalid:10001'),
            sig_pubkey: 'e'.repeat(64), sig: 'f'.repeat(128) }],
        ['XANC_SIGN_REQ', { archive_b64: 'a'.repeat(768 * 1024) }],
        ['XANCROOT_SIGN_REQ', { archive_b64: 'a'.repeat(768 * 1024) }]
    ];
}

module.exports = { ALL_P2P_MESSAGE_TYPES, attestationSignRequest, maximumFixtures };
