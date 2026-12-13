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
 * XChain Hub - AttestationPublisher unit tests
 *
 * Covers: the chain-era re-publish riding the same BTC signer the live path uses,
 * including a v7 an earlier hub sent on DOGE, and the refusal of a hook wired for
 * another coin.
 *
 ********************************************************************/

'use strict';

const fs    = require('fs');
const os    = require('os');
const path  = require('path');
const sinon = require('sinon');
const { expect } = require('chai');
const AttestationPublisher = require('../../../../../src/attestation/publisher');
const { buildSignerHooks, applySignerHooks } = require('../../../../../src/lib/signer_loader.js');
const { DB_METHODS } = require('../../../../helpers/mockHub.js');

const MY_PUB = 'aa'.repeat(32);

function makePublisher(db) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attest-pub-btc-route-'));
    const pub = new AttestationPublisher({
        getIdentity: () => ({ getPubkeyHex: () => MY_PUB }),
        p2pConfig: { HUB_DATA_DIR: dataDir },
        attestationConsensus: null,
        network: 'regtest',
        db
    });
    pub.queuePath = path.join(dataDir, 'attestation-queue.jsonl');
    return pub;
}

// A marker table holding one confirmed publication, enough for the sweep's gate.
function confirmedMarkerDb(rid, txid) {
    const rows = [{ request_id: rid, txid, sent_at: new Date(), sent_statuses: 'ok', intent_status: null }];
    return { rows, db: { ...DB_METHODS, doQuery: async (sql, params) => {
        if (/^SELECT/.test(sql)) return /WHERE request_id/.test(sql) ? rows.filter(r => r.request_id === params[0]) : rows.slice();
        if (/^UPDATE/.test(sql) && /sent_at/.test(sql)) {
            const row = rows.find(r => r.request_id === params[3]);
            if (row) { row.txid = params[0]; row.intent_status = null; }
        }
        return {};
    } } };
}

function signerModule(chains) {
    const calls = [];
    return { calls, chains, walletSign: async () => '00',
             broadcast: async (payload, opts) => { calls.push({ payload, opts }); return { txid: 'cd'.repeat(32) }; } };
}

describe('AttestationPublisher: chain-era BTC route', function () {
    afterEach(function () { sinon.restore(); });

    it('re-publishes on the BTC signer a pending v7 whose marked txid (sent on DOGE) BTC does not know', async function () {
        const rid = 'e7'.repeat(32);
        const dogeTxid = 'ab'.repeat(32);
        const { rows, db } = confirmedMarkerDb(rid, dogeTxid);
        const pub = makePublisher(db);
        const btc = signerModule(['BTC']);
        expect(applySignerHooks(pub, buildSignerHooks(btc, 'btc-signer'), 'BTC')).to.equal(true);
        const getTxStatus = sinon.stub().resolves({ status: 'unknown' });
        pub.setEncoder({ getTxStatus });
        sinon.stub(pub, 'fetchPendingRequestIds').resolves(new Set([rid]));
        fs.writeFileSync(pub.queuePath, JSON.stringify({ ts: Date.now() - 600000, requestId: rid,
            wire: 'ATTEST|7|' + rid, status: 'ok', requestBlock: 1, responsible: [MY_PUB], leaderPubkey: MY_PUB }) + '\n');

        await pub.processQueue();

        expect(getTxStatus.calledOnceWithExactly(dogeTxid)).to.equal(true);
        expect(btc.calls).to.deep.equal([{ payload: 'ATTEST|7|' + rid, opts: { chain: 'BTC' } }]);
        expect(rows[0].txid).to.equal('cd'.repeat(32));
    });

    it('never hands a queued response to a hook wired for DOGE', async function () {
        const rid = 'e8'.repeat(32);
        const pub = makePublisher({ ...DB_METHODS, doQuery: async () => [] });
        const doge = signerModule(['DOGE']);
        pub.setBroadcastHook((payload) => doge.broadcast(payload), 'DOGE');
        sinon.stub(pub, 'fetchPendingRequestIds').resolves(new Set([rid]));
        fs.writeFileSync(pub.queuePath, JSON.stringify({ ts: Date.now() - 600000, requestId: rid,
            wire: 'ATTEST|7|' + rid, status: 'ok', requestBlock: 1, responsible: [MY_PUB], leaderPubkey: MY_PUB }) + '\n');

        expect(pub.getBroadcaster()).to.equal(null);
        await pub.processQueue();

        expect(doge.calls).to.have.length(0);
    });

    it('reports the missing BTC route only while the chain era is armed and the publisher is on', function () {
        const pub = makePublisher(null);
        pub.encoder = null;
        expect(pub.chainEraBroadcastGap()).to.match(/HUB_BTC_SIGNER_MODULE/).and.match(/BTC_ENCODER_URL/);

        pub.enabled = false;
        expect(pub.chainEraBroadcastGap()).to.equal(null);

        pub.enabled = true;
        sinon.stub(pub, 'chainEraArmed').returns(false);
        expect(pub.chainEraBroadcastGap()).to.equal(null);
    });
});
