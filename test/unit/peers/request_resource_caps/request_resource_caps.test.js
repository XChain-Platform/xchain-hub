/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md.
 *
 ********************************************************************/

'use strict';

const { expect } = require('chai');
const PeerMessages = require('../../../../src/peers/gossip/messages.js');

function backedUpSocket(bufferedAmount) {
    return {
        readyState: 1,
        bufferedAmount,
        sends: [],
        closes: [],
        send(message) { this.sends.push(message); },
        close(code, reason) { this.closes.push([code, reason]); }
    };
}

describe('WebSocket request resource caps', function () {
    it('closes a gossip peer before adding to an over-cap send buffer', function () {
        const ws = backedUpSocket(9);
        PeerMessages.prototype.send.call({ config: { P2P_MAX_PAYLOAD: 8 } }, ws, 'message');
        expect(ws.sends).to.deep.equal([]);
        expect(ws.closes).to.deep.equal([[1008, 'Backpressure']]);
    });
});
