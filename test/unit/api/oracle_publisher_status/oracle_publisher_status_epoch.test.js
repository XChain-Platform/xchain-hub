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
 *********************************************************************/

'use strict';

const { expect } = require('chai');
const { buildOracleRpc } = require('../../../../src/api/rpc/oracle.js');

describe('getoraclepublisherstatus process epoch', function () {
    it('returns one stable hub-process epoch with every publisher snapshot', async function () {
        const hub = { oraclePublisher: { getStats: () => ({ corruptQueueLines: 2 }) } };
        const rpc = buildOracleRpc({ hub, hubConfig: {} });
        const first = await rpc.getoraclepublisherstatus({});
        const second = await rpc.getoraclepublisherstatus({});

        expect(first.processEpoch).to.match(/^[0-9a-f]{16}$/);
        expect(second.processEpoch).to.equal(first.processEpoch);
        expect(first.corruptQueueLines).to.equal(2);
    });
});
