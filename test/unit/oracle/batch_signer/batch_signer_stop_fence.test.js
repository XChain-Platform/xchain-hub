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

const { expect, buildMesh, baseRounds } = require('../oracle_batch_signer.test.js');

let mesh;

function heldResult(value) {
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    return { entered, release, run: async () => { enter(); await held; return value; } };
}

describe('OracleBatchSigner stop fence', function () {
    afterEach(function () {
        if (mesh) mesh.stop();
        mesh = null;
    });

    it('does not open a signing round after stop interrupts set resolution', async function () {
        mesh = buildMesh(4);
        const node = mesh.nodes[0];
        const validators = mesh.pubkeys.map(pubkey => ({ pubkey, amount: '1' }));
        const resolution = heldResult(validators);
        node.signer.resolvePriceSet = resolution.run;

        const signing = node.signer.collectBatchSignatures(100, 105, 5005, baseRounds());
        await resolution.entered;
        node.signer.stop();
        resolution.release();

        expect((await signing).met).to.equal(false);
        expect(node.sent.filter(message => message.type === 'XPRICEB_SIGN_REQ')).to.deep.equal([]);
        expect(node.signer.getStats().batchSignRoundActive).to.equal(false);
    });

    it('does not answer a fill request after stop interrupts the database read', async function () {
        mesh = buildMesh(2);
        const node = mesh.nodes[1];
        const derived = heldResult(baseRounds());
        node.signer.deriveWindow = derived.run;
        const request = node.signer.handleFillReq({
            sig_pubkey: mesh.pubkeys[0],
            data: { first_round: 100, last_round: 105 }
        });
        await derived.entered;
        node.signer.stop();
        derived.release();
        await request;

        expect(node.sent.filter(message => message.type === 'XPRICEB_FILL')).to.deep.equal([]);
    });

    it('allows signing again after an explicit restart', async function () {
        mesh = buildMesh(1);
        const signer = mesh.nodes[0].signer;
        signer.stop();
        expect((await signer.collectBatchSignatures(100, 105, 5005, baseRounds())).met).to.equal(false);

        signer.start();
        expect((await signer.collectBatchSignatures(100, 105, 5005, baseRounds())).met).to.equal(true);
    });
});
