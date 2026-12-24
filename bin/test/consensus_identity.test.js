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
 * The five identity values, and the one failure they exist to catch.
 *
 * The hashes themselves are not asserted against literals: a literal here is a
 * second copy of the pin under bin/pins/, and the day the two disagree the one
 * nobody looks at wins. What is asserted is the RELATIONSHIP each value has to
 * the code it is derived from, which a restructure can break and a copied
 * constant cannot see: the gates field is the joined key list, the coin pins are
 * per pair rather than per network, and an unresolved carrier is reported by
 * name instead of being folded into a moved digest.
 *
 *   npx mocha --no-config --timeout 60000 bin/test/consensus_identity.test.js
 *
 ********************************************************************/

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const path   = require('path');

const identity = require('../consensus-identity.js');
const digest   = require('../../src/consensus_rules_digest.js');
const coins    = require('../../src/coins/index.js');
const schema   = require('../../src/hub_schema_version.js');

// The identity values under test, read once per block. A block recomputes them
// rather than sharing one hook across blocks: the reading is pure, so a second
// read is the same read.
let value;

// Read the arming variables the entry's own overlay reads from its source, so the expectation never comes from the tool.
function hubOnlyArming() {
    const src = require('fs').readFileSync(path.join(__dirname, '../../src/consensus/gate_registry.js'), 'utf8');
    return Array.from(new Set(Array.from(src.matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g), (m) => m[1]))).sort();
}

describe('bin/consensus-identity.js', function () {
    this.timeout(60000);

    before(() => { value = identity.codeIdentity(); });

    it('reports the digest the hub itself computes', () => {
        assert.strictEqual(value.consensus_rules_digest, digest.computeConsensusRulesDigest().digest);
    });

    it('carries the whole gates map, because a digest alone cannot tell unchanged from all absent', () => {
        const gates = digest.computeConsensusRulesDigest().gates;
        assert.deepStrictEqual(Object.keys(value.consensus_rules_gates).sort(), Object.keys(gates).sort());
        assert.strictEqual(value.gate_key_count, Object.keys(gates).length);
    });

    it('keeps shared gates out of the hub-only digest', () => {
        const shared = new Set(Object.keys(value.consensus_rules_gates));
        const overlap = Object.keys(value.hub_only_rules_gates).filter((key) => shared.has(key));
        assert.deepStrictEqual(overlap, []);
    });

    it('finds no absent gate in a tree where nothing has moved', () => {
        assert.deepStrictEqual(value.absent_gates, [],
            'an absent gate here means a carrier has already left the top level of src/');
    });

    it('hashes the GATES field the roll call actually signs', () => {
        const field = digest.knownGateKeys().join(',');
        assert.strictEqual(value.gates_field, field);
        assert.strictEqual(
            value.gates_field_hash,
            crypto.createHash('sha256').update(field, 'utf8').digest('hex'),
        );
    });

});

// The blocks below carry the same suite title on purpose: the readability limit is
// per callback, so one long body becomes several same-titled blocks and every full
// test title stays exactly what it was.
describe('bin/consensus-identity.js', function () {
    this.timeout(60000);

    before(() => { value = identity.codeIdentity(); });

    it('pins the coin hash per (coin, network) PAIR and not once per network', () => {
        const expected = coins.ALLOWED_COINS.length * coins.NETWORKS.length;
        assert.strictEqual(Object.keys(value.coin_consensus_pins).length, expected,
            'one number per network would average over three chains and hide a single moved one');
        for (const network of coins.NETWORKS) {
            for (const tick of coins.ALLOWED_COINS) {
                assert.strictEqual(
                    value.coin_consensus_pins[`${tick}:${network}`],
                    coins.consensusHash(tick, network),
                );
            }
        }
    });

    it('records mainnet as an armed pin with no skipped networks', () => {
        assert.ok(value.coin_pin_armed_networks.includes('mainnet'));
        assert.ok(value.coin_pin_armed_networks.includes('regtest'));
        assert.ok(value.coin_pin_armed_networks.includes('testnet'));
        assert.deepStrictEqual(value.coin_pin_skipped_networks, []);
    });

    it('reports the schema version every reader checks for strict equality', () => {
        assert.strictEqual(value.hub_schema_version, schema.HUB_SCHEMA_VERSION);
    });
});

