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
 ********************************************************************/

// limit reaches OFFSET and LIMIT binds below; keep the finder boundary numeric when a
// caller forwards the accepted digit-string form.
function pageInMixedOrder(rows, limit) {
    rows.sort((left, right) => {
        if (left.round_number < right.round_number) return 1;
        if (left.round_number > right.round_number) return -1;
        return left.coin_pair.localeCompare(right.coin_pair);
    });
    const page = [];
    for (const row of rows) {
        const previous = page[page.length - 1];
        if (previous && previous.round_number === row.round_number && previous.coin_pair === row.coin_pair) continue;
        page.push(row);
        if (page.length === limit) break;
    }
    return page;
}

module.exports = {

    async findPriceSnapshotsMixedOrderPage(boundary, finalizedOnly, limit) {
        let rows;
        if (boundary === null) {
            const status = finalizedOnly ? " WHERE status = 'finalized'" : '';
            rows = await this.doQuery(
                'SELECT * FROM price_snapshots FORCE INDEX (idx_round_pair)' + status +
                ' ORDER BY round_number DESC, coin_pair DESC LIMIT ?', [limit]);
        } else {
            const status = finalizedOnly ? "status = 'finalized' AND " : '';
            rows = await this.doQuery(
                'SELECT * FROM ((SELECT * FROM price_snapshots FORCE INDEX (idx_round_pair) WHERE ' + status +
                'round_number >= ? ORDER BY round_number DESC, coin_pair DESC LIMIT ?) UNION ALL ' +
                '(SELECT * FROM price_snapshots FORCE INDEX (idx_round_pair) WHERE ' + status +
                'round_number = ? ORDER BY coin_pair ASC LIMIT ?)) AS page_rows',
                [boundary, limit, boundary, limit]);
        }
        return pageInMixedOrder(rows, limit);
    },

    // The range and equality branches each use idx_round_pair in one direction.
    // Their boundary-round overlap is removed while applying mixed order in memory.
    async findPriceSnapshotsAnyStatus(limit) {
        limit = Number(limit);
        const boundaryRows = await this.doQuery(
            "SELECT round_number FROM price_snapshots ORDER BY round_number DESC, coin_pair DESC LIMIT 1 OFFSET ?",
            [limit - 1]);
        if (typeof this.findPriceSnapshotsMixedOrderPage === 'function')
            return this.findPriceSnapshotsMixedOrderPage(
                boundaryRows.length ? boundaryRows[0].round_number : null, false, limit);
        if (!boundaryRows.length)
            return this.doQuery("SELECT * FROM price_snapshots ORDER BY round_number DESC, coin_pair ASC LIMIT ?", [limit]);
        const boundary = boundaryRows[0].round_number;
        return this.doQuery(
            "SELECT * FROM price_snapshots WHERE round_number >= ? ORDER BY round_number DESC, coin_pair ASC LIMIT ?",
            [boundary, limit]);
    },

    async findPriceSnapshotsFinalized(limit) {
        limit = Number(limit);
        const boundaryRows = await this.doQuery(
            "SELECT round_number FROM price_snapshots WHERE status = 'finalized' ORDER BY round_number DESC, coin_pair DESC LIMIT 1 OFFSET ?",
            [limit - 1]);
        if (typeof this.findPriceSnapshotsMixedOrderPage === 'function')
            return this.findPriceSnapshotsMixedOrderPage(
                boundaryRows.length ? boundaryRows[0].round_number : null, true, limit);
        if (!boundaryRows.length)
            return this.doQuery("SELECT * FROM price_snapshots WHERE status = 'finalized' ORDER BY round_number DESC, coin_pair ASC LIMIT ?", [limit]);
        const boundary = boundaryRows[0].round_number;
        return this.doQuery(
            "SELECT * FROM price_snapshots WHERE status = 'finalized' AND round_number >= ? ORDER BY round_number DESC, coin_pair ASC LIMIT ?",
            [boundary, limit]);
    }
};
