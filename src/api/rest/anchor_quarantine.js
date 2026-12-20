/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 ********************************************************************/

'use strict';

const NETWORK = /^(mainnet|testnet|regtest)$/;

function mountAnchorQuarantineRoutes(app, { hub }){
    app.get('/anchor/quarantine', async (req, res) => {
        const network = String(req.query.network || hub.network || '');
        if(!NETWORK.test(network)) return res.status(400).json({ error: 'invalid network' });
        const limit = Math.max(1, Math.min(1000, Number.parseInt(req.query.limit || '100', 10) || 100));
        const offset = Math.max(0, Number.parseInt(req.query.offset || '0', 10) || 0);
        try {
            const rows = await hub.db.findAnchorRowQuarantine(network, limit, offset);
            return res.json({ network, rows: rows || [], limit, offset });
        } catch(e){
            return res.status(503).json({ error: 'quarantine unavailable' });
        }
    });
}

module.exports = { mountAnchorQuarantineRoutes };
