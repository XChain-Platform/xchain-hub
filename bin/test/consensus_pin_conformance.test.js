/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md.
 *
 **********************************************************************
 *
 * The consensus-pin CI entry point, including the mainnet failure path and
 * the single shared invocation used by local and hosted CI.
 *
 ********************************************************************/

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'bin/check-consensus-pin-conformance.js');
const SCRATCH_ROOT = path.join(REPO_ROOT, 'tmp/lane-scratch');

function makeTamperedRoot() {
    fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
    const root = fs.mkdtempSync(path.join(SCRATCH_ROOT, 'consensus-pin-'));
    const source = path.join(REPO_ROOT, 'src/coins');
    const target = path.join(root, 'src/coins');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(source, target, { recursive: true });
    const pinPath = path.join(target, 'consensus_pin.js');
    const pin = fs.readFileSync(pinPath, 'utf8');
    const tampered = pin.replace(/(mainnet:\s*{\s*BTC:\s*')[0-9a-f]+(')/, '$1' + '0'.repeat(64) + '$2');
    assert.notStrictEqual(tampered, pin, 'the fixture must alter the mainnet BTC pin');
    fs.writeFileSync(pinPath, tampered);
    return root;
}

describe('consensus-pin conformance CI entry point', function () {
    this.timeout(20000);

    it('fails non-zero and names mainnet when its copied pin is altered', () => {
        const result = spawnSync(process.execPath, [SCRIPT, '--root', makeTamperedRoot()], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
        });
        assert.notStrictEqual(result.status, 0, result.stdout);
        assert.match(result.stdout + result.stderr, /mainnet/);
    });

    it('keeps both CI callers on the shared script without inline network lists', () => {
        for (const file of ['bin/ci-full.sh', '.github/workflows/ci.yml']) {
            const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
            assert.match(source, /bin\/check-consensus-pin-conformance\.js/, file);
            assert.doesNotMatch(source, /verifyConsensusPin\s*\(/, file);
            assert.doesNotMatch(source, /\[\s*["'](?:mainnet|testnet|regtest)["']/, file);
        }
    });
});
