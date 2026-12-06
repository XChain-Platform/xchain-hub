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

function request(pubkey) {
    return { sig_pubkey: pubkey, data: { first_round: 100, last_round: 105 } };
}

function fills(node) {
    return node.sent.filter(message => message.type === 'XPRICEB_FILL');
}

describe('OracleBatchSigner fill request gate', function () {
    afterEach(function () {
        if (mesh) mesh.stop();
        mesh = null;
    });

    it('answers only when requester and responder are price capable', async function () {
        mesh = buildMesh(3);
        const node = mesh.nodes[2];
        node.signer.resolvePriceSet = async () => mesh.pubkeys.slice(0, 2).map(pubkey => ({ pubkey }));
        await node.signer.handleFillReq(request(mesh.pubkeys[0]));
        expect(fills(node)).to.deep.equal([]);

        node.signer.resolvePriceSet = async () => mesh.pubkeys.map(pubkey => ({ pubkey }));
        await node.signer.handleFillReq(request(mesh.pubkeys[0]));
        expect(fills(node)).to.have.length(1);
        expect(fills(node)[0].data.held).to.deep.equal([100, 101, 102, 103, 104, 105]);
    });

    it('does not return non-empty data to a requester outside the price set', async function () {
        mesh = buildMesh(2);
        const node = mesh.nodes[1];
        node.signer.resolvePriceSet = async () => [{ pubkey: mesh.pubkeys[1] }];
        await node.signer.handleFillReq(request(mesh.pubkeys[0]));
        expect(fills(node)).to.deep.equal([]);
    });

    it('keeps an empty absence reply available', async function () {
        mesh = buildMesh(2);
        const node = mesh.nodes[1];
        node.signer.deriveWindow = async () => [];
        await node.signer.handleFillReq(request(mesh.pubkeys[0]));
        expect(fills(node)).to.have.length(1);
        expect(fills(node)[0].data).to.include({ first_round: 100, last_round: 105 });
        expect(fills(node)[0].data.rounds).to.deep.equal([]);
    });

    it('bounds database work per sender', async function () {
        mesh = buildMesh(2);
        const node = mesh.nodes[1];
        let reads = 0;
        node.signer.deriveWindow = async () => { reads++; return baseRounds(); };
        node.signer.resolvePriceSet = async () => mesh.pubkeys.map(pubkey => ({ pubkey }));
        for (let i = 0; i < 12; i++) {
            await node.signer.handleFillReq(request(mesh.pubkeys[0]));
        }
        expect(reads).to.equal(8);
        expect(fills(node)).to.have.length(8);
    });
});
