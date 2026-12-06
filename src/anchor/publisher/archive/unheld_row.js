/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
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
 * ANCHOR publisher - unheld archive row verification
 *
 ********************************************************************/

'use strict';

function comparable(row){
    const out = Object.assign({}, row);
    delete out.id;
    delete out.validator_signatures;
    return out;
}

// The integer form indexer recovery requires of an archived column: a non-negative safe number.
function archivedInteger(value){
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// id is a per-hub cursor, so the compare leaves it out; recovery still rejects a row whose id is
// not an integer, so a co-signer checks its shape instead of its value.
function archivedIdRefusal(row){
    return archivedInteger(row && row.id) ? null : 'has a malformed id';
}

// Match the TEXT width of every hub and mirror validator_signatures column, past which recovery cannot write.
const SIGNATURES_MAX_BYTES = 65535;

// Cap the list at the column width, which also bounds quorum verify work per row. Entries are
// left to quorumVerified, which skips junk, duplicates and non-members that honest hubs may store.
function archivedSignaturesRefusal(row){
    const raw = row && row.validator_signatures;
    if(typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > SIGNATURES_MAX_BYTES)
        return 'has malformed validator_signatures';
    let entries;
    try { entries = JSON.parse(raw); } catch(_e) { return 'has malformed validator_signatures'; }
    return Array.isArray(entries) ? null : 'has malformed validator_signatures';
}

function reserializeRefusal(row, serialized){
    if(JSON.stringify(comparable(serialized)) !== JSON.stringify(comparable(row)))
        return 'does not re-serialize unchanged with no held row';
    return null;
}

// Return why an unheld row is not the shape the archive builder emits, or null.
// Require unsigned status and key lists to match all row kinds that carry status.
function unheldRowRefusal(row, serialized, statuses){
    const shape = reserializeRefusal(row, serialized);
    if(shape) return shape;
    if(!statuses.includes(row.status))
        return 'is ' + row.status + ' with no held row';
    return null;
}

const GENERAL_CI_FOLD_RANGES = (
    '61-7a,b5,c0-c5,c7-cf,d1-d6,d9-dd,df-f6,f8-10f,111-125,127-131,133-137,139-13e,140,142-148,' +
    '14b-151,153-165,167-17f,183,185,188,18c,192,195,199,1a0-1a1,1a3,1a5,1a8,1ad,1af-1b0,1b4,1b6,' +
    '1b9,1bd,1bf,1c5-1c6,1c8-1c9,1cb-1e3,1e5-1f0,1f2-1f5,1f8-21b,21d-21f,223,225-233,253-254,' +
    '256-257,259,25b,260,263,268-269,26f,272,275,280,283,288,28a-28b,292,345,386,388-38a,38c,' +
    '38e-390,3aa-3ce,3d0-3d1,3d3-3d6,3db,3dd,3df,3e1,3e3,3e5,3e7,3e9,3eb,3ed,3ef-3f2,400-401,403,' +
    '407,40c-40e,430-45f,461,463,465,467,469,46b,46d,46f,471,473,475-477,479,47b,47d,47f,481,48d,' +
    '48f,491,493,495,497,499,49b,49d,49f,4a1,4a3,4a5,4a7,4a9,4ab,4ad,4af,4b1,4b3,4b5,4b7,4b9,4bb,' +
    '4bd,4bf,4c1-4c2,4c4,4c8,4cc,4d0-4d3,4d5-4d7,4d9-4df,4e1-4e7,4e9-4f5,4f8-4f9,561-586,' +
    '1e00-1e99,1e9b,1ea0-1ef9,1f00-1f15,1f18-1f1d,1f20-1f45,1f48-1f4d,1f50-1f57,1f59,1f5b,1f5d,' +
    '1f5f-1f7d,1f80-1fb4,1fb6-1fba,1fbc,1fbe,1fc2-1fc4,1fc6-1fc8,1fca,1fcc,1fd0-1fd2,1fd6-1fda,' +
    '1fe0-1fe2,1fe4-1fea,1fec,1ff2-1ff4,1ff6-1ff8,1ffa,1ffc,2170-217f,24d0-24e9,ff41-ff5a'
).split(',').map(range => range.split('-').map(value => parseInt(value, 16)));
const GENERAL_CI_FOLD_OVERRIDES = new Map([
    [0x03f2, 0x03a3], [0x0439, 0x0419], [0x1f71, 0x1fbb],
    [0x1f73, 0x1fc9], [0x1f75, 0x1fcb], [0x1f77, 0x1fdb],
    [0x1f79, 0x1ff9], [0x1f7b, 0x1feb], [0x1f7d, 0x1ffb]
]);

function priceGeneralCiWeight(char){
    const code = char.codePointAt(0);
    const override = GENERAL_CI_FOLD_OVERRIDES.get(code);
    if(override !== undefined) return override;
    if(!GENERAL_CI_FOLD_RANGES.some(([first, last = first]) => code >= first && code <= last))
        return code;
    return [...[...char.normalize('NFD')][0].toUpperCase()][0].codePointAt(0);
}

// Fold price keys the same way as the utf8_general_ci recovery tables, including
// case, trailing padding and the collation's accent weight classes.
function priceKeyFold(row){
    const pair = [...String(row.coin_pair).replace(/ +$/, '')]
        .map(char => String.fromCodePoint(priceGeneralCiWeight(char))).join('');
    return JSON.stringify([Number(row.round_number), pair]);
}

function samePriceKey(first, second){
    return priceKeyFold(first) === priceKeyFold(second);
}

module.exports = {
    comparable, archivedInteger, archivedIdRefusal, archivedSignaturesRefusal,
    reserializeRefusal, unheldRowRefusal, priceKeyFold, samePriceKey
};