describe('bin/consensus-identity.js', function () {
    this.timeout(60000);

    before(() => { value = identity.codeIdentity(); });

    describe('compare', () => {
        it('names the gate that stopped resolving, not just the moved digest', () => {
            const after = JSON.parse(JSON.stringify(value));
            const key = Object.keys(after.consensus_rules_gates)[0];
            after.consensus_rules_gates[key] = '<absent>';
            after.consensus_rules_digest = 'a-different-digest';

            const differences = identity.compare(value, after);
            const named = differences.find((d) => d.field === key);
            assert.ok(named, 'the gate has to be named by key');
            assert.strictEqual(named.kind, 'gate_value');
            assert.strictEqual(named.after, '<absent>');
        });

        it('reports a dropped gate rather than silently comparing the keys they share', () => {
            const after = JSON.parse(JSON.stringify(value));
            const key = Object.keys(after.consensus_rules_gates)[0];
            delete after.consensus_rules_gates[key];

            const differences = identity.compare(value, after);
            assert.ok(differences.some((d) => d.kind === 'gate_dropped' && d.field === key));
        });

        it('reports no difference between a tree and itself', () => {
            assert.deepStrictEqual(identity.compare(value, JSON.parse(JSON.stringify(value))), []);
        });

        it('catches a moved coin pin', () => {
            const after = JSON.parse(JSON.stringify(value));
            after.coin_consensus_pins['BTC:regtest'] = 'f'.repeat(64);
            const differences = identity.compare(value, after);
            assert.ok(differences.some((d) => d.kind === 'coin_pin' && d.field === 'BTC:regtest'));
        });

        it('catches moved coin-pin network lists and absent gates', () => {
            const after = JSON.parse(JSON.stringify(value));
            after.coin_pin_armed_networks = after.coin_pin_armed_networks
                .filter((network) => network !== 'mainnet');
            after.coin_pin_skipped_networks = ['mainnet'];
            after.absent_gates = ['moved.gate'];

            const differences = identity.compare(value, after);
            for (const field of ['coin_pin_armed_networks', 'coin_pin_skipped_networks', 'absent_gates']) {
                assert.ok(differences.some((d) => d.kind === 'value' && d.field === field), field);
            }
        });

        it('catches a top-level field present on only one side', () => {
            const after = JSON.parse(JSON.stringify(value));
            after.future_identity_field = 'new';
            delete after.gates_field;

            const differences = identity.compare(value, after);
            assert.ok(differences.some((d) => d.kind === 'field_added'
                && d.field === 'future_identity_field'));
            assert.ok(differences.some((d) => d.kind === 'field_dropped' && d.field === 'gates_field'));
        });

        it('catches an empty expanded map present on only one side', () => {
            const pin = JSON.parse(JSON.stringify(value));
            const after = JSON.parse(JSON.stringify(value));
            pin.coin_consensus_pins = {};
            delete after.coin_consensus_pins;
            assert.ok(identity.compare(pin, after).some((d) => d.kind === 'field_dropped'
                && d.field === 'coin_consensus_pins'));
        });

        it('leaves environment comparison to checkPin', () => {
            const after = JSON.parse(JSON.stringify(value));
            after.env.XC_ROLLCALL_REGTEST_ACTIVATION = 'armed';
            assert.deepStrictEqual(identity.compare(value, after), []);
        });
    });
});

// A function canonicalizes to undefined, which JSON drops and a comparer reads as equal.
describe('bin/consensus-identity.js', function () {
    this.timeout(60000);

    before(() => { value = identity.codeIdentity(); });

    describe('function-valued gate rows', () => {
        const FUNCTION_KEYS = ['encodeAdmitBlocks', 'decodeAdmitBlocks', 'isAdmissionEra', 'admissionCanonicalField']
            .map((name) => `mirror_admission_activation.${name}`);

        it('serializes one row per gate key, naming a function gate by presence', () => {
            const printed = JSON.parse(JSON.stringify(value));
            assert.strictEqual(Object.keys(printed.consensus_rules_gates).length, printed.gate_key_count,
                'the printed map must hold every gate the count names');
            for (const key of FUNCTION_KEYS) assert.strictEqual(printed.consensus_rules_gates[key], '<function>', key);
        });

        it('reports a pin that lacks a function gate row as a difference', () => {
            const pin = JSON.parse(JSON.stringify(value));
            delete pin.consensus_rules_gates[FUNCTION_KEYS[0]];
            const differences = identity.compare(pin, value);
            assert.ok(differences.some((d) => d.kind === 'gate_added' && d.field === FUNCTION_KEYS[0]),
                'a row the pin lacks must not read as unchanged');
        });
    });
});

describe('bin/consensus-identity.js', function () {
    this.timeout(60000);

    describe('--root', () => {
        it('measures the checkout it is given, not the one it lives in', () => {
            const before = identity.repoRoot();
            const other = path.resolve(__dirname, '../..');
            try {
                identity.setRepoRoot(other);
                assert.strictEqual(identity.repoRoot(), path.resolve(other));
            } finally {
                identity.setRepoRoot(before);
            }
            assert.strictEqual(identity.repoRoot(), before, 'the root must be restorable');
        });
    });
});

