'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// An in-memory stand-in for the two root-store tables that answers exactly the
// statements src/db/anchor_root.js issues, with AUTO_INCREMENT ids and the column
// charsets read from the DDL files. A utf8mb3 text column keeps what MariaDB keeps
// in non-strict mode: the value cut at its first 4-byte character.

const fs = require('fs');
const path = require('path');
const anchorRoot = require('../../../../../src/db/anchor_root.js');

const SQL_DIR = path.join(__dirname, '..', '..', '..', '..', '..', 'src', 'sql');
const TEXT_COLUMNS = { anchor_root_batches: ['body_json'], anchor_root_rows: ['row_key', 'row_json'] };

function declaredCharsets(table, overrides) {
    const ddl = fs.readFileSync(path.join(SQL_DIR, table + '.sql'), 'utf8');
    const out = {};
    for (const column of TEXT_COLUMNS[table]) {
        const line = ddl.split('\n').find(l => new RegExp('^\\s*' + column + '\\s').test(l)) || '';
        const m = /CHARACTER SET (\w+)/i.exec(line);
        out[column] = (overrides && overrides[column]) || (m ? m[1].toLowerCase() : 'utf8');
    }
    return out;
}

function stored(value, charset) {
    if (typeof value !== 'string' || charset === 'utf8mb4') return value;
    const cut = Array.from(value).findIndex(ch => Buffer.byteLength(ch, 'utf8') > 3);
    return cut === -1 ? value : Array.from(value).slice(0, cut).join('');
}

const BATCH_FIELDS = ['network', 'chain', 'block_index', 'checkpoint_seq',
    'row_root', 'author', 'batch_seq', 'row_count', 'match_count',
    'body_json', 'status', 'anchor_txid', 'doge_block'];
const ROW_FIELDS = ['network', 'row_root', 'leaf_index', 'kind', 'row_key', 'row_json', 'leaf_hash'];

function upsertBatch(state, args) {
    const row = Object.fromEntries(BATCH_FIELDS.map((f, i) => [f, args[i]]));
    row.body_json = stored(row.body_json, state.charsets.anchor_root_batches.body_json);
    const held = state.batches.find(b => b.network === row.network && b.row_root === row.row_root);
    if (!held) { state.batches.push({ id: ++state.batchId, ...row }); return; }
    const was = held.status;
    if (was !== 'anchored') {
        if (row.status === 'anchored') held.status = 'anchored';
        else if (!(was === 'signed' && ['proposed', 'abandoned'].includes(row.status))) held.status = row.status;
    }
    if (row.status === 'anchored') { held.author = row.author; held.batch_seq = row.batch_seq; }
    if (held.chain == null && row.chain != null) held.chain = row.chain;
    if (held.block_index == null && row.block_index != null) held.block_index = row.block_index;
    if (held.checkpoint_seq == null && row.checkpoint_seq != null) held.checkpoint_seq = row.checkpoint_seq;
    if (row.anchor_txid != null) held.anchor_txid = row.anchor_txid;
    if (row.doge_block != null) held.doge_block = row.doge_block;
}

function insertRows(state, args) {
    for (let i = 0; i < args.length; i += ROW_FIELDS.length) {
        const row = Object.fromEntries(ROW_FIELDS.map((f, j) => [f, args[i + j]]));
        row.row_key = stored(row.row_key, state.charsets.anchor_root_rows.row_key);
        row.row_json = stored(row.row_json, state.charsets.anchor_root_rows.row_json);
        if (state.rows.some(r => r.network === row.network && r.row_root === row.row_root &&
            r.leaf_index === row.leaf_index)) continue;
        state.rows.push({ id: ++state.rowId, ...row });
    }
}

function anchoredRoots(state) {
    return new Set(state.batches.filter(b => b.status === 'anchored').map(b => b.network + '|' + b.row_root));
}

