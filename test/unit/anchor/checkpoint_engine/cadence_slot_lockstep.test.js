'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const canonicalForms = require('../../../../src/anchor/checkpoint_engine/canonical_forms.js');
const StateCheckpointEngine = require('../../../../src/anchor/checkpoint_engine.js');

describe('checkpoint cadence slot lockstep', function () {
    afterEach(function () { sinon.restore(); });

    it('uses one canonical ranking for real leader and follower checks with duplicate mixed-case keys', function () {
        const slotSpy = sinon.spy(canonicalForms, 'cadenceSlot');
        const cases = [
            {
                validators: [
                    { pubkey: 'BB' }, { pubkey: 'aa' }, { pubkey: 'Aa' },
                    { pubkey: 'cC' }, { pubkey: 'bb' }
                ],
                pubkeys: ['aa', 'bb', 'cc']
            },
            {
                validators: [
                    { pubkey: 'fF' }, { pubkey: '0F' }, { pubkey: 'a0' },
                    { pubkey: '0f' }, { pubkey: 'A0' }
                ],
                pubkeys: ['0f', 'a0', 'ff']
            }
        ];

        for(const entry of cases){
            for(const snapshotBlock of [100, 101, 102]){
                const leaders = entry.pubkeys.filter(pubkey => {
                    const before = slotSpy.callCount;
                    const result = StateCheckpointEngine.prototype.leadsCadenceSlot.call({
                        identity: { getPubkeyHex: () => pubkey },
                        noteCadenceStall: sinon.spy(),
                        noteNotMySlot: () => false,
                        clearCadenceStall: () => {},
                        clearNotMySlot: () => {},
                        _notMySlotTicks: 0
                    }, snapshotBlock, entry.validators);
                    expect(slotSpy.callCount).to.equal(before + 1);
                    return result;
                });
                expect(leaders).to.deep.equal([entry.pubkeys[snapshotBlock % entry.pubkeys.length]]);

                for(const myPubkey of entry.pubkeys){
                    const before = slotSpy.callCount;
                    const follows = StateCheckpointEngine.prototype.followsCadenceLeader.call({
                        observerHold: () => false,
                        noteCosignDecline: sinon.spy()
                    }, entry.validators, leaders[0], myPubkey, { snapshot_block: snapshotBlock });
                    expect(slotSpy.callCount).to.equal(before + 1);
                    expect(follows).to.equal(true);
                }
            }
        }
    });
});
