'use strict';

// One simulated DOGE network for the archive send tests: a mempool, a chain, the encoder
// calls the hub makes against them, and the indexer view of mined archive heads.

const crypto = require('crypto');

const ADDRESS = 'Dpub1';
const PARENT = 'ab'.repeat(32);

function txidOf(hex){
    const once = crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest();
    return crypto.createHash('sha256').update(once).digest().reverse().toString('hex');
}

// A minimal one-input, one-output transaction; the salt keeps two builds distinct.
function signedTx(parent, salt){
    const value = Buffer.alloc(8);
    value.writeUInt32LE(salt);
    return Buffer.concat([
        Buffer.from('01000000', 'hex'), Buffer.from([1]), Buffer.from(parent, 'hex').reverse(),
        Buffer.alloc(4), Buffer.from([0]), Buffer.from('ffffffff', 'hex'),
        Buffer.from([1]), value, Buffer.from([1, 0x51]), Buffer.alloc(4)
    ]).toString('hex');
}

function nodeRejects(reason){
    const e = new Error('Encoder RPC error: ' + reason);
    e.rpcCode = -32010;
    e.rpcData = { reason: 'NODE_REJECTED', node_code: -25, node_reason: reason };
    return e;
}

function lostReply(){ return Object.assign(new Error('timeout of 180000ms exceeded'), { code: 'ECONNABORTED' }); }

class DogeNetwork {
    constructor(){
        this.mempool = new Map();     // txid -> hex
        this.chain = new Set([PARENT]);
        this.heights = new Map([[PARENT, 900]]);
        this.indexerLag = 0;          // blocks the DOGE indexer is behind the node
        this.hideChange = false;      // true: no output of an unconfirmed transaction is listed
        this.spentParents = new Set();
        this.heads = [];              // mined archive heads as the indexer reports them
        this.meta = new Map();        // txid -> { seq, crc, count, chunks }
        this.paidHeads = [];          // distinct archive heads that ever reached the node
        this.resent = [];
        this.tip = 1000;
        this.salt = 1;
        this.fail = null;             // step name at which the signer loses its reply or dies
        this.encoder = {
            getTxStatus: async txid => ({ status: this.mempool.has(txid) ? 'mempool' : (this.chain.has(txid) ? 'chain' : 'unknown') }),
            broadcastTx: async hex => { this.resent.push(txidOf(hex)); return { txid: this.accept(hex) }; },
            getTxBlock: async txid => (this.heights.has(txid) ? { block_height: this.heights.get(txid) } : null),
            getUtxos: async () => this.utxos()
        };
    }

    utxos(){
        const waiting = this.hideChange ? [] : Array.from(this.mempool.keys());
        return [{ txid: PARENT, vout: 9, value: '100000000000', confirmations: this.tip - 900 + 1 }]
            .concat(waiting.map(txid => ({ txid, vout: 1, value: '1', confirmations: 0 })));
    }

    accept(hex){
        const parent = Buffer.from(hex.slice(10, 74), 'hex').reverse().toString('hex');
        if(this.spentParents.has(parent)) throw nodeRejects('INPUTS_MISSING_OR_SPENT');
        const txid = txidOf(hex);
        this.mempool.set(txid, hex);
        return txid;
    }

    // A signer module: a funding transaction and the reveal that carries the payload.
    signer(options){
        const reports = !(options && options.legacy);
        const broadcastFn = async (payload, opts) => {
            const parts = String(payload).split('|');
            const funding = signedTx(PARENT, this.salt++), reveal = signedTx(txidOf(funding), this.salt++);
            if(this.fail === 'before signing') throw Object.assign(new Error('stopped'), { neverSent: true });
            if(reports && opts && opts.beforeBroadcast) await opts.beforeBroadcast([funding, reveal]);
            if(this.fail === 'signed, nothing sent') throw lostReply();
            this.accept(funding);
            if(this.fail === 'funding sent') throw lostReply();
            const head = this.accept(reveal);
            if(parts[1] === '1'){
                this.paidHeads.push(head);
                this.meta.set(head, { seq: Number(parts[11]), count: Number(parts[12]), crc: parts[13], chunks: Number(parts[14]) });
            }
            if(this.fail === 'head sent') throw lostReply();
            return { txid: head };
        };
        broadcastFn.callsBeforeBroadcast = reports;
        return { encoder: this.encoder, broadcastFn };
    }

    mine(){
        this.tip++;
        for(const txid of this.mempool.keys()){
            this.chain.add(txid);
            this.heights.set(txid, this.tip);
            if(this.meta.has(txid)) this.heads.push(Object.assign({ txid }, this.meta.get(txid)));
        }
        this.mempool.clear();
    }

    drop(){ this.mempool.clear(); }

    async indexerCall(_coin, method, q){
        if(method === 'getlatestblock') return { block_index: this.tip - this.indexerLag };
        if(method !== 'getarchiveanchor' || q.author !== ADDRESS) return { exists: false };
        if(q.batch_crc32 === undefined){
            const seqs = this.heads.map(h => h.seq);
            return seqs.length ? { exists: true, match_batch_seq: Math.max(...seqs) } : { exists: false, match_batch_seq: null };
        }
        const head = this.heads.find(h => h.crc === q.batch_crc32 && h.count === q.match_count);
        return head ? { exists: true, status: 'valid', txid: head.txid, match_batch_seq: head.seq,
                        total_chunks: head.chunks, chunks_present: [0] } : { exists: false };
    }

    // Point a publisher at this network, with the default six hour marker lifetime.
    connect(pub){
        pub.dogeAddress = ADDRESS;
        pub.indexers = { DOGE: { url: 'http://indexer.invalid' } };
        pub.indexerCall = (...args) => this.indexerCall(...args);
        return pub;
    }
}

module.exports = { DogeNetwork, signedTx, txidOf, nodeRejects, lostReply, PARENT, ADDRESS };
