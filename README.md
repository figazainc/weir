# weir

Weir is a structured-finance tranche vault on Cardano. It pools
depositor capital, deploys part of it into allow-listed on-chain
protocols through adapters, and splits yield and losses between two
classes of depositor:

- **Senior** depositors are protected by junior capital and are always
  paid out first.
- **Junior** depositors absorb losses first in exchange for a share of
  senior yield. Before wind-down, junior withdrawals wait a notice
  period and must keep junior capital above the minimum ratio.

Withdrawals go through a permissionless, deterministic FIFO queue (all
seniors before any junior). No admin action, pause, or setting can
block withdrawals, recalls, or settlements, and an optional M-of-N
admin (via `contracts-library` Settings) can only tune operational
parameters through a timelock without ever touching funds.

For the full protocol specification, see
[`spec/vault.md`](spec/vault.md).

Pitch deck: [`pitch/weir-pitch.pdf`](pitch/weir-pitch.pdf)

Generated with
[cardano-init](https://github.com/input-output-hk/cardano-init).

## Team

- Daniel Arbelo
- Guido Contreras Woda
- Martin Aparicio Pons

## Preprod Deployment

> **Pending:** deploy to Cardano preprod and fill in the values below.

| Component | Script hash / Policy ID | Address / Notes |
|---|---|---|
| `vault` (spend address & share/queue/order policy) | `TBD` | `TBD` |
| `vault_state` (state NFT policy) | `TBD` | — |
| `vault_stake` (vault stake credential) | `TBD` | `TBD` (reward address) |
| `pro_rata_yield` (yield split) | `TBD` | — |
| `queue_logic` (`Request`, `Admit`, `Settle`) | `TBD` | — |
| `order_logic` (`PlaceOrder`, `Fill`, `Cancel`) | `TBD` | — |
| `lifecycle_logic` (`Create`, `WindDown`, `Release`, `Close`, `Harvest`) | `TBD` | — |
| `capital_logic` (`Deploy`, `Recall`) | `TBD` | — |
| Settings (`contracts-library`, precompiled) | `TBD` | `TBD` |
| `fake_lending` / `fake_adapter` (testnet only) | `TBD` | `TBD` |

## Repo layout

```
weir/
├── Justfile                    # Top-level task orchestration (build/test/clean)
├── AGENTS.md                   # Guidance for AI coding agents (CLAUDE.md imports it)
├── on-chain/                   # Aiken validators and property tests
├── off-chain/                  # MeshJS tx builders, CLI, and dashboard server
│   └── web/                    # Dashboard & vault-builder frontend
├── devnet/                     # Yaci DevKit local chain and e2e test runner
├── blueprint/                  # CIP-57 Plutus blueprint (plutus.json lands on build)
├── spec/                       # Protocol specification (plain Markdown)
└── README.md			# This file.
```

Eight compiled scripts wire the vault together (see `spec/vault.md`,
*Script wiring*): `vault_state` mints the one-shot state NFT,
`vault_stake` stakes the reserve, `pro_rata_yield` splits realized
yield, four withdraw-0 logic scripts (`queue_logic`, `order_logic`,
`lifecycle_logic`, `capital_logic`) validate transitions, and `vault`
ties the spend address and token policy together.

## Quick Start

```bash
just build    # Build all components (on-chain first, producing blueprint/plutus.json)
just test     # Build blueprint, run Aiken tests, off-chain tests, and Yaci devnet e2e
just clean    # Remove build artifacts
```

## Frontend (Dashboard & Vault Builder)

The dashboard (`off-chain/web/`, served by
`off-chain/src/demo/server.ts`) lets users inspect a live vault, place
orders, request/admit/settle withdrawals, deploy and recall capital,
and build new vaults against Cardano preprod.

1. Copy `.env.example` to `.env.local` (gitignored) and set your
   preprod [Demeter](https://demeter.run) API key (`DEMETER_API_KEY`)
   and a funded preprod test wallet seed phrase (`MNEMONIC`):

```bash
cp .env.example .env.local
```

2. Run the frontend (builds the on-chain blueprint if needed and starts
   the dashboard on `http://localhost:8787`; override with `DEMO_PORT`):

```bash
just frontend
```

## Development

`build`, `test`, and `clean` run from the top level. Long-running modes
live per component (`just -f <dir>/Justfile --list` to discover them).

When a local devnet is started (`just -f devnet/Justfile dev`), it
writes connection details into `.env` and the off-chain component
picks them up automatically. When `INDEXER_URL` is blank, off-chain
code falls back to Demeter's Blockfrost-compatible API using
`DEMETER_API_KEY`.

### On-chain: Aiken

Smart-contract validators and unit/property tests live in `on-chain/`:

```bash
just build-on-chain
just test-on-chain
```

### Off-chain: MeshJS

Transaction builders, CLI, and tests live in `off-chain/`:

```bash
just build-off-chain
just test-off-chain
```

### contracts-library (beta)

Admin controls (`VaultSettings`: deposit pause, adapter allow-list,
wind-down, stake pool, operator) live in a **Settings** instance from
IOG's
[contracts-library](https://github.com/input-output-hk/contracts-library)
(see [`spec/vault.md`](spec/vault.md), *Settings*). The Settings
validator ships precompiled in `@contracts-library/meshjs`, so it is
not in `blueprint/plutus.json`:

```bash
just -f off-chain/Justfile settings-init <stake-pool-hex> [delay]
just -f off-chain/Justfile pause                  # deposits_paused = true
just -f off-chain/Justfile unpause
```

The library is pre-release and unaudited (`v0.1.0`); script hashes and
behavior may change across `v0.x` releases.

### Testnet end-to-end: the vault CLI

`just -f off-chain/Justfile cli <command>` builds and submits one vault
transaction per command on preprod (or a local devnet when running).
Run `cli help` to list commands. Each command signs with
`MNEMONIC_<ROLE>` from `off-chain/.env.local` (`sponsor`, `operator`,
`admin`, `keeper`, `pool`, `depositor`, or any custom role), falling
back to `MNEMONIC`; `--as <role>` overrides the signer. Deployment
state is saved in `off-chain/deployment.<network>.json`. Use `--dry-run`
to evaluate without submitting, and `--expect-fail` for negative tests.

Example lifecycle (`c` = `just -f off-chain/Justfile cli`):

```bash
c wallets                                  # addresses to fund from the faucet
c settings-init <pool-hex> 10m             # optional admin
c pool-init                                # TEST ONLY fake lending pool
c settings-propose --adapter fake:600 && c settings-apply --wait
c vault-init --adapter fake:600 --admit-delay 5m --junior-notice 10m --maturity +2d
c vault-publish && c vault-register        # paid by keeper, not the sponsor
c vault-create --lock 100 && c vault-verify
c order junior 300 && c order senior 1000 && c fill
c request senior 200000000 && c admit senior && c settle --wait
c deploy 500 && c pool-adjust --claim 380  # a loss at the pool
c request senior 700000000 && c admit senior && c recall
c settings-propose --wind-down true && c settings-apply --wait && c wind-down
c release && c request junior all && c admit junior && c settle --wait
c close
```

`harvest` requires real staking rewards, which arrive roughly two
epochs after `Create`'s delegation.

### Devnet: Yaci DevKit

The `devnet/` directory runs a throwaway local chain via Yaci DevKit.
`just test-integration` starts it, runs the full end-to-end suite, and
tears it down; `just -f devnet/Justfile dev` runs a persistent devnet
wired through `.env`:

```bash
just test-integration
```

## Network

The active network is set by `CARDANO_NETWORK` in `.env`:

```bash
CARDANO_NETWORK=preprod
```

Set it to `preprod`, `preview`, or `mainnet` as needed. Public networks
require a [Demeter](https://demeter.run) API key (`DEMETER_API_KEY`)
for the chosen network.
