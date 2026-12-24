#!/usr/bin/env node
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
 * The six numbers that say whether this build still applies the same rules as
 * the one before it. A restructure may move any file it likes; it may not move
 * one of these.
 *
 *   consensus_rules_digest    sha256 over the DECIDED VALUES of every gate in
 *                             SHARED_GATES, with the gate-by-gate preimage kept
 *                             beside it. Comparable across repos: it answers
 *                             "same rules?".
 *   hub_only_rules_digest     sha256 over the rows in hub_rows.js that are not
 *                             already named by SHARED_GATES, with the gate-by-gate
 *                             preimage kept beside it. These rules have no indexer
 *                             twin, so they stay separate from the cross-repo digest
 *                             above. Not pure either: see TWO OF THE SIX below.
 *   gates_field_hash          sha256 of the GATES field this hub signs into a
 *                             ROLLCALL v1 epoch, which is
 *                             knownGateKeys().join(','). Built by gatesFor()
 *                             in rollcall/round.js and hashed by gatesHash()
 *                             in rollcall/rollcall_canonical.js.
 *   coin_consensus_pins       the coin registry's consensus hash for every
 *                             (coin, network) PAIR, not one number per network.
 *   hub_schema_version        the mirror-row schema every reader checks for
 *                             strict equality before applying a hub row.
 *   carrier_logic_digest      sha256 over the sorted id=hash lines of
 *                             bin/pins/carrier-logic.json, the token-stream pin
 *                             of every gate carrier's LOGIC. Read from the pin,
 *                             not the tree: the pin's own guard measures the tree.
 *                             Answers "same logic?" for THIS repo only: each repo
 *                             pins its own carrier membership (the rule in
 *                             bin/lib/carrier_logic_pin_ops.js, keyed by package
 *                             name), so the indexer's and sync's values differ
 *                             from this one by design and are never compared with
 *                             it. Cross-repo agreement is held per shared id by
 *                             test (c) of test/unit/repo_guards/carrier_logic_pin.test.js.
 *
 * WHY THE GATES MAP IS PINNED AND NOT JUST THE DIGEST, and this is the whole
 * reason this script exists rather than a one-line hash. Two digests that differ
 * say nothing about what to fix; the map turns "the digest changed" into "these
 * gates changed", which is the sentence an operator can act on, and it is what
 * makes an environment-shifted digest diagnosable in one read (see TWO OF THE
 * SIX below). The SIGNED wire field is knownGateKeys().join(','), built from
 * the key list alone, so it reads the same whether or not a carrier resolves.
 * That is why consensus_rules_digest takes each gate from the activation
 * registry, or a function-valued one from src/consensus/gates/<stem>_gate.js,
 * and THROWS naming the key when neither is there: this script then prints no
 * pin and exits 2 with that one line, so a moved carrier cannot hide inside a
 * well-formed digest. `<absent>` survives as the sentinel that module's
 * diffGates uses for a key a peer's map lacks, not as a value this build emits.
 *
 * WHY THE COIN PIN IS PER PAIR. Calculate the registry hash with
 * consensusHash(tick, network) in coins/index.js. Arm mainnet in the 1.0.x
 * re-cut by operator ruling 2026-12-06. Pin every shipped network and coin.
 * Keep one number per pair so a moved chain cannot hide inside a network-wide
 * average.
 *
 * WHY NO LEDGER READ. The indexer's copy of this tool also reads the tip
 * state_hash from its blocks table. The hub has no chain of its own to read: it
 * is the config oracle, so its identity is entirely code-derived and this
 * script opens no socket, reads no .env and needs no database.
 *
 * TWO OF THE SIX ARE NOT PURE, AND IT MATTERS FOR ANY PIN. Both rules digests
 * hash gate VALUES, and a regtest venue arms some gates from its own
 * environment rather than from a committed height, so the same build reports one
 * digest in a bare checkout and another inside a configured container. The
 * cross-repo digest moves with the REGTEST_ARMING variables; the hub-only digest
 * moves with XC_OFFER_LIST_REGTEST_ACTIVATION and REGTEST_ENVELOPE_NETWORK_BINDING_AT
 * through the entry's overlays (src/consensus/gate_registry.js). A reading records both sets as `env`
 * (a pin with none was taken bare), --compare refuses (exit 2) a pin taken under
 * another or shaped for another tool, and `consensus_rules_gates` and
 * `hub_only_rules_gates` in the JSON output name the gate behind a mismatch.
 *
 * USAGE
 *   node bin/consensus-identity.js                    human summary
 *   node bin/consensus-identity.js --json             the full pin on stdout
 *   node bin/consensus-identity.js --out <file>       write the pin as JSON
 *   node bin/consensus-identity.js --root <dir>       measure another checkout
 *   node bin/consensus-identity.js --assert-no-absent exit 1 if any gate reads
 *                                                     `<absent>`; a gate with no
 *                                                     registry row and, if it
 *                                                     is function-valued, no
 *                                                     loadable carrier is the
 *                                                     exit-2 refusal above,
 *                                                     flag or no flag
 *   node bin/consensus-identity.js --compare <pin>    diff a tree against a pin,
 *                                                     exit 1 on any difference
 *   node bin/consensus-identity.js --help             print this usage banner
 *
 ********************************************************************/

