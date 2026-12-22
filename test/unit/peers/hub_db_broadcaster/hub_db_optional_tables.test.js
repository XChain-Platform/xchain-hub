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

// The anchored row store rides the mirror feed as optional tables at an unchanged hub
// schema version. A subscriber that never names them (every consumer built before them)
// must see the same ready frame and the same live stream as before; one that names them
// gets their ceilings, their rows and an optional_tables list naming what this hub serves.

const sinon = require('sinon');
const { expect } = require('chai');
const proxyquire = require('proxyquire');
const { DB_METHODS } = require('../../../helpers/mockHub');
const { HUB_SCHEMA_VERSION } = require('../../../../src/hub_schema_version.js');
const { requestedOptionalTables } = require('../../../../src/peers/hub_db/optional_tables.js');

const INSTANCE = 'de305d54-75b4-431b-adb2-eb6b9e546014';
const OPT_IN = '/hub-db/subscribe?optional=anchor_root_batches,anchor_root_rows';
const BEFORE_KEYS = ['price_snapshots', 'oracle_prices', 'cross_chain_matches', 'capability_snapshots',
    'state_checkpoints', 'anchor_reward_attestations', 'cross_chain_calls', 'bridge_transfers',
    'policy_snapshots', 'list_snapshots', 'attestation_responses', 'remote_token_snapshots'];

function makeWs() {
    return { readyState: 1, bufferedAmount: 0, send: sinon.stub(), close: sinon.stub(), on: sinon.stub() };
}

function makeBroadcaster(queries) {
    const HubDbBroadcaster = proxyquire('../../../../src/peers/hub_db_broadcaster', { ws: { OPEN: 1 } });
    const db = {
        ...DB_METHODS,
        doQuery: sinon.stub().callsFake(async sql => {
            queries.push(String(sql));
            if (String(sql).includes('SELECT value FROM consensus_state')) return [{ value: INSTANCE }];
            return [{ max_id: 29 }];
        })
    };
    return new HubDbBroadcaster({}, db);
}

function sentFrames(ws) {
    return ws.send.getCalls().map(call => JSON.parse(call.args[0]));
}

describe('hub DB optional mirror tables: a subscriber that does not ask', function () {
    afterEach(() => sinon.restore());

    it('gets the pre-existing ready frame keys, no optional_tables and no root ceiling reads', async function () {
        const queries = [];
        const broadcaster = makeBroadcaster(queries);
        const ws = makeWs();
        await broadcaster.addSubscriber(ws, { url: '/hub-db/subscribe', socket: { remoteAddress: '10.0.0.1' } });
        const ready = sentFrames(ws)[0];
        expect(ready.type).to.equal('ready');
        expect(Object.keys(ready.max_ids).sort()).to.deep.equal(BEFORE_KEYS.slice().sort());
        expect(ready).to.not.have.property('optional_tables');
        expect(queries.some(sql => sql.includes('anchor_root'))).to.equal(false);
        broadcaster.stop();
    });

    it('receives no anchored root row while other tables still stream to it', async function () {
        const broadcaster = makeBroadcaster([]);
        const plain = makeWs();
        await broadcaster.addSubscriber(plain, { url: '/hub-db/subscribe', socket: { remoteAddress: '10.0.0.2' } });
        plain.send.resetHistory();
        broadcaster.broadcastRow({ table: 'anchor_root_batches', row: { id: 1, status: 'anchored' } });
        broadcaster.broadcastRow({ table: 'anchor_root_rows', row: { id: 1, leaf_index: 0 } });
        broadcaster.broadcastRow({ table: 'state_checkpoints', row: { id: 3 } });
        expect(sentFrames(plain).map(f => f.table)).to.deep.equal(['state_checkpoints']);
        expect(sentFrames(plain)[0].schema_version).to.equal(HUB_SCHEMA_VERSION);
        expect(broadcaster.getSubscriberCountFor('anchor_root_batches')).to.equal(0);
        expect(broadcaster.getSubscriberCountFor('state_checkpoints')).to.equal(1);
        broadcaster.stop();
    });

    it('is not dropped by a resync scoped to an optional table', async function () {
        const broadcaster = makeBroadcaster([]);
        const plain = makeWs();
        const asked = makeWs();
        await broadcaster.addSubscriber(plain, { url: '/hub-db/subscribe', socket: { remoteAddress: '10.0.0.3' } });
        await broadcaster.addSubscriber(asked, { url: OPT_IN, socket: { remoteAddress: '10.0.0.4' } });
        expect(broadcaster.dropAllForResync('anchor_root mirror gap', 'anchor_root_batches')).to.equal(1);
        expect(plain.close.called).to.equal(false);
        expect(asked.close.calledOnce).to.equal(true);
        expect(broadcaster.getSubscriberCount()).to.equal(1);
        broadcaster.stop();
    });
});

describe('hub DB optional mirror tables: a subscriber that asks', function () {
    afterEach(() => sinon.restore());

    it('gets anchored ceilings and an optional_tables list at the unchanged schema version', async function () {
        const queries = [];
        const broadcaster = makeBroadcaster(queries);
        const ws = makeWs();
        await broadcaster.addSubscriber(ws, { url: OPT_IN, socket: { remoteAddress: '10.0.1.1' } });
        const ready = sentFrames(ws)[0];
        expect(ready.optional_tables).to.deep.equal(['anchor_root_batches', 'anchor_root_rows']);
        expect(ready.max_ids).to.include({ anchor_root_batches: 29, anchor_root_rows: 29 });
        expect(queries.find(sql => sql.includes('FROM anchor_root_batches'))).to.include("status = 'anchored'");
        expect(queries.find(sql => sql.includes('MAX(r.id)'))).to.include("b.status = 'anchored'");
        expect(HUB_SCHEMA_VERSION).to.equal(11);
        broadcaster.stop();
    });

    it('receives the anchored batch and its leaves in broadcast order', async function () {
        const broadcaster = makeBroadcaster([]);
        const ws = makeWs();
        await broadcaster.addSubscriber(ws, { url: OPT_IN, socket: { remoteAddress: '10.0.1.2' } });
        ws.send.resetHistory();
        broadcaster.broadcastRow({ table: 'anchor_root_batches', row: { id: 1, status: 'anchored' } });
        broadcaster.broadcastRow({ table: 'anchor_root_rows', row: { id: 1, leaf_index: 0 } });
        expect(sentFrames(ws).map(f => f.table)).to.deep.equal(['anchor_root_batches', 'anchor_root_rows']);
        expect(broadcaster.getSubscriberCountFor('anchor_root_rows')).to.equal(1);
        broadcaster.stop();
    });

    it('reads only known table names from the subscribe URL', function () {
        expect([...requestedOptionalTables({ url: '/hub-db/subscribe?optional=anchor_root_rows,users' })])
            .to.deep.equal(['anchor_root_rows']);
        expect([...requestedOptionalTables({ url: '/hub-db/subscribe?optional=anchor_root_rows&optional=anchor_root_batches' })])
            .to.deep.equal(['anchor_root_batches', 'anchor_root_rows']);
        expect(requestedOptionalTables({ url: '/hub-db/subscribe' }).size).to.equal(0);
        expect(requestedOptionalTables(undefined).size).to.equal(0);
    });
});