// The exit code is the contract the seam's identity re-read relies on: a digest that
// cannot be computed must read as a failure to a shell, never as a passing run with
// an error line above it. Driven through the real CLI on a scratch tree whose
// admission carrier is gone, which is exactly the W5 sequencing hole (the digest
// twin lands before the gate file) an operator would hit.
describe('bin/consensus-identity.js', function () {
    this.timeout(60000);

    describe('the exit code', () => {
        const fs = require('fs');
        const os = require('os');
        const { spawnSync } = require('child_process');
        const REPO_ROOT = path.resolve(__dirname, '../..');

        function scratchHub() {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consensus-identity-'));
            for (const rel of ['src', 'bin']) fs.cpSync(path.join(REPO_ROOT, rel), path.join(dir, rel), { recursive: true });
            fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(dir, 'package.json'));
            fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(dir, 'node_modules'));
            return dir;
        }

        function run(root, args) {
            return spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin/consensus-identity.js'), '--root', root, ...args],
                { encoding: 'utf8' });
        }

        it('exits non-zero, naming the key, when the digest cannot be computed', () => {
            const root = scratchHub();
            fs.unlinkSync(path.join(root, 'src/consensus/gates/mirror_admission_gate.js'));
            for (const args of [['--json'], ['--compare', path.join(REPO_ROOT, 'bin/pins/at1-consensus-identity.json')], ['--json', '--assert-no-absent']]) {
                const r = run(root, args);
                assert.notStrictEqual(r.status, 0, `${args.join(' ')} read as a passing run with the digest uncomputable`);
                assert.strictEqual(r.status, 2, `${args.join(' ')}: a thrown digest is the exit-2 contract, got ${r.status}`);
                assert.ok(/mirror_admission_activation\.encodeAdmitBlocks/.test(r.stderr),
                    `${args.join(' ')} must name the gate on stderr; got: ${r.stderr}`);
                assert.strictEqual(r.stdout, '', `${args.join(' ')} printed an identity it could not compute`);
                assert.strictEqual(r.stderr.trim().split('\n').length, 1,
                    `${args.join(' ')}: one clean line, not a stack; got: ${r.stderr}`);
            }
        });

        it('exits 0 on the same scratch tree with the carrier in place', () => {
            const r = run(scratchHub(), ['--json']);
            assert.strictEqual(r.status, 0, r.stderr);
            assert.strictEqual(JSON.parse(r.stdout).absent_gates.length, 0);
        });
    });
});

// --compare refuses what it cannot judge: a venue that arms the digest from its
// environment, and a pin shaped for the indexer's readout. Neither may read as drift.
describe('bin/consensus-identity.js', function () {
    this.timeout(60000);

    const fs = require('fs');
    const os = require('os');
    const { spawnSync } = require('child_process');
    const { REGTEST_ARMING } = require('../../src/consensus/gate_registry/shared_rows.js');
    const BIN = path.resolve(__dirname, '../consensus-identity.js');
    const PIN = path.resolve(__dirname, '../pins/at1-consensus-identity.json');
    const NAMES = Array.from(new Set(Object.values(REGTEST_ARMING).map((rule) => rule.env).concat(hubOnlyArming()))).sort();
    const BARE = Object.fromEntries(NAMES.map((name) => [name, null]));

    // The child env is built explicitly, so the runner's own arming never decides a case.
    function run(args, armed = {}) {
        const env = Object.assign({}, process.env, armed);
        for (const name of NAMES) if (!(name in armed)) delete env[name];
        return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
    }

    function tmpPin(body) {
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'consensus-identity-pin-')), 'pin.json');
        fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
        return file;
    }

    describe('the arming env and --compare refusals', () => {
        it('records every variable REGTEST_ARMING names, null when unset and raw when set', () => {
            assert.deepStrictEqual(identity.armingEnv({}), BARE);
            assert.strictEqual(identity.armingEnv({ XC_ROLLCALL_REGTEST_ACTIVATION: 'armed' }).XC_ROLLCALL_REGTEST_ACTIVATION, 'armed');
        });

        it('judges a pin by shape and arming before any value', () => {
            const pin = JSON.parse(fs.readFileSync(PIN, 'utf8'));
            for (const bad of [[], 'x', null]) assert.throws(() => identity.checkPin(bad, 'p', BARE), /must be a JSON object/);
            assert.throws(() => identity.checkPin({ bare_checkout: {} }, 'p', BARE), /indexer's bin\/consensus-identity\.js/);
            assert.throws(() => identity.checkPin({ consensus_rules_digest: 'x' }, 'p', BARE), /not a hub consensus identity/);
            identity.checkPin(pin, 'p', BARE);
            const armed = Object.assign({}, BARE, { XC_ROLLCALL_REGTEST_ACTIVATION: 'armed' });
            assert.throws(() => identity.checkPin(pin, 'p', armed), /XC_ROLLCALL_REGTEST_ACTIVATION: pin unset, now "armed"/);
            identity.checkPin(Object.assign({}, pin, { env: armed }), 'p', armed);
        });

        it('exits 2 naming the variable when the venue arms what the pin did not', () => {
            assert.strictEqual(run(['--compare', PIN]).status, 0);
            const r = run(['--compare', PIN], { XC_ROLLCALL_REGTEST_ACTIVATION: 'armed' });
            assert.strictEqual(r.status, 2, r.stdout + r.stderr);
            assert.match(r.stderr, /XC_ROLLCALL_REGTEST_ACTIVATION/);
            assert.strictEqual(r.stdout, '');
        });

        it('exits 2 naming the indexer tool for an indexer pin, and for a non-object pin', () => {
            const r = run(['--compare', tmpPin({ bare_checkout: { network: 'regtest' }, armed_regtest_venue: { env: {} } })]);
            assert.strictEqual(r.status, 2, r.stdout + r.stderr);
            assert.match(r.stderr, /indexer's bin\/consensus-identity\.js/);
            assert.strictEqual(r.stdout, '');
            assert.strictEqual(run(['--compare', tmpPin('[]')]).status, 2);
        });
    });
});

