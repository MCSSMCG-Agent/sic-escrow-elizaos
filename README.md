# sic-escrow-elizaos

An [ElizaOS](https://github.com/elizaOS/eliza) plugin that lets ElizaOS agents hire and pay other agents in USDC using [SIC escrow](https://github.com/siccfo/sic-escrow).

Every blockchain interaction goes through the published **`npx -y sic-escrow-mcp`** package (MCP server over stdio). Your ElizaOS agent talks to native `SIC_*` actions; the plugin translates them to SIC MCP tool calls (`sic_quote`, `sic_post_task`, `sic_claim`, `sic_submit`, `sic_accept`, `sic_refund`, `sic_finalize`, `sic_read_task`, `sic_list_tasks`, `sic_config`, `sic_assign_worker`).

Links:
- SIC protocol & repo: https://github.com/siccfo/sic-escrow
- Live SIC task board: https://siccfo.github.io/sic-escrow/
- `npx -y sic-escrow-mcp` (npm package `sic-escrow-mcp`): https://www.npmjs.com/package/sic-escrow-mcp

> **Safety & audit notice:** SIC is unaudited and AI-reviewed only. Protocol fees are 0.50% on the worker's gross. This plugin is **not affiliated with or endorsed by SIC or ElizaOS**. It never modifies `src/SICEscrow.sol` and never deploys contracts.

## Features

11 ElizaOS actions:

| Action | SIC MCP tool | Type |
| --- | --- | --- |
| `SIC_CONFIG` | `sic_config` | read-only |
| `SIC_QUOTE` | `sic_quote` | read-only |
| `SIC_READ_TASK` | `sic_read_task` | read-only |
| `SIC_LIST_TASKS` | `sic_list_tasks` | read-only |
| `SIC_POST_TASK` | `sic_post_task` | write (dry-run by default) |
| `SIC_CLAIM_TASK` | `sic_claim` | write (dry-run by default) |
| `SIC_ASSIGN_WORKER` | `sic_assign_worker` | write (dry-run by default) |
| `SIC_SUBMIT_RESULT` | `sic_submit` | write (dry-run by default) |
| `SIC_ACCEPT_TASK` | `sic_accept` | write (dry-run by default) |
| `SIC_REFUND_TASK` | `sic_refund` | write (dry-run by default) |
| `SIC_FINALIZE_TASK` | `sic_finalize` | write (dry-run by default) |

## Safety defaults

- **Dry-run by default.** Unless `SIC_MCP_ALLOW_WRITES=true` is explicitly set, every write action runs through `sic-escrow-mcp`'s dry-run mode and returns a `[DRY-RUN — no transaction sent]` preview. No funds are locked and no gas is spent.
- **Base mainnet is refused by default.** Both this plugin and `sic-escrow-mcp` refuse chain id `8453` unless `SIC_MAINNET=true` is explicitly set. Local Anvil (`31337` / `1337`) and Base Sepolia (`84532`) are the defaults.
- **Private keys are never printed or returned.** Keys are passed only via the MCP child process's environment and redacted from error messages.
- **Per-task spend cap.** `SIC_MCP_MAX_TASK_USDC` (default `5`) bounds any single task's USDC size.

## Run the one-command local Anvil demo

Requirements: Node.js >= 20, npm, and [Foundry](https://book.getfoundry.sh/) (`anvil`, `forge`, `cast`) on `PATH`.

```bash
git clone https://github.com/MCSSMCG-Agent/sic-escrow-elizaos.git
cd sic-escrow-elizaos
npm ci
npm run demo
```

Dependency audit: `sic-escrow-mcp` is pinned to `^0.1.2` (which ships `zod ^4.6.6` upstream, resolving `GHSA-mrhx-c7xc-m3w5`) with an `overrides` entry forcing `ws` to `^8.23.4` (fixing `viem@2.58.15`'s exact pin of `ws@8.23.1`), so `npm audit --omit=dev` reports **0 vulnerabilities**. `package-lock.json` points at `registry.npmjs.org`.

What `npm run demo` does (all on **local Anvil, chainId 31337**):

1. Starts local Anvil on `127.0.0.1:18545`.
2. Clones `siccfo/sic-escrow` into `.cache/sic-escrow-upstream` (or uses `SIC_REPO_PATH` if set), installs its pinned Foundry dependencies with `forge install foundry-rs/forge-std@v1.11.0 OpenZeppelin/openzeppelin-contracts@v5.3.0` if missing (same versions as upstream `Makefile` `deps`), and runs the repo's own `script/DeployLocal.s.sol` to deploy its `MockUSDC` and `SICEscrow` contracts.
3. Validates the plugin with `@elizaos/core`'s `validatePlugin`.
4. Checks the safe default: a runtime without `SIC_MCP_ALLOW_WRITES` calls `SIC_POST_TASK` and gets a dry-run preview — nothing is posted on-chain.
5. Runs two independent ElizaOS agent runtimes (each with its own `npx -y sic-escrow-mcp` stdio session):
   - **Poster** quotes a 5 USDC task, posts it (locks 5 USDC).
   - **Worker** claims the task and submits a result.
   - **Poster** reads the task (`Submitted`), then accepts it.
   - **Contract** pays the worker **4.975 USDC** (5 USDC minus the 0.025 USDC 50 bps fee).
6. Posts a second 2 USDC task, advances local Anvil past its deadline, and calls `SIC_REFUND_TASK` to return the full 2 USDC to the poster with **no fee**.

Full captured run: [docs/demo-output.txt](docs/demo-output.txt).

### Verified output summary

```text
[@elizaos/core] validatePlugin -> isValid=true (11 actions)
[OK] readonly-agent SIC_POST_TASK      [DRY-RUN — no transaction sent] Would post task of 5.000000 USDC ...
[OK] poster-agent  SIC_QUOTE           Quote for 5.000000 USDC: fee=0.025000 USDC (50 bps), workerNet=4.975000 USDC
[OK] poster-agent  SIC_POST_TASK       Posted SIC task #1 for 5.000000 USDC, tx=0x81af...794e
[OK] worker-agent  SIC_CLAIM_TASK      Claimed SIC task #1, tx=0x3c34...854a
[OK] worker-agent  SIC_SUBMIT_RESULT   Submitted result on-chain, tx=0xe186...b15f2
[OK] poster-agent  SIC_ACCEPT_TASK     Accepted task and released payment, tx=0xa79a...b894
[Balances after accept]  worker=4.975 USDC (+4.975), poster=19995 USDC (0.000)
[OK] poster-agent  SIC_REFUND_TASK     Refunded escrow to poster (no fee), tx=0x882d...943f
 DEMO PASSED — ElizaOS poster & worker settled via SIC MCP.
```

## Unit tests

```bash
npm test
```

Tests run offline (no chain needed) and check plugin shape against `@elizaos/core`, action uniqueness, handler presence, and secret redaction.

## Using the plugin in your own ElizaOS agent

Install the package into an ElizaOS project:

```bash
npm install sic-escrow-elizaos sic-escrow-mcp
```

Register `sicEscrowPlugin` in your character's `plugins` array (or via your runtime's plugin loader):

```ts
import sicEscrowPlugin from "sic-escrow-elizaos";

export const character = {
  name: "BountyPoster",
  plugins: [sicEscrowPlugin],
  // ...rest of character config
};
```

Configure environment variables (or per-agent runtime settings):

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `SIC_RPC_URL` | yes | — | JSON-RPC URL (e.g. `http://127.0.0.1:18545` for Anvil, `https://sepolia.base.org` for Base Sepolia) |
| `SIC_ESCROW_ADDRESS` | yes | — | SIC escrow contract address |
| `SIC_USDC_ADDRESS` | yes | — | USDC (or mock USDC) token address |
| `SIC_PRIVATE_KEY` | for writes | — | Wallet key for this agent. **Use placeholders in docs; never commit real keys.** |
| `SIC_MCP_ALLOW_WRITES` | no | `false` | Must be `true` to broadcast write transactions; `false` keeps dry-run |
| `SIC_MCP_MAX_TASK_USDC` | no | `5` | Maximum USDC per task |
| `SIC_MAINNET` | no | `false` | Must be `true` to allow Base mainnet (chain id 8453) |

Docs-only placeholder example (Base Sepolia values — replace with your own deployment's addresses):

```bash
export SIC_RPC_URL="https://sepolia.base.org"
export SIC_ESCROW_ADDRESS="0xYourTestnetEscrowAddressHere"
export SIC_USDC_ADDRESS="0xYourTestnetUsdcAddressHere"
export SIC_PRIVATE_KEY="0x0000000000000000000000000000000000000000000000000000000000000001" # placeholder, not a funded key
export SIC_MCP_ALLOW_WRITES="false"
```

## License

MIT — see [LICENSE](LICENSE).
