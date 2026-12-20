'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// A signed archive row refusal names the row kind it refuses. An inherited
// Object.prototype name, or an archive body field that is not a row list, must read as
// an unknown kind: the refusal is tallied like any other unmatched key, never thrown on.
const { expect } = require('chai');
const sinon = require('sinon');
const quarantineMethods = require('../../../../../../src/anchor/publisher/archive/quarantine.js');
const signMethods = require('../../../../../../src/anchor/publisher/archive/sign.js');

const ID_B = 'b'.repeat(64);
const INHERITED = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'];

function publisher() {
    return {
        archiveRowKey: quarantineMethods.archiveRowKey,
        quarantineArchiveRows: sinon.stub().resolves(),
        _archiveRound: null,
        _leaderRetryDue: false
    };
}

function round() {
    return {
        batchSeq: 9, cp: { network: 'testnet' }, weighted: false, quorum: 2,
        validators: ['a', 'b', 'c'].map(pubkey => ({ pubkey })), signatures: new Map(),
        archiveBody: { network: 'testnet', batch_seq: 9, bridge_transfers: [{ transfer_id: ID_B }] },
        rowRefusals: new Map(), done: false, timer: null
    };
}

async function refuseTwice(pub, r, kind) {
    const refused = [{ kind, key: ID_B, reason: 'bad' }];
    await signMethods.recordArchiveRowRefusal.call(pub, r, 'a', refused);
    await signMethods.recordArchiveRowRefusal.call(pub, r, 'b', refused);
}

describe('archive row refusal kind lookup', function () {
    it('archiveRowKey reads an inherited kind as unknown', function () {
        for (const kind of INHERITED) {
            let key;
            expect(() => { key = quarantineMethods.archiveRowKey(kind, { transfer_id: ID_B }); }, kind).to.not.throw();
            expect(key, kind).to.equal(null);
        }
    });

    it('tallies an inherited or non-list kind like an unmatched key', async function () {
        for (const kind of INHERITED.concat(['network', 'batch_seq'])) {
            const pub = publisher();
            const r = round();
            await refuseTwice(pub, r, kind);
            expect(pub.quarantineArchiveRows.calledOnce, kind).to.equal(true);
            expect(pub.quarantineArchiveRows.firstCall.args[1][0].row, kind).to.deep.equal({});
            expect(r.done, kind).to.equal(true);
        }
    });

    it('still finds the refused row for an honest kind', async function () {
        const pub = publisher();
        const r = round();
        await refuseTwice(pub, r, 'bridge_transfers');
        expect(pub.quarantineArchiveRows.firstCall.args[1][0].row).to.deep.equal({ transfer_id: ID_B });
        expect(quarantineMethods.archiveRowKey('bridge_transfers', { transfer_id: ID_B })).to.equal(ID_B);
    });
});