function answer(state, sql, args) {
    const byRoot = (list, network, root) => list.filter(r => r.network === network && r.row_root === root);
    if (/FOR UPDATE$/.test(sql)) return byRoot(state.batches, args[0], args[1]).map(b => ({ ...b }));
    if (/^DELETE FROM anchor_root_rows/.test(sql)) {
        state.rows = state.rows.filter(r => !(r.network === args[0] && r.row_root === args[1])); return {};
    }
    if (/^DELETE FROM anchor_root_batches/.test(sql)) {
        state.batches = state.batches.filter(b => !(b.network === args[0] && b.row_root === args[1] &&
            b.status !== 'anchored')); return {};
    }
    if (/^INSERT INTO anchor_root_batches/.test(sql)) { upsertBatch(state, args); return {}; }
    if (/^INSERT IGNORE INTO anchor_root_rows/.test(sql)) { insertRows(state, args); return {}; }
    if (/^UPDATE anchor_root_batches SET anchor_txid/.test(sql)) {
        const b = byRoot(state.batches, args[2], args[3])[0];
        if (b) { b.anchor_txid = args[0]; if (args[1] != null) b.doge_block = args[1]; }
        return {};
    }
    const anchored = anchoredRoots(state);
    const isAnchored = r => anchored.has(r.network + '|' + r.row_root);
    if (/^SELECT MAX\(id\) AS max_id FROM anchor_root_batches/.test(sql))
        return [{ max_id: Math.max(0, ...state.batches.filter(b => b.status === 'anchored').map(b => b.id)) || null }];
    if (/^SELECT MAX\(r\.id\)/.test(sql))
        return [{ max_id: Math.max(0, ...state.rows.filter(isAnchored).map(r => r.id)) || null }];
    if (/FROM anchor_root_batches WHERE id > \?/.test(sql))
        return state.batches.filter(b => b.status === 'anchored' && b.id > args[0])
            .sort((a, b) => a.id - b.id).slice(0, args[1]).map(b => ({ ...b }));
    if (/AND r\.id > \?/.test(sql))
        return state.rows.filter(r => isAnchored(r) && r.id > args[0])
            .sort((a, b) => a.id - b.id).slice(0, args[1]).map(r => ({ ...r }));
    if (/AND r\.network = \? AND r\.row_root = \?/.test(sql))
        return byRoot(state.rows, args[0], args[1]).filter(isAnchored)
            .sort((a, b) => a.leaf_index - b.leaf_index).map(r => ({ ...r }));
    if (/status = 'anchored' LIMIT 1$/.test(sql))
        return byRoot(state.batches, args[0], args[1]).filter(b => b.status === 'anchored').map(b => ({ ...b }));
    if (/FROM anchor_root_rows WHERE network = \? AND row_root = \?/.test(sql))
        return byRoot(state.rows, args[0], args[1]).sort((a, b) => a.leaf_index - b.leaf_index).map(r => ({ ...r }));
    if (/FROM anchor_root_batches WHERE network = \? AND row_root = \? LIMIT 1$/.test(sql))
        return byRoot(state.batches, args[0], args[1]).map(b => ({ ...b }));
    throw new Error('root store fake has no answer for: ' + sql);
}

// A db object carrying the real anchor_root methods over the in-memory tables.
function rootStoreDb(charsetOverrides) {
    const state = {
        batches: [], rows: [], batchId: 0, rowId: 0, statements: [],
        charsets: {
            anchor_root_batches: declaredCharsets('anchor_root_batches', charsetOverrides),
            anchor_root_rows: declaredCharsets('anchor_root_rows', charsetOverrides),
        },
    };
    const conn = { async query(sql, args) { state.statements.push(sql); return answer(state, sql, args || []); } };
    return Object.assign({
        state,
        async doQuery(sql, args) { return conn.query(sql, args); },
        async withTransaction(work) { return work(conn); },
    }, anchorRoot);
}

module.exports = { rootStoreDb };