// The hub-only overlay in the registry entry arms the offer-list row from the venue,
// so its variable must be recorded too, or an armed venue reads as drift (exit 1).
describe('bin/consensus-identity.js', function () {
    this.timeout(60000);

    const fs = require('fs');
    const os = require('os');
    const { spawnSync } = require('child_process');
    const { REGTEST_ARMING } = require('../../src/consensus/gate_registry/shared_rows.js');
    const BIN = path.resolve(__dirname, '../consensus-identity.js');
    const PIN = path.resolve(__dirname, '../pins/at1-consensus-identity.json');
    const NAMES = Array.from(new Set(Object.values(REGTEST_ARMING).map((rule) => rule.env).concat(hubOnlyArming()))).sort();
    const ARMED = { XC_OFFER_LIST_REGTEST_ACTIVATION: 'armed' };

    // Strip every arming variable from the child, then apply `armed`.
    function run(args, armed = {}) {
        const env = Object.assign({}, process.env);
        for (const name of NAMES) delete env[name];
        return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: Object.assign(env, armed) });
    }

    describe('the hub-only arming env', () => {
        it('records every variable the registry entry overlay arms from', () => {
            const overlay = hubOnlyArming();
            assert.ok(overlay.includes('XC_OFFER_LIST_REGTEST_ACTIVATION'), 'the scan must find the offer-list variable');
            assert.ok(overlay.includes('REGTEST_ENVELOPE_NETWORK_BINDING_AT'),
                'the scan must find non-XC_ arming variables too');
            const recorded = Object.keys(identity.armingEnv({}));
            for (const name of overlay) assert.ok(recorded.includes(name), `${name} arms a hub-only row but is not recorded in env`);
        });

        it('exits 2 naming the offer-list variable when the venue arms it and the pin did not', () => {
            const r = run(['--compare', PIN], ARMED);
            assert.strictEqual(r.status, 2, r.stdout + r.stderr);
            assert.match(r.stderr, /XC_OFFER_LIST_REGTEST_ACTIVATION: pin unset, now "armed"/);
            assert.strictEqual(r.stdout, '');
        });

        it('exits 2 naming network-binding arming when the pin was bare', () => {
            const r = run(['--compare', PIN], { REGTEST_ENVELOPE_NETWORK_BINDING_AT: 'off' });
            assert.strictEqual(r.status, 2, r.stdout + r.stderr);
            assert.match(r.stderr, /REGTEST_ENVELOPE_NETWORK_BINDING_AT: pin unset, now "off"/);
            assert.strictEqual(r.stdout, '');
        });

        it('holds against a pin taken under the same offer-list arming, whose hub-only digest moved', () => {
            const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'consensus-identity-offer-')), 'pin.json');
            assert.strictEqual(run(['--out', file], ARMED).status, 0);
            const armedPin = JSON.parse(fs.readFileSync(file, 'utf8'));
            assert.strictEqual(armedPin.env.XC_OFFER_LIST_REGTEST_ACTIVATION, 'armed');
            assert.notStrictEqual(armedPin.hub_only_rules_digest, JSON.parse(fs.readFileSync(PIN, 'utf8')).hub_only_rules_digest);
            const r = run(['--compare', file], ARMED);
            assert.strictEqual(r.status, 0, r.stdout + r.stderr);
        });
    });
});

