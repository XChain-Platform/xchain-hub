'use strict';

// Behavioral copy of xchain-indexer v1.0.10 validateArchiveRootParams. Keep this
// helper strict about the required key so hub tests cannot pass an indexer request
// that production rejects.
const UINT = /^(0|[1-9][0-9]*)$/;
const ROOT = /^[0-9a-f]{64}$/;

function integer(value, min) {
    const parsed = typeof value === 'string' && UINT.test(value) ? Number(value) : value;
    return Number.isSafeInteger(parsed) && parsed >= min;
}

function text(value, max, required) {
    return typeof value === 'string' && value.length <= max && (!required || value.length > 0);
}

function validateArchiveRootParams(params) {
    const p = params || {};
    if (!text(p.chain, 10, true) || !text(p.network, 20, true))
        return { ok: false, error: 'chain and network are required strings' };
    if (!integer(p.block_index, 0) || !integer(p.checkpoint_seq, 0))
        return { ok: false, error: 'block_index and checkpoint_seq must be non-negative integers' };
    if (typeof p.row_root !== 'string' || !ROOT.test(p.row_root))
        return { ok: false, error: 'row_root must be a 64-character lower-case hex string' };
    if (!integer(p.row_count, 1))
        return { ok: false, error: 'row_count must be a positive integer' };
    if (p.author !== undefined && p.author !== null && p.author !== '' &&
        !text(p.author, 120, false))
        return { ok: false, error: 'author must be a string address' };
    return { ok: true };
}

function archiveRootIndexerStub(reply) {
    const calls = [];
    const stub = async (coin, method, params) => {
        if (coin !== 'DOGE' || method !== 'getarchiveanchorbyroot')
            throw new Error('unexpected indexer call ' + coin + ':' + method);
        const verdict = validateArchiveRootParams(params);
        if (!verdict.ok) throw new Error(verdict.error);
        if (params.author != null && /^[0-9a-f]{64}$/i.test(params.author))
            throw new Error('archive-root author must be a DOGE address, not a validator pubkey');
        calls.push(params);
        return typeof reply === 'function' ? reply(params, calls.length - 1) : reply;
    };
    stub.calls = calls;
    return stub;
}

module.exports = { validateArchiveRootParams, archiveRootIndexerStub };
