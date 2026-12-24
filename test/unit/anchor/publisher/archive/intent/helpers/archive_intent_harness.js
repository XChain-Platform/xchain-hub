'use strict';

const StateAnchorPublisher = require('../../../../../../../src/anchor/publisher');
const ValidatorIdentity = require('../../../../../../../src/validators/identity');
const { DB_METHODS } = require('../../../../../../helpers/mockHub.js');

const BLOCK = 100;
const CP_ROW = {
    id: 1, chain: 'BTC', network: 'regtest', block_index: 500, block_hash: 'c0'.repeat(32),
    ledger_hash: 'a1'.repeat(32), actions_hash: 'b2'.repeat(32), contract_hash: 'c3'.repeat(32),
    checkpoint_seq: BLOCK, snapshot_block: BLOCK, state_root: null, block_merkle_root: null
};
const MATCH_ROW = {
    id: 1, match_id: 'm'.repeat(64), snapshot_block: BLOCK, network: 'regtest',
    a_chain: 'BTC', a_action_index: 1, a_kind: 'swap', a_tick: 'AAA', a_amount: '1',
    a_filled_before: '0', a_ownership: 0, a_payout_addr: 'addrA',
    b_chain: 'DOGE', b_action_index: 2, b_kind: 'swap', b_tick: 'BBB', b_amount: '2',
    b_filled_before: '0', b_ownership: 0, b_payout_addr: 'addrB',
    effective_time: 10, finalizing_view: 0, validator_signatures: '[]', status: 'settled'
};

function noUtxosNeverSent(){
    return Object.assign(new Error('no UTXOs available for Dpub1'), { neverSent: true });
}

// Writes to the saved record and the search state of one row. True when `sql` was one of them.
function applyArchiveRecord(archives, sql, params){
    if(sql.indexOf('SET search_json = ?') !== -1){
        const row = archives.find(r => r.network === params[1] && r.batch_seq === params[2] && r.settled_at == null);
        if(row) row.search_json = params[0];
        return true;
    }
    if(sql.indexOf('SET resume_json = NULL') !== -1){
        const row = archives.find(r => r.network === params[0] && r.batch_seq === params[1] && r.settled_at == null);
        for(const column of ['resume_json', 'send_json', 'search_json', 'record_at', 'backfilled_at', 'finalized_at', 'rewarded_at'])
            if(row) row[column] = null;
        return true;
    }
    if(sql.indexOf('batch_seq < ?') !== -1 && sql.indexOf('SET settled_at = NOW()') !== -1){
        for(const row of archives)
            if(row.network === params[0] && row.batch_seq < params[1] && row.settled_at == null && !row.txid &&
               !row.sent_at && !row.resume_json && !row.send_json) row.settled_at = new Date();
        return true;
    }
    return false;
}

function applyArchiveProgress(archives, sql, params){
    const row = archives.find(r => r.network === params[0] && r.batch_seq === params[1]);
    if(!row) return false;
    if(sql.indexOf('SET settled_at = NOW()') !== -1){
        const need = column => sql.indexOf(column + ' IS NOT NULL') !== -1;
        const met = ['sent_at', 'backfilled_at', 'finalized_at', 'rewarded_at']
            .every(column => !need(column) || row[column] != null);
        if(met && (sql.indexOf('settled_at IS NULL') === -1 || row.settled_at == null)) row.settled_at = new Date();
        return true;
    }
    if(sql.indexOf('SET backfilled_at = NOW()') !== -1){
        if(row.sent_at != null) row.backfilled_at = new Date();
        return true;
    }
    if(sql.indexOf('SET finalized_at = NOW()') !== -1){
        if(row.sent_at != null && row.backfilled_at != null) row.finalized_at = new Date();
        return true;
    }
    if(sql.indexOf('SET rewarded_at = NOW()') !== -1){
        if(row.sent_at != null && row.backfilled_at != null && row.finalized_at != null)
            row.rewarded_at = new Date();
        return true;
    }
    return false;
}

