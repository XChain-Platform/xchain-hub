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
 * XChain Hub - Encoder Client
 *
 * Minimal JSON-RPC 2.0 client for talking to the xchain-encoder REST API.
 * Used by OraclePublisher to construct, broadcast, and look up UTXOs for
 * PRICE v0 transactions on the DOGE chain. Pure axios, no SDK dependency.
 *
 ********************************************************************/

const axios = require('axios');

// Outer HTTP budget for one hub -> encoder JSON-RPC round trip. It must stay STRICTLY
// GREATER than the encoder's worst-case INNER budget, and the previous 30000 was exactly
// equal to it, which is a real failure and not a rounding concern.
//
// The encoder's per-node-RPC budget is NODE_RPC_TIMEOUT (xchain-encoder
// BlockchainConnector.js, default 30000), and the encoder cannot answer before its own
// RPC finishes. The longest sequential chain one broadcast_tx can run is five of those:
// chainName and the genesis lookup in the pre-send tier check, _sendRaw, an uncached
// chainName for the isRegtest gate on fee-cap recovery, then the retry _sendRaw. The
// encoder's worst case is 150000 and this budget leaves one hop of margin for the
// hub -> encoder network leg and the encoder's own work.
//
// create_tx has its own aggregate build deadline in the encoder, default 150000.
// Keep that deadline below this timeout so a deadline failure reaches the hub and
// the encoder releases claimed inputs. Changing either budget requires checking the other.
//
// Equality is what made this load-bearing rather than cosmetic: an axios abort carries no
// HTTP response and none of the never-sent error codes, so isAmbiguousSendError
// (lib/guards/idempotent_broadcast.js) correctly reads it as a POSSIBLY-LANDED broadcast, and the
// publishers then commit the spend reservation and dead-letter the round for manual
// on-chain verification. A client that cannot outlast the server it calls converts a
// healthy broadcast into operator work.
//
// The cost of erring long is bounded and the cost of erring short is not: every publisher
// that awaits this call already carries a sweep re-entrancy guard (OraclePublisher and
// AttestationPublisher `_sweeping`, the FullNodeChallengeRound.tick house convention), so
// a slow pass skips ticks rather than stacking overlapping money-path passes, and the
// round deadlines these effectors honour are counted in BLOCKS, not in this many ms.
//
// An operator who raises NODE_RPC_TIMEOUT past 36000 re-inverts this. There is
// deliberately no env override here: an env-only read would be a dead knob in an api.js
// child, where the house pattern is `process.env.X || cfg.X` and every one of the eight
// construction sites passes only (url, key). Making it configurable means threading it
// from those call sites, which is its own change.
const DEFAULT_ENCODER_TIMEOUT_MS = 180000;

// The encoder answers several failures with a non-2xx status AND a JSON-RPC error
// body carrying the actual reason (401 -32001 Unauthorized, 429 -32029 Too many
// requests, 400 -32600 Batch too large). axios rejects on those before the
// response.data.error check below ever runs, so every publisher surface logged the
// bare 'Request failed with status code 429' and lost the one thing an operator
// needs: whether the encoder is misconfigured, shedding load, or being handed an
// oversized batch. Unwrap the body the way CapabilitySnapshot.onFetchError does.
//
// Two constraints, both load-bearing:
//   - RETHROW THE SAME OBJECT, never a fresh Error. isAmbiguousSendError
//     (lib/guards/idempotent_broadcast.js) reads e.response.status, and so do the
//     dead-letter records; a wrapper drops both.
//   - Rewrite the message ONLY below status 500. That classifier reads an
//     'Encoder RPC error' message as a definitive rejection that is safe to
//     re-broadcast. A 5xx may already have reached the coin node, so prefixing one
//     would turn an ambiguous send into a retry and risk a double spend. 5xx
//     messages therefore pass through untouched.
//
// Both branches also mirror the encoder's STRUCTURED error onto the thrown
// error as `rpcCode` and `rpcData`. The call site adds `rpcMethod`, so retry
// classifiers can distinguish build failures from an uncertain broadcast.
// create_tx and create_envelope_cancel_tx
// answer their operational failures (no UTXOs, insufficient funds, missing
// change address, tracker unavailable) with code -32010 and a stable
// machine-readable `data.reason`, and that field exists precisely so a caller
// can branch on the condition instead of matching substrings of a message that
// is free to be reworded. Attached ADDITIVELY (own properties on the same
// object, message and `response` untouched) so the classifier rules above are
// unaffected, and named `rpcData` rather than `data` so it can never be
// confused with an axios response body.
// ("Both branches" are unwrapTransportError and resultOrRpcError below.)
function unwrapTransportError(err) {
    let rpcErr = err && err.response && err.response.data && err.response.data.error;
    if (rpcErr && Number(err.response.status) < 500) {
        err.message = 'Encoder RPC error: ' + (rpcErr.message || JSON.stringify(rpcErr));
    }
    if (rpcErr) {
        err.rpcCode = rpcErr.code;
        err.rpcData = rpcErr.data;
    }
    return err;
}