'use strict';

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

// The checkout under measurement. A binding rather than a constant so `--root`
// can aim it at another hub worktree: several lanes of a restructure run at once
// in separate trees and each has to be able to take this reading against its own.
let REPO_ROOT = path.resolve(__dirname, '..');

/**
 * The absent-gate sentinel of the rules module that produced the gates map, so under
 * --root the filter matches the measured tree's spelling, as the indexer twin does.
 * @param {{ABSENT: string}} rulesModule the measured checkout's digest module
 * @returns {string}
 */
function absentSentinel(rulesModule) {
    const sentinel = rulesModule.ABSENT;
    // A missing export would filter on undefined, which no projected gate reads, so --assert-no-absent would pass silently.
    if (typeof sentinel !== 'string' || sentinel === '') {
        throw new Error('src/consensus_rules_digest.js exports no ABSENT sentinel, so absent gates cannot be named');
    }
    return sentinel;
}

// The row a function-valued shared gate prints: present, body not digested (see SHARED_GATES).
const FUNCTION_GATE = '<function>';

// Name every gate row, since a function canonicalizes to undefined and JSON would drop it.
function projectGates(gates) {
    const out = {};
    for (const key of Object.keys(gates)) out[key] = gates[key] === undefined ? FUNCTION_GATE : gates[key];
    return out;
}

/**
 * The hub-only registry rows and their digest. The row source is the membership
 * list minus keys already assigned to SHARED_GATES. Its data-only shape is guarded
 * by the registry layout suite, so adding a new row cannot leave the identity
 * tool's separate hardcoded list stale.
 * @param {{canonical: Function}} rulesModule the measured checkout's digest module
 * @returns {{digest: string, gates: object}}
 */
function hubOnlyRulesIdentity(rulesModule) {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'src/consensus/gate_registry/hub_rows.js'), 'utf8');
    const rowKeys = Array.from(source.matchAll(/^addGate\('([^']+)'/gm), (match) => match[1]);
    if (!rowKeys.length) throw new Error('hub_rows.js has no registry rows');
    if (new Set(rowKeys).size !== rowKeys.length) throw new Error('hub_rows.js has a duplicate registry row');
    const sharedKeys = new Set(rulesModule.SHARED_GATES.flatMap(([stem, names]) =>
        names.map((name) => `${stem}.${name}`)));
    const keys = rowKeys.filter((key) => !sharedKeys.has(key));

    const registry = loadFromRepo('src/consensus/gate_registry.js');
    const gates = {};
    for (const key of keys.sort()) gates[key] = rulesModule.canonical(registry.get(key));
    const preimage = Object.keys(gates).map((key) => `${key}=${gates[key]}`).join('\n');
    return {
        digest: crypto.createHash('sha256').update(preimage, 'utf8').digest('hex'),
        gates,
    };
}

/**
 * Measure `dir` instead of the checkout this script lives in.
 * @param {string} dir a hub checkout
 * @returns {string} the resolved root
 */
function setRepoRoot(dir) { REPO_ROOT = path.resolve(dir); return REPO_ROOT; }

/** A module of the measured checkout, by repo-relative path. */
function loadFromRepo(rel) {
    // Resolved against REPO_ROOT rather than required relatively, so --root
    // actually reaches the other tree instead of silently re-reading this one.
    return require(path.join(REPO_ROOT, rel));
}