function mkDb(opts){
    opts = opts || {};
    const seen = [];
    const archives = opts.archives || [];
    const rows = opts.rows || {};
    return { ...DB_METHODS, seen, archives,
        async doQuery(sql, params){
            params = params || [];
            seen.push({ sql, params });
            if(opts.failArchiveReads && sql.indexOf('FROM anchor_published_archives') !== -1)
                throw new Error('db down');
            if(sql.indexOf('SELECT network, batch_seq') === 0 && sql.indexOf('anchor_published_archives') !== -1){
                return archives.filter(r => r.network === params[0] && r.settled_at == null)
                    .sort((a, b) => new Date(b.intent_at) - new Date(a.intent_at)).slice(0, 1)
                    .map(r => Object.assign({}, r));
            }
            if(sql.indexOf('INSERT INTO anchor_published_archives') !== -1){
                let row = archives.find(r => r.network === params[0] && r.batch_seq === params[1]);
                if(!row){ row = { network: params[0], batch_seq: params[1] }; archives.push(row); }
                row.intent_at = new Date(); row.sent_at = null; row.txid = null; row.settled_at = null;
                row.backfilled_at = null; row.finalized_at = null; row.rewarded_at = null;
                row.send_json = params.length > 3 ? params[3] : null;
                if(params.length > 2) row.resume_json = params[2];
                row.record_at = row.intent_at; row.search_json = null;
                return [];
            }
            if(sql.indexOf('UPDATE anchor_published_archives SET send_json') !== -1){
                const row = archives.find(r => r.network === params[1] && r.batch_seq === params[2] && r.settled_at == null);
                if(row) row.send_json = params[0];
                return { affectedRows: row ? 1 : 0 };
            }
            if(sql.indexOf('UPDATE anchor_published_archives SET txid') !== -1){
                for(const r of archives)
                    if(r.network === params[1] && r.batch_seq === params[2]){ r.txid = params[0]; r.sent_at = new Date(); }
                return [];
            }
            if(applyArchiveRecord(archives, sql, params) || applyArchiveProgress(archives, sql, params)) return [];
            if(sql.indexOf('AS archived_in_batch') !== -1) return opts.rowsInOtherBatch ? [] : [{ archived_in_batch: 1 }];
            if(sql.indexOf('DELETE FROM anchor_published_archives') !== -1){
                for(let i = archives.length - 1; i >= 0; i--){
                    const r = archives[i];
                    if(r.network === params[0] && r.batch_seq === params[1] && r.sent_at == null) archives.splice(i, 1);
                }
                return [];
            }
            for(const frag of Object.keys(rows)) if(sql.indexOf(frag) !== -1) return rows[frag];
            return [];
        }
    };
}

function mkPub(db){
    const identity = new ValidatorIdentity('11'.repeat(32));
    const pub = new StateAnchorPublisher({
        db, network: 'regtest', p2pConfig: {}, getIdentity: () => identity,
        getPeerManager: () => ({ on(){}, removeListener(){}, broadcast(){} }),
        rewardTracker: { anchorReward: '10.00000000', resolveSourceByPubkey: async pk => 'src_' + pk.substring(0, 8) },
        resolveBtcLatestBlock: async () => BLOCK
    });
    pub.chunkRetryDelayMs = 1;
    pub.ambiguousPollDelayMs = 1;
    pub.ambiguousPollAttempts = 1;
    pub.peerManager = null;
    pub.getActiveOraclePublishPubkeys = async () => [identity.getPubkeyHex().toLowerCase()];
    pub.getArchivePublishPubkeys = block => pub.getActiveOraclePublishPubkeys(block);
    pub.recordReward = () => {};
    pub.runArchiveAttestationRound = async () => ({ met: false, sigs: [] });
    return { pub, identity };
}

function mkRound(pub, identity, broadcastFn, batchSeq, chunks){
    chunks = chunks || ['x'];
    const cp = pub.cpFromRow(CP_ROW);
    const canonical = pub.archiveCanonical(cp, batchSeq, 1, 'deadbeef', chunks.length);
    return {
        cp, batchSeq, crc: 'deadbeef', count: 1, canonical,
        b64: chunks.join(''), chunks, signer: { broadcastFn }, quorum: 1, weighted: false,
        matchIds: [{ match_id: MATCH_ROW.match_id, status: 'finalized' }], callIds: [], rewardIds: [],
        validators: [{ pubkey: identity.getPubkeyHex().toLowerCase(), source: 'src', weight: '1' }],
        signatures: new Map([[identity.getPubkeyHex().toLowerCase(), identity.sign(canonical)]]),
        done: true, timer: null
    };
}

const ARCHIVE_ROWS = {
    'FROM cross_chain_matches WHERE network = ? AND (batch_seq IS NULL': [MATCH_ROW],
    'FROM state_checkpoints': [CP_ROW],
    'COALESCE(GREATEST(': [{ next_seq: 7 }]
};

async function seedSavedIntent(chunks){
    const db = mkDb({ rows: ARCHIVE_ROWS });
    const first = mkPub(db);
    const round = mkRound(first.pub, first.identity, async () => ({ txid: 'first-head' }), 7,
        chunks || ['head-body', 'chunk-one']);
    first.pub.broadcastArchiveChunks = async () => { throw new Error('process stopped after head'); };
    try { await first.pub.publishArchive(round); } catch(e){ /* restart below */ }
    db.archives[0].intent_at = new Date(Date.now() - 60000);
    return { db, marker: db.archives[0] };
}

function prepareResume(pub, onFinalized){
    pub.dogeAddress = 'Dpub1';
    pub.indexers = { DOGE: { url: 'http://indexer.invalid' } };
    pub.indexerCall = async () => ({
        exists: true, status: 'valid', txid: 'first-head',
        match_batch_seq: 7, total_chunks: 1, chunks_present: [0]
    });
    pub.peerManager = { broadcast: onFinalized || (() => {}) };
}

function sqlHits(db, needle){ return db.seen.filter(q => q.sql.indexOf(needle) !== -1); }
const live = extra => Object.assign({
    network: 'regtest', batch_seq: 3, txid: null, intent_at: new Date(), sent_at: null,
    settled_at: null, backfilled_at: null, finalized_at: null, rewarded_at: null
}, extra || {});

module.exports = {
    BLOCK, ARCHIVE_ROWS, DB_METHODS, noUtxosNeverSent, mkDb, mkPub, mkRound,
    seedSavedIntent, prepareResume, sqlHits, live
};