// Remove request credentials before callers inspect or serialize the same error.
function stripTransportSecrets(err) {
    if (!err || typeof err !== 'object') return err;
    let headers = err.config && err.config.headers;
    if (headers && typeof headers === 'object') {
        if (typeof headers.delete === 'function') headers.delete('x-api-key');
        for (let key of Object.keys(headers)) {
            if (key.toLowerCase() === 'x-api-key') delete headers[key];
        }
    }
    delete err.request;
    if (err.response && typeof err.response === 'object') {
        delete err.response.config;
        delete err.response.request;
    }
    return err;
}

// The JSON-RPC result of an answered call, or a thrown 'Encoder RPC error' when the
// 2xx body carries an error.
function resultOrRpcError(response) {
    if (response.data && response.data.error) {
        let rpcErr = response.data.error;
        let e = new Error('Encoder RPC error: ' + (rpcErr.message || JSON.stringify(rpcErr)));
        e.rpcCode = rpcErr.code;
        e.rpcData = rpcErr.data;
        throw e;
    }
    return response.data ? response.data.result : null;
}

class EncoderClient {

    constructor(encoderUrl, apiKey, timeout) {
        this.encoderUrl = encoderUrl || '';
        this.apiKey     = apiKey || '';
        // Validated rather than bare-truthy, but a non-positive value deliberately falls
        // BACK rather than being honoured: axios reads timeout 0 as no timeout at all, so
        // an explicit 0 would disarm the budget entirely and wedge a publisher pass on a
        // hung encoder. This is the opposite call from a plain numeric knob, and for the
        // reason that only applies to timeouts.
        let requested = Number(timeout);
        this.timeout    = (Number.isFinite(requested) && requested > 0)
            ? requested : DEFAULT_ENCODER_TIMEOUT_MS;
        this._rpcId     = 0;
    }

    async call(method, params) {
        if (!this.encoderUrl) throw new Error('EncoderClient: encoderUrl not configured');
        let body = {
            jsonrpc: '2.0',
            method:  method,
            params:  params || {},
            id:      ++this._rpcId
        };
        let headers = { 'Content-Type': 'application/json' };
        if (this.apiKey) headers['x-api-key'] = this.apiKey;
        // A non-2xx answer's JSON-RPC error body is unwrapped onto the SAME thrown
        // object; the two constraints that shape it are at unwrapTransportError.
        let response;
        try {
            response = await axios.post(this.encoderUrl, body, { headers: headers, timeout: this.timeout });
        } catch (err) {
            stripTransportSecrets(err);
            let unwrapped = unwrapTransportError(err);
            unwrapped.rpcMethod = method;
            throw unwrapped;
        }
        try { return resultOrRpcError(response); }
        catch (err) {
            err.rpcMethod = method;
            throw err;
        }
    }

    // Fetch UTXOs for an address (proxies to UTXO tracker via encoder).
    // The live encoder wraps the list as { utxos: [...] } (the tracker's
    // get_utxos shape); unwrap it so callers can feed the result straight
    // into create_tx, which requires a bare array. Tolerates an already-bare
    // array (test stubs / older encoders).
    async getUtxos(address) {
        let result = await this.call('get_utxos', { address: address });
        if (result && Array.isArray(result.utxos)) return result.utxos;
        return result;
    }

    // Create an unsigned PSBT transaction with embedded data payload
    // params: { utxos, pubkey, data, change, encoding, fee, ... }
    async createTx(params) {
        return this.call('create_tx', params);
    }

    async broadcastTx(txHex) {
        return this.call('broadcast_tx', { tx_hex: txHex });
    }

    // Look up a transaction only when its id is in the encoder's canonical form.
    async getTxStatus(txid) {
        if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/.test(txid)) {
            throw new Error('EncoderClient: txid must be a 64-character lowercase hex string');
        }
        return this.call('get_tx_status', { txid: txid });
    }

    // The confirmed block holding a transaction ({ block_hash, block_height, sync }), or
    // null when the tracker has it in no block. Same canonical-txid rule as getTxStatus.
    async getTxBlock(txid) {
        if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/.test(txid)) {
            throw new Error('EncoderClient: txid must be a 64-character lowercase hex string');
        }
        return this.call('get_tx_block', { txid: txid });
    }

    // Hand a build's input claims back to the encoder. create_tx RESERVES the inputs it
    // selected and returns the receipt as `result.reservation` ({ id, ... }); selection
    // skips reserved inputs until the encoder's own 5-minute TTL expires. A pipeline that
    // abandons a successful build before broadcasting must therefore return the ticket, or
    // it holds a funded address hostage from every other publisher for that window.
    // Ownership is stamped into the ticket, so this can never free another caller's claims,
    // and the encoder answers rather than errors for an unknown, expired or
    // already-released id. Callers go through lib/encoder/encoder_reservation.abandonBuild.
    async releaseInputs(reservationId) {
        return this.call('release_inputs', { reservationId: reservationId });
    }
}

module.exports = EncoderClient;
