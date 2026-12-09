'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('crypto');
const { expect } = require('chai');
const AttestationResponseMirror = require('../../../../src/attestation/response_mirror');

const PUBKEY = 'aa'.repeat(32);

function event(body){
    return {
        requestId: '11'.repeat(32), request: { block_index: 152000, action_index: 1 },
        providerId: 'http_get', responseBody: body, status: 'ok', meta: '200',
        effectiveTime: 1770000120, signatures: [{ pubkey: PUBKEY, sig: 'bb'.repeat(64) }]
    };
}

describe('attestation response producer and receiver body parity', function () {
    it('declines a body whose stored UTF-8 text cannot reproduce the signed bytes', function () {
        const mirror = new AttestationResponseMirror({ network: 'testnet' });
        expect(mirror.buildRow(event(Buffer.from([0x6f, 0x6b, 0xff])))).to.equal(null);
        expect(mirror.stats.skipped).to.equal(1);
    });

    it('keeps valid four-byte UTF-8 and hashes the original bytes', function () {
        const mirror = new AttestationResponseMirror({ network: 'testnet' });
        const body = Buffer.from('ok 😀', 'utf8');
        const row = mirror.buildRow(event(body));
        expect(row.response_payload).to.equal('ok 😀');
        expect(row.response_hash).to.equal(crypto.createHash('sha256').update(body).digest('hex'));
    });
});