// Under --root the recorded arming list is the MEASURED tree's, the one that armed
// its digest, never the list of the checkout this script lives in. Driven on scratch
// trees whose REGTEST_ARMING differs from this one, the case --root exists for.
describe('bin/consensus-identity.js', function () {
    this.timeout(60000);

    const fs = require('fs');
    const os = require('os');
    const { spawnSync } = require('child_process');
    const REPO_ROOT = path.resolve(__dirname, '../..');
    const { REGTEST_ARMING } = require('../../src/consensus/gate_registry/shared_rows.js');
    const NAMES = Array.from(new Set(Object.values(REGTEST_ARMING).map((rule) => rule.env).concat(hubOnlyArming()))).sort();

    // A scratch hub whose shared_rows.js ends with `tail`, a statement that edits its REGTEST_ARMING.
    function scratchHubWith(tail) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consensus-identity-arming-'));
        for (const rel of ['src', 'bin']) fs.cpSync(path.join(REPO_ROOT, rel), path.join(dir, rel), { recursive: true });
        fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(dir, 'package.json'));
        fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(dir, 'node_modules'));
        fs.appendFileSync(path.join(dir, 'src/consensus/gate_registry/shared_rows.js'), `\n${tail}\n`);
        return dir;
    }

    // Run this checkout's script against `root` with every arming variable unset.
    function runRoot(root) {
        const env = Object.assign({}, process.env);
        for (const name of NAMES.concat('XC_SCRATCH_ONLY_REGTEST_ACTIVATION')) delete env[name];
        return spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin/consensus-identity.js'), '--root', root, '--json'],
            { encoding: 'utf8', env });
    }

    describe('--root and the arming list', () => {
        it('refuses by name a variable only the measured tree arms from', () => {
            const root = scratchHubWith("REGTEST_ARMING['scratch_only_activation.SCRATCH_ONLY_ACTIVATION'] = "
                + "{ env: 'XC_SCRATCH_ONLY_REGTEST_ACTIVATION', label: 'SCRATCH', armedHeight: 0, keys: ['regtest'] };");
            const r = runRoot(root);
            assert.strictEqual(r.status, 2, r.stdout + r.stderr);
            assert.strictEqual(r.stdout, '');
            assert.match(r.stderr, /XC_SCRATCH_ONLY_REGTEST_ACTIVATION, which armingEnv has no reader for/);
        });

        it('records only the variables the measured tree still arms from', () => {
            const dropped = 'XC_LISTS_MARKET_REGTEST_TIME';
            assert.ok(NAMES.includes(dropped), `fixture assumes this checkout still arms from ${dropped}`);
            const root = scratchHubWith('for (const key of Object.keys(REGTEST_ARMING)) '
                + `if (REGTEST_ARMING[key].env === '${dropped}') delete REGTEST_ARMING[key];`);
            const r = runRoot(root);
            assert.strictEqual(r.status, 0, r.stderr);
            assert.deepStrictEqual(Object.keys(JSON.parse(r.stdout).env), NAMES.filter((name) => name !== dropped));
        });
    });

    // The absent-gate filter compares against the measured tree's own sentinel, never a local copy.
    describe('--root and the absent-gate sentinel', () => {
        function scratchRulesWith(tail) {
            const root = scratchHubWith('');
            fs.appendFileSync(path.join(root, 'src/consensus_rules_digest.js'), `\n${tail}\n`);
            return root;
        }

        it('takes the sentinel from the rules module it is handed', () => {
            assert.strictEqual(identity.absentSentinel(digest), digest.ABSENT);
            assert.strictEqual(identity.absentSentinel({ ABSENT: '<gone>' }), '<gone>');
        });

        it('refuses a rules module that exports no sentinel rather than filtering on undefined', () => {
            assert.throws(() => identity.absentSentinel({}), /exports no ABSENT sentinel/);
            assert.throws(() => identity.absentSentinel({ ABSENT: '' }), /exports no ABSENT sentinel/);
            const r = runRoot(scratchRulesWith('module.exports.ABSENT = undefined;'));
            assert.strictEqual(r.status, 2, r.stdout + r.stderr);
            assert.strictEqual(r.stdout, '');
            assert.match(r.stderr, /exports no ABSENT sentinel/);
        });
    });
});
