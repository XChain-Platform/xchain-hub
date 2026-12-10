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

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function fullnodeCfg(overrides) {
    return Object.assign({
        POLL_MS: 30000,
        COLLECT_MS: 20000,
        BTC_RPC: 'http://coin',
    }, overrides || {});
}

function deriveChallengeId(network, epoch, ledger, target) {
    return crypto.createHash('sha256')
        .update(String(network) + ':' + epoch + ':' + String(ledger) + ':' + target).digest('hex');
}

function verifyVerdictSpendPaths(expect, verifier) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fullnode-foreign-cwd-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fullnode-verdict-data-'));
    const modulePath = path.resolve(__dirname, '../../../../../src/consensus/full_node_challenge_round.js');
    const env = Object.assign({}, process.env);
    delete env.HUB_DATA_DIR;
    delete env.FULLNODE_SPEND_LOG_PATH;
    const script = [
        'const Round = require(' + JSON.stringify(modulePath) + ');',
        "const identity = { getPubkeyHex: () => '" + verifier + "', sign: () => 'sig' };",
        'const makeHub = (cfg) => ({ network: \'regtest\', p2pConfig: cfg, identity, capabilitySnapshot: {} });',
        'const defaultRound = new Round(makeHub({ FULLNODE: {} }));',
        'const round = new Round(makeHub({ FULLNODE: {}, HUB_DATA_DIR: ' + JSON.stringify(dataDir) + ' }));',
        "if (!round.recordSpend({ phase: 'intent', epoch: 1 })) process.exit(3);",
        'process.stdout.write(JSON.stringify({ defaultSpend: defaultRound.spendLogPath, spend: round.spendLogPath }));'
    ].join('\n');

    const result = spawnSync(process.execPath, ['-e', script], { cwd, env, encoding: 'utf8' });
    expect(result.status, result.stdout + result.stderr).to.equal(0);
    const paths = JSON.parse(result.stdout);
    expect(paths.defaultSpend).to.equal(path.resolve(__dirname, '../../../../../data/fullnode-verdict.spend.jsonl'));
    expect(paths.spend).to.equal(path.join(dataDir, 'fullnode-verdict.spend.jsonl'));
    expect(fs.existsSync(paths.spend)).to.equal(true);
    expect(fs.existsSync(path.join(cwd, 'data'))).to.equal(false);
}

module.exports = { deriveChallengeId, fullnodeCfg, verifyVerdictSpendPaths };
