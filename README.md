<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright © 2025-2026 Dankest, LLC -->

# XChain Platform Hub

<p align="center">
  <img src="https://img.shields.io/badge/version-1.0.9-blue" alt="Version">
  <img src="https://img.shields.io/badge/tests-12%2C657%2B%20passing-brightgreen" alt="Tests">
  <img src="https://img.shields.io/badge/node-%3E%3D22-green" alt="Node">
  <img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-blue" alt="License">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/coverage-unit%20%7C%20integration%20%7C%20e2e%20%7C%20boundary%20%7C%20security%20%7C%20fuzz%20%7C%20chaos%20%7C%20mutation%20%7C%20regression%20%7C%20performance%20%7C%20smoke-brightgreen" alt="Coverage">
</p>

Decentralized config oracle, price oracle, and cross-chain coordinator for the XChain Platform. Validators form a P2P gossip network with PBFT consensus, Ed25519 identity, trimmed-median price aggregation, cross-chain attestation, and off-chain governance.

## Features

- **Service config registry**: stores connection parameters for all XChain services across BTC, LTC, DOGE on mainnet, testnet, and regtest
- **PBFT consensus**: config writes go through a 2/3+ validator consensus round
- **P2P gossip**: WebSocket-based peer mesh with heartbeat, reconnection, and message deduplication
- **Ed25519 validator identity**: cryptographic message signing and verification
- **Decentralized price oracle**: validators fetch prices from CoinGecko and CoinMarketCap, aggregate via trimmed median, finalize via PBFT consensus
- **Fee quotes**: gas -> XCHAIN -> native coin conversion using live oracle prices
- **Cross-chain attestation**: PBFT-based attestation for cross-chain actions with per-chain-pair validator filtering
- **External attestation framework**: contracts emit `ATTEST` v0 (request, via `xchain.attestation` VM namespace); validators in the responsible-set fetch from the named provider, reach PBFT consensus, and publish `ATTEST` v1 (response) on-chain. Built-in providers: `http_get` (byte-equality) and `llm` (Claude judge-model)
- **Capability-based staking**: five independent capabilities (`price`, `cross_chain`, `oracle_publish`, `attestation`, `full_node`) auto-qualify per validator based on aggregate stake amount vs governance-configurable `min_stake[capability]`; per-capability self-tests gate local participation
- **Block-boundary quorum snapshot**: every PBFT round locks N at a specific `block_index` via the indexer, so the qualified validator set is deterministic federation-wide even as stake drifts. The locked quorum governs the whole round so leader election and proposal phases cannot diverge when validators join or unstake mid-round
- **SWAP lifecycle tracking**: tracks cross-chain swaps through initiated -> attested -> executed -> settled -> failed
- **Reorg propagation**: cross-chain reorg detection, hub rollback, and coordinated chain rollback via PBFT consensus
- **Governance**: off-chain PBFT voting for parameter changes (7-day voting period, 2/3+ approval, 50% quorum)
- **Reward tracking**: per-round XCHAIN rewards for oracle participants, recorded hub-locally; the indexer derives its own consensus reward rows from on-chain bytes
- **Slash detection**: price deviation (>5%), repeated deviation (3+ in 24h), non-participation (30+ missed rounds), and attestation divergence (byte_equality providers)
- **Leader rotation**: deterministic per-sequence leader; after activation, a timed-out config sequence is abandoned and the unchanged config retries once at a later leader slot, unless a later config has committed on that hub since the round opened
- **Multi-instance**: multiple hub instances against shared MariaDB with consumer fallback
- **Single-node fallback**: all consensus operations apply directly when no peers are connected
- **Network-aware chain tips**: `pushchaintip` carries `network` (mainnet/testnet/regtest); consensus anchors against the matching tip with fallback to indexer's `getlatestblock`
- **State checkpoints and ANCHOR publishing**: `StateCheckpointEngine` quorum-signs per-chain ledger/actions/contract hash checkpoints; `StateAnchorPublisher` elects a leader from the `oracle_publish` snapshot and writes ANCHOR v0/v1/v2 transactions to DOGE with a failover ladder; archive batches carry both DEX matches and XCALL relay rows
- **MariaDB storage**: 23 relational tables with circuit breaker and exponential backoff
- **Docker-ready**: Dockerfile for containerized deployment via xchain-node
- **API authentication**: `X-Api-Key` required for JSON-RPC write methods when `HUB_API_KEY` is set; `getallconfigs` is a separately auth-gated sensitive read (DB and RPC passwords are redacted unless the call sets `include_secrets`, which needs `HUB_CONFIG_SECRETS_API_KEY`, or `HUB_API_KEY` when that is unset), with `HUB_SENSITIVE_READ_AUTH=0` as an emergency opt-out
- **Chain registry endpoint**: `GET /api/v1/chain-registry` serves the wallet/SDK bootstrap chain descriptors, Ed25519-signed when the hub has an identity