/**
 * The coin registry's consensus hash for every (coin, network) pair, plus which
 * pairs carry an armed CONSENSUS_CONFIG_PIN to be checked against.
 *
 * @returns {{pairs: object, pinnedNetworks: string[], unpinnedNetworks: string[]}}
 */
function coinConsensusPins() {
    const coins = loadFromRepo('src/coins/index.js');
    const { CONSENSUS_CONFIG_PIN } = loadFromRepo('src/coins/consensus_pin.js');

    const pairs = {};
    for (const network of coins.NETWORKS) {
        for (const tick of coins.ALLOWED_COINS) {
            pairs[`${tick}:${network}`] = coins.consensusHash(tick, network);
        }
    }
    const pinned = [];
    const unpinned = [];
    for (const network of coins.NETWORKS) {
        // Treat a null pin as a deliberate skip, not a missing value.
        // Arm mainnet in the 1.0.x re-cut by operator ruling 2026-12-06.
        // Record the distinction so a later reader does not treat a skip as drift.
        (CONSENSUS_CONFIG_PIN[network] ? pinned : unpinned).push(network);
    }
    return { pairs, pinnedNetworks: pinned, unpinnedNetworks: unpinned };
}

/**
 * The six values, read from the source tree with no socket or database; both rules
 * digests and their gates maps also move with the regtest arming recorded as `env`.
 * @returns {object}
 */
function codeIdentity() {
    const rulesModule = loadFromRepo('src/consensus_rules_digest.js');
    const ABSENT = absentSentinel(rulesModule);
    const { HUB_SCHEMA_VERSION } = loadFromRepo('src/hub_schema_version.js');
    const logicPin = loadFromRepo('bin/lib/carrier_logic_pin.js');
    // The measured checkout's registry, whose exported canonicaliser consensusHash uses.
    const coins = loadFromRepo('src/coins/index.js');

    const rules = rulesModule.computeConsensusRulesDigest();
    const gates = projectGates(rules.gates);
    const hubOnlyRules = hubOnlyRulesIdentity(rulesModule);
    // The GATES field verbatim, because the hash alone cannot be checked by hand
    // against a wire capture and this is the string the hub signs.
    const gatesField = rulesModule.knownGateKeys().join(',');
    const coinPins = coinConsensusPins();

    const absentGates = Object.keys(gates).filter((k) => gates[k] === ABSENT).sort();

    return {
        consensus_rules_digest: rules.digest,
        // The gate-by-gate preimage. See WHY THE GATES MAP IS PINNED: without it
        // a digest mismatch cannot be traced to the gate that moved.
        consensus_rules_gates: gates,
        gate_key_count: Object.keys(gates).length,
        absent_gates: absentGates,
        hub_only_rules_digest: hubOnlyRules.digest,
        hub_only_rules_gates: hubOnlyRules.gates,
        hub_only_gate_key_count: Object.keys(hubOnlyRules.gates).length,
        gates_field: gatesField,
        gates_field_hash: crypto.createHash('sha256').update(gatesField, 'utf8').digest('hex'),
        coin_consensus_pins: coinPins.pairs,
        coin_consensus_pin_hash: crypto.createHash('sha256').update(coins.canonicalJson(coinPins.pairs)).digest('hex'),
        coin_pin_armed_networks: coinPins.pinnedNetworks,
        coin_pin_skipped_networks: coinPins.unpinnedNetworks,
        hub_schema_version: HUB_SCHEMA_VERSION,
        carrier_logic_digest: logicPin.digest(logicPin.readPin(REPO_ROOT)),
        // The regtest arming this reading was taken under; --compare refuses a pin taken under another.
        env: armingEnv(process.env),
    };
}

