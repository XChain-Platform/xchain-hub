'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const { expect } = require('chai');
const StateAnchorPublisher = require('../../../../../src/anchor/publisher');
const ValidatorIdentity = require('../../../../../src/validators/identity');

function wire(pub, sender, publisher) {
    const d = {
        chain: 'BTC', network: 'regtest', reward_type: 'anchor_bundle',
        round_reference: 100, snapshot_block: 100, publisher,
        doge_anchor_txid: 'ab'.repeat(32), anchor_version: 0,
        block_index: 10, checkpoint_seq: 2,
        sig_pubkey: sender.getPubkeyHex().toLowerCase()
    };
    d.sig = sender.sign(pub.rewardFederationCanonical(d));
    return d;
}

function publisherWithSet(pubkeys) {
    const pub = new StateAnchorPublisher({ db: {}, getIdentity: () => null });
    pub.network = 'regtest';
    pub.resolveCapabilitySet = async () =>
        pubkeys.map(pubkey => ({ pubkey, source: pubkey, amount: '1' }));
    return pub;
}

describe('StateAnchorPublisher reward signing-set gate order', function () {
    it('preserves every signature and membership acceptance combination', async function () {
        const sender = new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex);
        const publisher = new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex);
        const senderKey = sender.getPubkeyHex().toLowerCase();
        const publisherKey = publisher.getPubkeyHex().toLowerCase();
        for(const signatureValid of [false, true]) {
            for(const senderMember of [false, true]) {
                for(const publisherMember of [false, true]) {
                    const keys = [];
                    if(senderMember) keys.push(senderKey);
                    if(publisherMember) keys.push(publisherKey);
                    const pub = publisherWithSet(keys);
                    const d = wire(pub, sender, publisherKey);
                    if(!signatureValid) d.doge_anchor_txid = 'cd'.repeat(32);
                    const result = await pub.federatedRewardSigningSet(
                        d, 'regtest', 100, senderKey, publisherKey);
                    const expected = signatureValid && senderMember && publisherMember;
                    expect(Boolean(result), JSON.stringify({ signatureValid, senderMember, publisherMember }))
                        .to.equal(expected);
                }
            }
        }
    });
});