## Documentation

Full hub documentation is available in the [xchain-documentation](https://github.com/XChain-Platform/xchain-documentation/tree/master/components/hub) repository:

| Document | Description |
|---|---|
| [README](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/hub/README.md) | Overview, installation, quick start, service discovery, multi-instance deployment |
| [Architecture](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/hub/architecture.md) | Subsystem design, P2P gossip, PBFT consensus, oracle pipeline, cross-chain engine |
| [Configuration](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/hub/configuration.md) | All environment variables, database schema, connection pool, validator identity |
| [API](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/hub/api.md) | JSON-RPC method reference: config, validators, oracle, attestations, swaps, reorgs, governance |
| [Database](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/hub/database.md) | Full schema reference: 23 tables for config, validators, oracle, attestations, governance |
| [Operations](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/hub/operations.md) | Running, Docker, resilience, troubleshooting |
| [Decentralization](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/hub/decentralization.md) | Evolution from centralized oracle to decentralized validator network (all phases complete) |
| [Telemetry API](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/hub/telemetry-api.md) | REST routes for the anonymous node-operator usage census |

## Quick Start

```bash
# Install dependencies
npm install

# Configure environment
cat > .env << 'EOF'
HUB_HOST=0.0.0.0
HUB_PORT=10000
HUB_DB_HOST=127.0.0.1
HUB_DB_PORT=3306
HUB_DB_NAME=XChain_Hub
HUB_DB_USER=xchain
HUB_DB_PASS=password
EOF

# Start the hub
npm run api
```

The hub automatically creates the database and all tables on first startup. Without `P2P_VALIDATOR_ADDR`, it runs in standalone mode (config oracle only). Set P2P variables to activate the full validator stack.

## Multi-Instance Deployment

Multiple hub instances can run against the same MariaDB database for high availability. Consumer services use `HUB_VALIDATORS` to specify a comma-separated list of hub endpoints:

```env
HUB_VALIDATORS=hub1.local:10000,hub2.local:10000,hub3.local:10000
```

Consumers try each endpoint in order and fall back to the next if one is unreachable.

## Environment Variables

### Core

| Variable | Required | Default | Description |
|---|---|---|---|
| `HUB_HOST` | No | `0.0.0.0` | Host to bind the API server |
| `HUB_PORT` | Yes | (none) | Port for the JSON-RPC API |
| `HUB_DB_HOST` | Yes | (none) | MariaDB host |
| `HUB_DB_PORT` | Yes | (none) | MariaDB port |
| `HUB_DB_NAME` | Yes | (none) | MariaDB database name |
| `HUB_DB_USER` | Yes | (none) | MariaDB username |
| `HUB_DB_PASS` | Yes | (none) | MariaDB password |

### Validator Mode (optional)

| Variable | Default | Description |
|---|---|---|
| `P2P_VALIDATOR_ADDR` | (none) | This validator's public address (activates validator mode) |
| `P2P_PORT` | `10001` | WebSocket P2P listen port |
| `SEED_NODES` | (none) | Comma-separated peer addresses |
| `SIGNING_PRIVKEY_HEX` | (none) | 64-hex-char Ed25519 private key seed |
| `ORACLE_EPOCH_START` | (none) | Oracle round-numbering anchor (Unix ms). Required in validator mode and must be identical across the federation. |
| `HUB_NETWORK` | (none) | Deployment network: `mainnet`, `testnet`, or `regtest`. Required when `P2P_VALIDATOR_ADDR` is set (hub exits with an error if missing or invalid). Must match the network the federated indexers are on. |
| `REGTEST_ENVELOPE_NETWORK_BINDING_AT` | `0` | Regtest-only Unix-time activation for network-bound gossip envelopes. Use `off`, `inert`, or `unarmed` during a rolling upgrade; public networks ignore this variable. |
| `HUB_CAPABILITY_CONFIG` | (none) | Path to the capability config JSON (see below). Required for `price`/`cross_chain`/`oracle_publish` to pass their self-tests and for `MIN_STAKE` qualification thresholds. |
| `COINGECKO_API_KEY` | (none) | CoinGecko API key |
| `COINMARKETCAP_API_KEY` | (none) | CoinMarketCap API key (enables second price source) |

### Capability Configuration (`HUB_CAPABILITY_CONFIG`)

In validator mode the hub runs a self-test per capability and tracks on-chain
stake to decide which capabilities it is qualified + ready to serve. The config
file supplies the `MIN_STAKE` qualification thresholds **and** the per-capability
self-test config blocks. Without it, `price`/`cross_chain`/`oracle_publish`
self-tests fail ("config missing"), and capabilities have no `MIN_STAKE` so they
stay **inactive** (the hub now fails closed rather than qualifying at a 0 threshold).
The file is hot-reloaded; edits apply without a restart.

**Every capability in the canonical registry must appear here**, with the
`MIN_STAKE` the pinned coin bundle carries (`src/coins/BTC.js`
`STAKING.CAPABILITIES`). A capability left out has no qualifying floor, so the
hub cannot build its snapshot and every consensus round for it fails closed;
the hub therefore refuses to start on any network and names the capability.
`XCHAIN_HUB_SKIP_MIN_STAKE_ASSERT=1` bypasses the check loudly.

```json
{
  "CAPABILITIES": {
    "price":          { "MIN_STAKE": "1000.00000000" },
    "cross_chain":    { "MIN_STAKE": "5000.00000000" },
    "oracle_publish": { "MIN_STAKE": "500.00000000"  },
    "attestation":    { "MIN_STAKE": "1000.00000000" },
    "full_node":      { "MIN_STAKE": "2000.00000000" }
  },
  "DISABLED_CAPABILITIES": [],
  "price":          { "sources": ["coingecko"], "fiats": ["USD"] },
  "cross_chain":    { "chains": { "BTC": { "rpc": "http://node:8332" } } },
  "oracle_publish": { "doge_address": "D...", "doge_wallet": "/path/to/wallet.dat" },
  "attestation":    { "providers": {} },
  "FULLNODE":       { "BTC_RPC": "http://node:8332" }
}
```

The `full_node` capability requires a reachable BTC RPC endpoint (`FULLNODE.BTC_RPC` in the config block; the legacy `full_node` block name is still accepted as an alias) and gates a distinct reward tranche for validators providing full-node services.

> Easiest path: run `xchain-node validator init`, which generates your signing
> key, prints the **pubkey to stake to**, and writes a starter
> `capabilities.json` that `xchain-node install` mounts into the hub container.

### External Attestation Framework (optional)

| Variable | Default | Description |
|---|---|---|
| `ATTESTATION_POLL_MS` | `3000` | How often AttestationRound polls the BTC indexer for new pending requests. With the hub serving at the tip this interval is the floor on how long a request waits before any validator starts work on it |
| `ATTESTATION_CONFIRMATIONS` | `3` | BTC blocks of confirmation before initiating an external provider fetch (reorg safety). Legacy-era value only: at and above `ATTEST_ZERO_CONF_ACTIVATION` for the network the hub serves a request at the tip it was mined in and the effective count is `0`, so this knob is inert there |
| `ATTESTATION_FETCH_TIMEOUT` | `20000` | Per-request provider fetch timeout (ms). Bounds both the provider fetch and the `judge_model` judge call, so the two legs of one round agree on how long a slow vendor may be. Raised from `10000` by operator ruling: a healthy-but-slow provider crossing 10 s cost the round an independent body, which byte_equality reads as a no_quorum rather than as a slow vendor |
| `ATTESTATION_RETRY_AFTER_MS` | `5 x ATTESTATION_POLL_MS` | How long an evaluated request is suppressed from re-polling before it can be re-evaluated (lets transiently-skipped requests retry) |
| `ATTESTATION_ROUND_TIMEOUT_MS` | `120000` | PBFT round lifetime before in-memory state is dropped |
| `ATTESTATION_QUEUE_PATH` | `./data/attestation-queue.jsonl` | FSYNC queue for in-flight ATTEST v1 (response) broadcasts |
| `HUB_BTC_SIGNER_MODULE` | (none) | Operator signer module for the BTC rail, same contract as `HUB_SIGNER_MODULE` (absent `chains` means BTC only). AttestationPublisher prefers it, and falls back to a `HUB_SIGNER_MODULE` whose `chains` include `BTC`. Its `broadcast(payload, { chain })` must run both P2SH phases, because a chain-era ATTEST v7 is too large for one OP_RETURN and binds only on a BTC indexer. A validator with no BTC route while the chain era is armed still boots, logs the missing settings at ERROR and reports them as `attest.chainEraBroadcastGap` in `/health`; a module that is set but fails to load, or whose `chains` leave out `BTC`, fails the boot |
| `BTC_ENCODER_URL` | (none) | xchain-encoder JSON-RPC URL on BTC. Required on a publishing validator once the chain-era response is armed: the re-publish after a reorg reads transaction status through it. Also the default broadcast pipeline, which cannot send a two-phase v7 |
| `BTC_ENCODER_API_KEY` | (none) | API key for the BTC encoder |
| `BTC_ADDRESS` | (none) | BTC address that pays the on-chain ATTEST v1 (response) broadcast fee |
| `BTC_PUBKEY_HEX` | (none) | Pubkey hex for the BTC_ADDRESS (encoder needs both for PSBT construction) |
| `HUB_LLM_AUTH_PREFERENCE` | (unset) | Set to `api` or `cli` to prefer that transport for both vendors. Unset preserves the legacy hub-scoped-first Claude order. Any other value stops startup with an actionable error. |
| `HUB_CLAUDE_CONFIG_DIR`, `HUB_CLAUDE_CODE_OAUTH_TOKEN` | (none) | Hub-scoped Claude CLI login. Ambient `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_OAUTH_TOKEN` are also accepted. |
| `HUB_ANTHROPIC_API_KEY`, `ANTHROPIC_API_KEY` | (none) | Claude direct API key. If a selected Claude CLI login fails authentication, this key is used as the fallback. |
| `HUB_CODEX_HOME`, `CODEX_HOME` | (none) | Codex CLI login directory containing `auth.json`. The default `~/.codex` login is also detected; `HUB_CODEX_DEFAULT_HOME` overrides that location. |
| `HUB_OPENAI_API_KEY`, `OPENAI_API_KEY` | (none) | OpenAI direct API key. If a selected Codex CLI login fails authentication, this key is used as the fallback. With no credential for either vendor, the LLM probe in `selfTest('attestation')` is skipped. |

The LLM fetch and judge models come from block-anchored provider configuration, not environment variables. The judge model falls back to `claude-haiku-4-5` when no pinned value is available.

See [Configuration](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/hub/configuration.md) for the full list of 30+ environment variables.

### Operator signer module (`HUB_SIGNER_MODULE`)

The hub holds no coin keys. `HUB_SIGNER_MODULE` names a CommonJS module you supply that signs and sends the Dogecoin transactions the hub pays for. Start from `docs/examples/doge-signer.example.js`; the full contract is at the top of `src/lib/signer_loader.js`.

**What to add to a module that exports `broadcast`**

1. Accept a second argument: `broadcast(payload, { beforeBroadcast })`.
2. Build and sign every transaction first. Then, if `beforeBroadcast` was given, `await beforeBroadcast([...])` with the signed transactions as hex strings, in the order you will send them: the funding transaction, then the reveal, or just the one transaction. If it throws, send nothing and pass the error on with `neverSent: true` set on it.
3. Export `callsBeforeBroadcast: true`. Only do this while step 2 holds. The hub trusts it: an archive with nothing saved is then read as never sent, and is sent again.

A module that exports only `walletSign` needs no change, because the hub saves the transaction itself.

**What this is for.** The hub writes archives to Dogecoin and must not pay for the same archive twice. If the reply to a send is lost, or the hub stops during one, the saved transactions let it look up that exact transaction and, if the network dropped it, send the same one again.

**What happens if you do not add it.** The module still loads and publishes as before. The difference shows only after a lost reply or a crash during an archive send. The hub then does not know which transaction to look for, so it does this:

- It publishes no new archive. Checkpoints still go out.
- Once the marker is older than `ANCHOR_INTENT_TTL_MS` (6 hours by default), it looks for the lost archive on chain and among the unconfirmed transactions of `DOGE_ADDRESS`, at every publishing pass and about every 15 minutes in between.
- It continues by itself when it finds that archive mined, or after 24 hours in which every completed lookup found nothing. Each lookup counts for the time since the one before it, but never for more than one hour, so time the hub was off does not count, and a hub that looks less than once an hour needs longer. A restart does not start the 24 hours over. A lookup that fails does not count.
- It follows the transactions that were unconfirmed at the first completed lookup, its own included, until each is mined or gone. While one of them waits the hub holds, and the 24 hours start over if one that is not known to be its own disappears unmined. A payment to the address that is first seen later is ignored, so it cannot prolong the hold.
- When the 24 hours end it logs one warning containing `A SECOND ARCHIVE HEAD MAY NOW BE PAID FOR`. If the first archive still confirms after that, both were paid.

These lookups need `DOGE_ADDRESS`, `DOGE_ENCODER_URL` and a DOGE indexer in the hub's own settings, even when the module has its own encoder. Without them no lookup completes and archives stay on hold; the hub logs one error at start that names what is missing. `DOGE_ADDRESS` must be the address the module pays from.

**With the transaction saved** the hub looks for exactly that one and sends the same bytes again when the network dropped it. Three cases take longer:

- The node refuses the saved transaction for a reason that lasts, such as a script or fee rule. If chain and mempool do not have it either, each such pass counts towards the same 24 hours, with the same warning at the end. They start over if the transaction is seen waiting or is accepted.
- The saved transaction spends one that has vanished, so the node reports an input missing. If chain and mempool have neither of them, each such pass counts towards the same 24 hours, with the same warning at the end. They start over when either one is seen again. If the input was spent by another confirmed transaction instead, the hold ends once that is buried.
- The transaction waits because its fee is too low for the miners. It can still confirm, so archives stay on hold until it does. The log line says that it is waiting and names it.

**How to see it.** Each held pass logs `ARCHIVE_HEAD_UNRESOLVED` with the reason. The anchor stats show the same as `archiveHold`: the batch, the reason, `nothingFoundSince`, and `needsOperator` when it may not end without you or its cause would hold the next archive too.

## Metrics and log shipping (optional, off by default)

A Prometheus `/metrics` endpoint and a structured log shim ship with the hub and
stay inert unless switched on: with no env set, no route is registered, no timer
starts and no socket opens. Turn the endpoint on with `METRICS_ENABLED=1` (add
`METRICS_TOKEN` to gate the scrape on a reachable box), and ship logs with
`LOG_SHIP_ENABLED=1` plus `LOG_SHIP_URL`. Variables are documented in
[the hub configuration page](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/hub/configuration.md); the exported metric names and the wiring
API are in [`src/observability/README.md`](src/observability/README.md).

This directory is the CANONICAL copy of the shared module. After
editing it, re-run `bin/sync-observability.sh` to refresh the vendored copies in
the sibling services; drift fails the parity check CI runs across those copies,
which you can run locally with `bin/sync-observability.sh --check`.

### Shim controls, and the defaults in force

These four names configure the shim itself. The fleet deploy path carries them
into the container: `xchain-node` forwards any of them set in the module config
store or in the deploy host's environment (`ModuleService.resolveObservabilityEnv`),
and the validator compose files name them outright. Nothing is fabricated when
neither source sets one, so these defaults hold on an unconfigured box:

| Variable | Default | Effect |
|---|---|---|
| `LOG_LEVEL` | `info` | Lowest level emitted. `debug` \| `info` \| `warn` \| `error`; an unrecognised value falls back to `info`. |
| `LOG_FORMAT` | `text` | `text` emits `<iso-ts> <level> [<service>] <msg> key=value`; `json` emits one NDJSON record per line. |
| `METRICS_ENABLED` | `false` | Registers the `/metrics` route. The counter registry is built either way, so counters are collected whether or not the route is exposed. |
| `XCHAIN_LOG_PATCH` | `1` | Routes bare `console.*` calls through the shim so they carry the level and service prefix. `0` leaves `console` untouched, which is what the test bootstrap sets. |

## Scripts

| Command | Description |
|---|---|
| `npm run api` | Start the hub API server |
| `bin/run-db-tiers.sh` | Run the DB-backed tiers against a throwaway MariaDB it starts and drops |
| `npm test` | Run unit tests (~11,741 tests) |
| `npm run test:integration` | Integration tests (~149 tests, requires MariaDB) |
| `npm run test:e2e` | End-to-end tests (~70 tests, requires full stack) |
| `npm run test:fuzz` | Fuzz tests (property-based via fast-check, 91 tests) |
| `npm run test:chaos` | Chaos engineering tests (87 tests) |
| `npm run test:smoke` | Smoke tests (quick sanity check, 25 tests) |
| `npm run test:regression` | Regression tests (tagged across all suites, 280 tests) |
| `npm run test:regression:p0` | P0-priority regression tests (150 tests) |
| `npm run test:regression:p0p1` | P0+P1 regression tests (235 tests) |
| `npm run test:perf` | All performance tests (50 tests) |
| `npm run test:mutate` | Mutation tests (Stryker) |
| `npm run test:mutate:pilot` | Pilot mutation tests (phase 1) |
| `npm run test:all` | Complete test suite (12,657 tests) |

### Running the DB-backed tiers

`bin/run-db-tiers.sh` starts a throwaway tmpfs-backed MariaDB, exports what the
suites expect, runs them and drops the container again.

```bash
bin/run-db-tiers.sh                    # integration tier
bin/run-db-tiers.sh unit integration
bin/run-db-tiers.sh -- test/integration/api/jsonrpc.test.js
```

**One trap it guards, because there is no way to configure around it.** The oracle
fiat-dispenser suite reaches into the sibling indexer by **path position**:

```js
require(path.resolve(__dirname, '../../../../xchain-indexer/src/utility.js'))
```

There is no environment override. A checkout that does not sit beside an
`xchain-indexer` checkout fails with `MODULE_NOT_FOUND` at module load, before any
test runs, and mocha reports it as an exception during the run rather than as a
missing dependency. The script checks that first and refuses, rather than handing back
a failure that looks like broken code. A symlinked sibling satisfies it.

## Test Suite

| Type | Tests | Description |
|---|---|---|
| Unit | ~3,023 | 114 files covering `xchain_hub.test.js`, `consensus.test.js`, `peer_manager.test.js`, `oracle_consensus.test.js`, `cross_chain_dex_engine.test.js`, `governance.test.js`, `attestation_consensus.test.js`, `attestation_publisher.test.js`, `state_anchor_publisher.test.js`, `reorg_handler.test.js`, `reward_tracker.test.js`, `slash_detector.test.js`, `db_coverage.test.js`, and many more. Excludes the boundary files, which are counted on their own row below |
| Security | ~87 | SQL safety, parameter injection, authentication, rate limiting |
| Boundary | ~287 | 15 files in two directories: `test/unit/boundary/` holds the per-module edge cases (config, consensus, cross-chain, db, fee quote, governance, P2P, price fetcher, quorum, reorg, rewards, slashing, trimmed median, validator), `test/boundary/` holds the flag-day consensus activation gates |
| Integration | ~89 | Oracle rounds, price persistence, attestation, reorg, config consensus, governance, JSON-RPC API, message routing, error handling |
| E2E | ~70 | Oracle, fee quotes, config, governance, attestation, reorg, multi-node, API contract |
| Fuzz | ~90 | Property-based testing via fast-check: price fetcher, governance, validator identity, consensus, oracle consensus, peer manager, fee quotes |
| Chaos | ~81 | Network partition, leader crash, quorum loss, DB flapping, pool exhaustion, connection loss, single source failure, malformed data, total blackout, reorg-during-oracle, validator churn, rate limit saturation |
| Smoke | ~16 | Hub startup, API liveness, basic config operations |
| Regression | ~218 | Oracle, reorg, governance, P2P, DB, incentives, consensus, cross-chain |
| Performance | ~42 | API load, oracle load, P2P flood, DB stress, soak, resilience |
| Mutation | StrykerJS | Mutation testing across hub source modules |
| **Total** | **~4,003+** | |

The boundary suite is split across two directories on purpose. `test/unit/boundary/`
predates the split and is unit-scoped, so those 273 cases run under `npm test` and
`npm run ci` as well as under `npm run test:boundary`; `test/boundary/` was added later
for the consensus flag-day activation gates and runs only under `npm run test:boundary`,
which globs both paths. A guard test
(`test/unit/boundary/boundary_suite_coverage.test.js`) fails if any spec in a
directory named `boundary` exists that the `test:boundary` globs would not pick up, so a
third boundary directory cannot go silently unrun.

## JSON-RPC API

All methods are called via HTTP POST with JSON-RPC 2.0 format. See [API Reference](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/hub/api.md) for full details.

| Category | Methods |
|---|---|
| Config | `ping`, `getallconfigs`, `updateconfig` |
| Validators | `registervalidator`, `syncvalidators`, `getvalidators`, `getvalidatorstatus` |
| Oracle | `getoraclesubmissions`, `getpricesnapshots`, `getoracleroundpresence`, `getprice` |
| Fees | `getfeequote` |
| Cross-Chain | `requestattestation`, `getattestation`, `getattestations` |
| Swaps | `initiateswap`, `getswap`, `getswaps` |
| Reorgs | `reportreorg`, `getreorghistory` |
| Governance | `propose`, `vote`, `getproposals`, `getproposal`, `getvotes`, `getvalidatorcapabilities` |

The hub also calls **indexer** RPCs (`getownstake`, `getactivevalidators`, `getcapabilityvalidators`, `getpendingattestation_requests`, `getlatestblock`) and posts back to it (`pushchaintip`, `pushpriceround`, `pushoracleprice`). The indexer's `pushvalidatorrewards` is retired and refuses every reward type; the hub no longer calls it.

## Database Schema

The hub uses 23 MariaDB tables (auto-created on startup):

| Table | Purpose |
|---|---|
| `configs` | Service config parameters per coin/network/module |
| `validators` | Active validators with signing pubkey, address, chains |
| `consensus_state` | PBFT sequence number persistence |
| `p2p_peers` | Known P2P peers and last-seen timestamps |
| `oracle_submissions` | Per-validator PRICE v0 submissions per round |
| `oracle_prices` | User-published PRICE v1 oracle rows (per source_address x coin/tick/fiat) |
| `price_snapshots` | Finalized price data per round per coin pair |
| `price_ingest_watermarks` | Highest processed source-chain price-retraction generation per chain, an ingest fence against stale rollback pushes |
| `attestations` | Cross-chain attestation records |
| `attestation_validator_stats` | Per-validator, per-request spot-check pass/fail outcomes backing the reorg-safe slash trigger |
| `swap_records` | SWAP lifecycle tracking |
| `reorg_attestations` | Confirmed blockchain reorg events |
| `governance_proposals` | Parameter change proposals |
| `governance_votes` | Validator votes on proposals |
| `slash_proposals` | Detected validator misbehavior (price deviation, non-participation, attestation divergence) |
| `validator_rewards` | Per-round oracle reward accounting |
| `validator_capabilities` | Per-pubkey x capability state: `qualified`, `self_test_ok`, `enabled`, `qualified_at_block` |
| `capability_snapshots` | Quorum-signed capability set snapshots used for consensus gating |
| `cross_chain_calls` | XCALL relay rows tracking cross-chain contract call dispatch and result phases |
| `cross_chain_matches` | Finalized cross-chain DEX order matches |
| `state_checkpoints` | Per-chain ledger/actions/contract hash checkpoints with optional on-chain anchor txid |
| `anchor_reward_attestations` | Hub-authored, append-only ANCHOR v0 bundle and v1 archive reward attestations (rows from the retired pre-restart wires remain) mirrored to indexers for COLLECT-spendable reward derivation |
| `telemetry_pings` | Anonymous usage pings from xchain-node operators (IP never stored) |

## Dependencies

### Runtime

| Package | Purpose |
|---|---|
| `axios` | HTTP client for external price API calls (CoinGecko, CoinMarketCap) |
| `express` | HTTP server for JSON-RPC API |
| `express-json-rpc-router` | JSON-RPC 2.0 routing for the API server |
| `helmet` | HTTP security headers |
| `cors` | Cross-origin resource sharing |
| `mariadb` | MariaDB connection pool for all hub data |
| `ws` | WebSocket server/client for P2P gossip layer |
| `express-rate-limit` | API rate limiting |
| `dotenv` | `.env` file loading for environment-based configuration |

### Development

| Package | Purpose |
|---|---|
| `mocha` | Test framework |
| `chai` | Assertion library |
| `sinon` | Mocking, stubbing, and spying for tests |
| `fast-check` | Property-based (fuzz) testing |
| `nock` | HTTP request mocking for tests |
| `proxyquire` | Module dependency injection for tests |
| `@stryker-mutator/core` | Mutation testing framework |
| `@stryker-mutator/mocha-runner` | Stryker Mocha integration |

---

**Copyright &copy; 2025-2026 Dankest, LLC**

**Based on XChain Platform by Dankest, LLC &ndash; https://dankest.llc**

Licensed under the **GNU Affero General Public License v3.0** (AGPL-3.0-or-later)
with a commercial license available for proprietary use.

You may use, modify, and distribute this material under the terms of the License.
See [LICENSE](./LICENSE.md) and [NOTICE](./NOTICE.md) for full terms.
See the [licensing overview](https://docs.xchain.io/legal/LICENSING.html).