// Each arming variable read BY NAME, for the reason ENV_READERS in shared_rows.js gives.
const ARMING_READERS = {
    XC_ANCHOR_ROW_ROOT_REGTEST_ACTIVATION: (env) => env.XC_ANCHOR_ROW_ROOT_REGTEST_ACTIVATION,
    XC_ANCHOR_FOLD_REGTEST_ACTIVATION:    (env) => env.XC_ANCHOR_FOLD_REGTEST_ACTIVATION,
    XC_ANCHOR_STAKE_REGTEST_ACTIVATION:   (env) => env.XC_ANCHOR_STAKE_REGTEST_ACTIVATION,
    XC_ANCHOR_SLASH_REGTEST_ACTIVATION:   (env) => env.XC_ANCHOR_SLASH_REGTEST_ACTIVATION,
    XC_ROLLCALL_REGTEST_ACTIVATION:       (env) => env.XC_ROLLCALL_REGTEST_ACTIVATION,
    XC_ROLLCALL_GATES_REGTEST_ACTIVATION: (env) => env.XC_ROLLCALL_GATES_REGTEST_ACTIVATION,
    XC_MIRROR_ADMISSION_ACTIVATION:       (env) => env.XC_MIRROR_ADMISSION_ACTIVATION,
    XC_AMOUNTS_PRICE_REGTEST_ACTIVATION:  (env) => env.XC_AMOUNTS_PRICE_REGTEST_ACTIVATION,
    XC_AMOUNTS_PRICE_REGTEST_TIME:        (env) => env.XC_AMOUNTS_PRICE_REGTEST_TIME,
    XC_CONTRACTS_REGTEST_ACTIVATION:      (env) => env.XC_CONTRACTS_REGTEST_ACTIVATION,
    XC_LISTS_MARKET_REGTEST_ACTIVATION:   (env) => env.XC_LISTS_MARKET_REGTEST_ACTIVATION,
    XC_LISTS_MARKET_REGTEST_TIME:         (env) => env.XC_LISTS_MARKET_REGTEST_TIME,
    XC_OFFER_LIST_REGTEST_ACTIVATION:     (env) => env.XC_OFFER_LIST_REGTEST_ACTIVATION,
    XC_REMOTE_TOKEN_ADMISSION_REGTEST_ACTIVATION: (env) => env.XC_REMOTE_TOKEN_ADMISSION_REGTEST_ACTIVATION,
    XC_PASS_PROGRESS_RETIREMENT_REGTEST_ACTIVATION: (env) => env.XC_PASS_PROGRESS_RETIREMENT_REGTEST_ACTIVATION,
    XC_SLASH_HISTORICAL_SET_REGTEST_ACTIVATION: (env) => env.XC_SLASH_HISTORICAL_SET_REGTEST_ACTIVATION,
    XC_ANCHOR_REWARD_COPY_SELECTION_REGTEST_ACTIVATION: (env) => env.XC_ANCHOR_REWARD_COPY_SELECTION_REGTEST_ACTIVATION,
    XC_TOKEN_SUPPLY_REPRESENTATION_REGTEST_ACTIVATION: (env) => env.XC_TOKEN_SUPPLY_REPRESENTATION_REGTEST_ACTIVATION,
    XC_DISPENSER_FIAT_PRICING_REGTEST_ACTIVATION: (env) => env.XC_DISPENSER_FIAT_PRICING_REGTEST_ACTIVATION,
    XC_BRIDGE_POLICY_APPLY_ORDER_REGTEST_ACTIVATION: (env) => env.XC_BRIDGE_POLICY_APPLY_ORDER_REGTEST_ACTIVATION,
    XC_VM_EMISSION_AMOUNT_FORMAT_REGTEST_ACTIVATION: (env) => env.XC_VM_EMISSION_AMOUNT_FORMAT_REGTEST_ACTIVATION,
    XC_EXECUTE_FEE_CAP_REGTEST_ACTIVATION: (env) => env.XC_EXECUTE_FEE_CAP_REGTEST_ACTIVATION,
    XC_EXECUTE_NATIVE_METERED_GAS_REGTEST_ACTIVATION: (env) => env.XC_EXECUTE_NATIVE_METERED_GAS_REGTEST_ACTIVATION,
    XC_VOTE_V3_TICK_EXISTENCE_REGTEST_ACTIVATION: (env) => env.XC_VOTE_V3_TICK_EXISTENCE_REGTEST_ACTIVATION,
    XC_MATCH_ORIGIN_OPEN_REGTEST_ACTIVATION: (env) => env.XC_MATCH_ORIGIN_OPEN_REGTEST_ACTIVATION,
    XC_MATCH_EQUAL_PRICE_OLDEST_FIRST_REGTEST_ACTIVATION: (env) => env.XC_MATCH_EQUAL_PRICE_OLDEST_FIRST_REGTEST_ACTIVATION,
    XC_REASSEMBLE_CHUNK_PARENT_STATUS_REGTEST_ACTIVATION: (env) => env.XC_REASSEMBLE_CHUNK_PARENT_STATUS_REGTEST_ACTIVATION,
    XC_UNSTAKE_DELEGATED_ROW_JOURNAL_REGTEST_ACTIVATION: (env) => env.XC_UNSTAKE_DELEGATED_ROW_JOURNAL_REGTEST_ACTIVATION,
    XC_ANCHOR_CHECKPOINT_SEQ_BIND_REGTEST_ACTIVATION: (env) => env.XC_ANCHOR_CHECKPOINT_SEQ_BIND_REGTEST_ACTIVATION,
    XC_DIVIDEND_EMPTY_ALLOW_LIST_DENIES_REGTEST_ACTIVATION: (env) => env.XC_DIVIDEND_EMPTY_ALLOW_LIST_DENIES_REGTEST_ACTIVATION,
    XC_AIRDROP_ZERO_LEGS_OMITTED_REGTEST_ACTIVATION: (env) => env.XC_AIRDROP_ZERO_LEGS_OMITTED_REGTEST_ACTIVATION,
    XC_TICK_NORMALIZE_REGTEST_ACTIVATION: (env) => env.XC_TICK_NORMALIZE_REGTEST_ACTIVATION,
    XC_ATTEST_CHAIN_RESPONSE_REGTEST_ACTIVATION: (env) => env.XC_ATTEST_CHAIN_RESPONSE_REGTEST_ACTIVATION,
    REGTEST_ENVELOPE_NETWORK_BINDING_AT: (env) => env.REGTEST_ENVELOPE_NETWORK_BINDING_AT,
};

// Arm the hub-only rows through the entry's own overlay in src/consensus/gate_registry.js,
// which the byte-twin REGTEST_ARMING cannot name; they move hub_only_rules_digest.
const HUB_ONLY_ARMING = Object.freeze([
    'XC_OFFER_LIST_REGTEST_ACTIVATION',
    'REGTEST_ENVELOPE_NETWORK_BINDING_AT'
]);

/**
 * Every variable REGTEST_ARMING or HUB_ONLY_ARMING names, mapped to its raw value, null when unset.
 * @param {object} env the environment to read
 * @returns {Object<string, string|null>}
 */
function armingEnv(env) {
    // The measured checkout's list, so under --root env names the variables that armed that tree's digest.
    const { REGTEST_ARMING } = loadFromRepo('src/consensus/gate_registry/shared_rows.js');
    const names = Object.values(REGTEST_ARMING).map((rule) => rule.env).concat(HUB_ONLY_ARMING);
    const out = {};
    for (const name of Array.from(new Set(names)).sort()) {
        // A variable with no reader would arm the digest unrecorded, so it is a refusal.
        if (!ARMING_READERS[name]) throw new Error(`REGTEST_ARMING names ${name}, which armingEnv has no reader for`);
        const raw = ARMING_READERS[name](env);
        out[name] = raw === undefined ? null : String(raw);
    }
    return out;
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Refuse a pin --compare cannot judge, so a wrong input or a venue effect is
 * one named line (exit 2), never a list of differences read as drift.
 *
 * @param {*} pin the parsed pin file
 * @param {string} pinPath named in every refusal
 * @param {object} nowEnv armingEnv() of this run; a pin with no `env` was taken bare
 */
function checkPin(pin, pinPath, nowEnv) {
    if (!isPlainObject(pin)) throw new Error(`${pinPath}: a pin must be a JSON object`);
    if ('bare_checkout' in pin || 'armed_regtest_venue' in pin || 'armed_map_fingerprint' in pin) {
        throw new Error(`${pinPath}: an indexer identity; compare it with the indexer's bin/consensus-identity.js`);
    }
    if (typeof pin.consensus_rules_digest !== 'string' || !('hub_schema_version' in pin)) {
        throw new Error(`${pinPath}: not a hub consensus identity`);
    }
    if ('env' in pin && !isPlainObject(pin.env)) throw new Error(`${pinPath}: env must be a JSON object`);
    const pinEnv = pin.env || {};
    const shown = (v) => (v === null || v === undefined ? 'unset' : JSON.stringify(String(v)));
    const moved = Array.from(new Set(Object.keys(pinEnv).concat(Object.keys(nowEnv)))).sort()
        .filter((name) => shown(pinEnv[name]) !== shown(nowEnv[name]))
        .map((name) => `${name}: pin ${shown(pinEnv[name])}, now ${shown(nowEnv[name])}`);
    if (moved.length) {
        throw new Error(`${pinPath}: taken under a different regtest arming environment (${moved.join('; ')}); `
            + 'take both readings under the same environment');
    }
}

const EXPANDED_FIELDS = new Set(['consensus_rules_gates', 'hub_only_rules_gates', 'coin_consensus_pins']);

function sameIdentityValue(before, after) {
    if ((before !== null && typeof before === 'object') || (after !== null && typeof after === 'object')) {
        return JSON.stringify(before) === JSON.stringify(after);
    }
    return before === after;
}

function compareTopLevelFields(pin, fresh) {
    const differences = [];
    const fields = Array.from(new Set(Object.keys(pin).concat(Object.keys(fresh)))).sort();
    for (const field of fields) {
        if (field === 'env') continue;
        if (EXPANDED_FIELDS.has(field)) {
            const pinKeys = isPlainObject(pin[field]) ? Object.keys(pin[field]) : [];
            const freshKeys = isPlainObject(fresh[field]) ? Object.keys(fresh[field]) : [];
            if (pinKeys.length || freshKeys.length) continue;
        }
        const pinHas = Object.prototype.hasOwnProperty.call(pin, field);
        const freshHas = Object.prototype.hasOwnProperty.call(fresh, field);
        if (pinHas && freshHas && sameIdentityValue(pin[field], fresh[field])) continue;
        differences.push({
            kind: pinHas && freshHas ? 'value' : (freshHas ? 'field_added' : 'field_dropped'),
            field,
            before: pinHas ? pin[field] : null,
            after: freshHas ? fresh[field] : null,
        });
    }
    return differences;
}

/**
 * Pin against tree, value by value. Every field either side carries is checked
 * except env, which checkPin handles. The three maps are expanded key by key so
 * "the digest moved" becomes a difference an operator can act on.
 *
 * @param {object} pin a previously written identity
 * @param {object} fresh the identity of the tree under test
 * @returns {object[]} one entry per difference, empty when they agree
 */
function compare(pin, fresh) {
    const differences = compareTopLevelFields(pin, fresh);
    const gateKeys = Array.from(new Set(
        Object.keys(pin.consensus_rules_gates || {}).concat(Object.keys(fresh.consensus_rules_gates || {})),
    )).sort();
    for (const key of gateKeys) {
        const before = (pin.consensus_rules_gates || {})[key];
        const after = (fresh.consensus_rules_gates || {})[key];
        if (before === after) continue;
        differences.push({
            kind: after === undefined ? 'gate_dropped' : (before === undefined ? 'gate_added' : 'gate_value'),
            field: key,
            before: before === undefined ? null : before,
            after: after === undefined ? null : after,
        });
    }
    const hubGateKeys = Array.from(new Set(
        Object.keys(pin.hub_only_rules_gates || {}).concat(Object.keys(fresh.hub_only_rules_gates || {})),
    )).sort();
    for (const key of hubGateKeys) {
        const before = (pin.hub_only_rules_gates || {})[key];
        const after = (fresh.hub_only_rules_gates || {})[key];
        if (before === after) continue;
        differences.push({
            kind: after === undefined ? 'hub_gate_dropped' : (before === undefined ? 'hub_gate_added' : 'hub_gate_value'),
            field: key,
            before: before === undefined ? null : before,
            after: after === undefined ? null : after,
        });
    }
    for (const pair of Array.from(new Set(
        Object.keys(pin.coin_consensus_pins || {}).concat(Object.keys(fresh.coin_consensus_pins || {})),
    )).sort()) {
        const before = (pin.coin_consensus_pins || {})[pair];
        const after = (fresh.coin_consensus_pins || {})[pair];
        if (before !== after) differences.push({ kind: 'coin_pin', field: pair, before: before || null, after: after || null });
    }
    return differences;
}

function parseArgs(argv) {
    const opts = { json: false, assertNoAbsent: false };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        // Refuse a missing value or a following flag: consumed as a path, `--out
        // --assert-no-absent` would drop the assertion and exit 0.
        const takeValue = () => {
            const value = argv[i + 1];
            if (value === undefined || value.startsWith('-')) throw new Error(`${arg} requires a value`);
            i += 1;
            return value;
        };
        if (arg === '--json') opts.json = true;
        else if (arg === '--assert-no-absent') opts.assertNoAbsent = true;
        else if (arg === '--root') opts.root = path.resolve(takeValue());
        else if (arg === '--out') opts.out = path.resolve(takeValue());
        else if (arg === '--compare') opts.compare = path.resolve(takeValue());
        else if (arg === '--help' || arg === '-h') opts.help = true;
        // A misspelt flag would otherwise run as the default reading and exit 0,
        // which a caller checking --assert-no-absent would take as a pass.
        else throw new Error(`unknown flag: ${arg}`);
    }
    return opts;
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
        return;
    }
    if (opts.root) setRepoRoot(opts.root);

    const identity = codeIdentity();

    // Check before compare so a pin carrying the same absent row cannot pass.
    if (opts.assertNoAbsent && identity.absent_gates.length) {
        console.error(`ABSENT GATES (${identity.absent_gates.length}): the digest is over a rules set this build `
            + 'has lost:');
        for (const key of identity.absent_gates) console.error(`  ${key}`);
        process.exitCode = 1;
    }

    if (opts.compare) {
        const pin = JSON.parse(fs.readFileSync(opts.compare, 'utf8'));
        checkPin(pin, opts.compare, identity.env);
        const differences = compare(pin, identity);
        if (!differences.length) {
            console.log(`consensus identity holds against ${opts.compare}`);
            return;
        }
        console.log(`${differences.length} difference(s) against ${opts.compare}:`);
        const printable = (value) => typeof value === 'string' ? value : JSON.stringify(value);
        for (const d of differences) {
            console.log(`  ${d.kind} ${d.field}: ${printable(d.before)} -> ${printable(d.after)}`);
        }
        process.exitCode = 1;
        return;
    }

    if (opts.out) {
        fs.mkdirSync(path.dirname(opts.out), { recursive: true });
        fs.writeFileSync(opts.out, `${JSON.stringify(identity, null, 2)}\n`);
    }
    if (opts.json) {
        console.log(JSON.stringify(identity, null, 2));
    } else {
        console.log(`consensus_rules_digest:   ${identity.consensus_rules_digest}`);
        console.log(`gate keys:                ${identity.gate_key_count} (${identity.absent_gates.length} absent)`);
        console.log(`hub_only_rules_digest:    ${identity.hub_only_rules_digest}`);
        console.log(`hub-only gate keys:       ${identity.hub_only_gate_key_count}`);
        console.log(`gates_field_hash:         ${identity.gates_field_hash}`);
        console.log(`coin_consensus_pin_hash:  ${identity.coin_consensus_pin_hash}`);
        for (const pair of Object.keys(identity.coin_consensus_pins).sort()) {
            console.log(`  ${pair.padEnd(22)}${identity.coin_consensus_pins[pair]}`);
        }
        console.log(`coin pins armed on:       ${identity.coin_pin_armed_networks.join(', ') || 'none'}`);
        console.log(`coin pins skipped on:     ${identity.coin_pin_skipped_networks.join(', ') || 'none'}`);
        console.log(`hub_schema_version:       ${identity.hub_schema_version}`);
        console.log(`carrier_logic_digest:     ${identity.carrier_logic_digest}`);
        const armed = Object.keys(identity.env).filter((name) => identity.env[name] !== null);
        console.log(`regtest arming env:       ${armed.map((n) => `${n}=${identity.env[n]}`).join(', ') || 'none'}`);
        if (opts.out) console.log(`\nwritten to ${opts.out}`);
    }
}

function refusalLine(error) {
    const message = error && error.message ? error.message : String(error);
    return `consensus-identity: ${String(message).split(/\r?\n/, 1)[0]}`;
}

if (require.main === module) {
    // Caught here rather than left to Node's default uncaught-exception handler,
    // which exits 1 with a raw stack. Both copies share the exit-2 contract: one
    // clean stderr line prefixed "consensus-identity: ".
    try { main(); } catch (e) { console.error(refusalLine(e)); process.exit(2); }
}

module.exports = {
    codeIdentity,
    coinConsensusPins,
    compare,
    checkPin,
    armingEnv,
    refusalLine,
    setRepoRoot,
    // The measured checkout, as a call rather than a binding: a consumer that
    // captured the value at require time would keep reading the default after
    // --root moved it.
    repoRoot: () => REPO_ROOT,
    absentSentinel,
};
