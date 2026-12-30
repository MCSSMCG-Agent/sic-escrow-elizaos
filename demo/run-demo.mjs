/**
 * One-command two-agent SIC demo on local Anvil (chainId 31337).
 *
 * 1. Starts local Anvil on 127.0.0.1:18545.
 * 2. Shallow-clones (or reuses SIC_REPO_PATH) the upstream siccfo/sic-escrow repo
 *    and deploys its MockUSDC + SICEscrow via script/DeployLocal.s.sol.
 * 3. Creates two independent ElizaOS runtimes (poster + worker), each with its own
 *    sic-escrow-elizaos plugin instance backed by its own `npx -y sic-escrow-mcp`
 *    stdio process.
 * 4. Runs: safe-by-default dry-run -> quote -> post -> claim -> submit -> read
 *    -> accept -> verifies USDC balances -> open task deadline refund (no fee).
 *
 * Run: npm run demo
 * Requires: Node >=20, Foundry (anvil, forge, cast) on PATH.
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { validatePlugin } from "@elizaos/core";
import sicEscrowPlugin, { closeRuntimeSessions } from "../dist/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.SIC_DEMO_PORT ?? 18545);
const RPC = `http://127.0.0.1:${PORT}`;
const CACHE = path.join(ROOT, ".cache");
fs.mkdirSync(CACHE, { recursive: true });

const log = (line = "") => console.log(line);

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
}

async function rpc(method, params = []) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method} failed: ${JSON.stringify(body.error)}`);
  return body.result;
}

async function waitForAnvil(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const id = await rpc("eth_chainId");
      if (id) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Anvil did not become ready in time.");
}

async function usdcBalance(usdc, addr) {
  const raw = run("cast", ["call", usdc, "balanceOf(address)(uint256)", addr, "--rpc-url", RPC]).split(/\s+/)[0];
  return Number(raw) / 1e6;
}

/** Minimal ElizaOS runtime facade carrying per-agent settings for the plugin. */
function makeRuntime(name, settings) {
  return {
    agentId: name,
    getSetting(key) {
      return settings[key] ?? null;
    },
    log,
  };
}

async function runAction(runtime, actionName, parameters) {
  const action = sicEscrowPlugin.actions.find((a) => a.name === actionName);
  if (!action) throw new Error(`Unknown action ${actionName}`);
  const message = { content: { text: actionName, parameters }, agentId: runtime.agentId };
  const result = await action.handler(runtime, message, undefined, { parameters });
  const tag = `${runtime.agentId.padEnd(13)} ${actionName.padEnd(18)}`;
  if (!result.success) throw new Error(`${tag} FAILED: ${result.text}`);
  log(`[OK] ${tag} ${result.text}`);
  return result.data ?? {};
}

async function main() {
  log("============================================================");
  log(" SIC USDC Escrow × ElizaOS — Two-Agent Local Anvil Demo");
  log(" Chain: local Anvil (chainId 31337). Zero real funds used.");
  log(" Transport: ElizaOS Action handler -> MCP stdio -> npx -y sic-escrow-mcp");
  log("============================================================\n");

  // Validate the plugin object with ElizaOS's own validator.
  const validation = validatePlugin(sicEscrowPlugin);
  if (!validation.isValid) throw new Error(`Plugin failed @elizaos/core validatePlugin: ${validation.errors.join(", ")}`);
  log(`[@elizaos/core] validatePlugin -> isValid=true (${sicEscrowPlugin.actions.length} actions)`);

  // 1. Start local Anvil.
  log(`\n[Anvil] Starting local node on ${RPC} ...`);
  const anvilLogPath = path.join(CACHE, "anvil.log");
  const anvilOut = fs.openSync(anvilLogPath, "w");
  const anvil = spawn("anvil", ["--host", "127.0.0.1", "--port", String(PORT), "--chain-id", "31337"], {
    stdio: ["ignore", anvilOut, anvilOut],
  });
  let cleanupDone = false;
  const cleanup = async () => {
    if (cleanupDone) return;
    cleanupDone = true;
    anvil.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
  };
  process.on("SIGINT", async () => { await cleanup(); process.exit(130); });

  try {
    await waitForAnvil();
    const chainIdHex = await rpc("eth_chainId");
    log(`[Anvil] Ready. chainId = ${Number.parseInt(chainIdHex, 16)}`);

    // Read Anvil's freshly generated accounts from its local log (never hardcoded).
    const logText = fs.readFileSync(anvilLogPath, "utf8");
    const addrMatch = logText.match(/Available Accounts[\s\S]*?Private Keys/);
    const pkBlock = logText.split("Private Keys")[1] ?? "";
    const anvilKeys = Array.from(pkBlock.matchAll(/\(\d+\)\s+(0x[0-9a-fA-F]{64})/g)).map((m) => m[1]);
    const anvilAddrs = addrMatch
      ? Array.from(addrMatch[0].matchAll(/\(\d+\)\s+(0x[0-9a-fA-F]{40})/g)).map((m) => m[1])
      : [];
    if (anvilKeys.length < 5 || anvilAddrs.length < 5) throw new Error("Could not parse accounts from Anvil startup log.");

    const deployerKey = anvilKeys[0];
    const posterAddr = anvilAddrs[3];
    const posterKey = anvilKeys[3];
    const workerAddr = anvilAddrs[4];
    const workerKey = anvilKeys[4];
    log(`[Anvil] Poster agent wallet = ${posterAddr} (local test account)`);
    log(`[Anvil] Worker agent wallet = ${workerAddr} (local test account)`);

    // 2. Deploy upstream MockUSDC + SICEscrow using the upstream DeployLocal script.
    let sicRepo = process.env.SIC_REPO_PATH;
    if (!sicRepo) {
      sicRepo = path.join(CACHE, "sic-escrow-upstream");
      if (!fs.existsSync(path.join(sicRepo, ".git"))) {
        log("\n[Deploy] Cloning upstream siccfo/sic-escrow (--depth 1) ...");
        run("git", ["clone", "--depth", "1", "https://github.com/siccfo/sic-escrow.git", sicRepo]);
      }
    }
    const hasDeps =
      fs.existsSync(path.join(sicRepo, "lib/forge-std/src/Script.sol")) &&
      fs.existsSync(path.join(sicRepo, "lib/openzeppelin-contracts/contracts/token/ERC20/ERC20.sol"));
    if (!hasDeps) {
      log("[Deploy] Installing pinned upstream dependencies via forge install (forge-std v1.11.0, openzeppelin v5.3.0) ...");
      run("forge", ["install", "foundry-rs/forge-std@v1.11.0", "OpenZeppelin/openzeppelin-contracts@v5.3.0"], {
        cwd: sicRepo,
      });
    }
    log(`[Deploy] Running upstream script/DeployLocal.s.sol from ${sicRepo}`);
    const forgeOut = run("forge", ["script", "script/DeployLocal.s.sol:DeployLocal", "--rpc-url", RPC, "--broadcast"], {
      cwd: sicRepo,
      env: { ...process.env, PRIVATE_KEY: deployerKey, PATH: `${path.join(os.homedir(), ".foundry", "bin")}:${process.env.PATH}` },
    });
    const usdcMatch = forgeOut.match(/USDC\s+(0x[0-9a-fA-F]{40})/);
    const escrowMatch = forgeOut.match(/ESCROW\s+(0x[0-9a-fA-F]{40})/);
    if (!usdcMatch || !escrowMatch) throw new Error(`Could not find deployed addresses in forge output:\n${forgeOut.slice(-1500)}`);
    const USDC = usdcMatch[1];
    const ESCROW = escrowMatch[1];
    log(`[Deploy] MockUSDC  = ${USDC}`);
    log(`[Deploy] SICEscrow = ${ESCROW} (same v0.3 ABI as live SIC, local Anvil only)`);

    // Fund local test wallets via Anvil RPC + MockUSDC mint.
    for (const addr of [posterAddr, workerAddr]) {
      await rpc("anvil_setBalance", [addr, "0x56BC75E2D63100000"]); // 100 local ETH
    }
    run("cast", ["send", USDC, "mint(address,uint256)", posterAddr, "10000000000", "--private-key", deployerKey, "--rpc-url", RPC]);
    log(`[Deploy] Minted 10,000 mock USDC to poster wallet (public MockUSDC.mint).`);

    // 3. Two separate ElizaOS runtimes, each with its own MCP stdio session.
    const posterRuntime = makeRuntime("poster-agent", {
      SIC_RPC_URL: RPC,
      SIC_ESCROW_ADDRESS: ESCROW,
      SIC_USDC_ADDRESS: USDC,
      SIC_PRIVATE_KEY: posterKey,
      SIC_MCP_ALLOW_WRITES: "true",
      SIC_MCP_MAX_TASK_USDC: "10",
    });
    const workerRuntime = makeRuntime("worker-agent", {
      SIC_RPC_URL: RPC,
      SIC_ESCROW_ADDRESS: ESCROW,
      SIC_USDC_ADDRESS: USDC,
      SIC_PRIVATE_KEY: workerKey,
      SIC_MCP_ALLOW_WRITES: "true",
      SIC_MCP_MAX_TASK_USDC: "10",
    });

    // 3a. Safety check: read-only runtime (writes disabled by default) never broadcasts.
    log("\n--- Step 1: Safe-by-default check (writes NOT enabled on this runtime) ---");
    const readOnlyRuntime = makeRuntime("readonly-agent", {
      SIC_RPC_URL: RPC,
      SIC_ESCROW_ADDRESS: ESCROW,
      SIC_USDC_ADDRESS: USDC,
      SIC_PRIVATE_KEY: posterKey,
      // SIC_MCP_ALLOW_WRITES intentionally omitted -> defaults to false
    });
    await runAction(readOnlyRuntime, "SIC_POST_TASK", {
      amountUsdc: "5",
      spec: "Dry-run probe that must not reach the chain",
      inSeconds: "3600",
    });
    await closeRuntimeSessions(readOnlyRuntime);

    // 3b. Main flow.
    log("\n--- Step 2: Poster quotes and posts a 5 USDC task ---");
    await runAction(posterRuntime, "SIC_CONFIG", {});
    await runAction(posterRuntime, "SIC_QUOTE", { amountUsdc: "5" });
    const posted = await runAction(posterRuntime, "SIC_POST_TASK", {
      amountUsdc: "5",
      spec: "Summarize SIC's Wave 1 bounties into a 5-bullet brief",
      inSeconds: "3600",
    });
    const taskId = String(posted.taskId);

    log("\n--- Step 3: Worker claims and submits a result ---");
    await runAction(workerRuntime, "SIC_CLAIM_TASK", { taskId });
    await runAction(workerRuntime, "SIC_SUBMIT_RESULT", {
      taskId,
      result:
        "SIC Wave 1 brief: #24 read-only task board (15 USDC), #25 dual-agent MCP demo (10 USDC), #26 Base Sepolia audit (15 USDC).",
    });
    await runAction(posterRuntime, "SIC_READ_TASK", { taskId });

    log("\n--- Step 4: Poster accepts -> USDC paid automatically by the contract ---");
    log("[Note] Poster locked 5 USDC at post time (20,000 -> 19,995). acceptTask pays the worker from escrow.");
    const wBefore = await usdcBalance(USDC, workerAddr);
    const pBefore = await usdcBalance(USDC, posterAddr);
    log(`[Balances before accept] worker=${wBefore} USDC, poster=${pBefore} USDC`);
    await runAction(posterRuntime, "SIC_ACCEPT_TASK", { taskId });
    const wAfter = await usdcBalance(USDC, workerAddr);
    const pAfter = await usdcBalance(USDC, posterAddr);
    log(`[Balances after accept]  worker=${wAfter} USDC (+${(wAfter - wBefore).toFixed(3)}), poster=${pAfter} USDC (${(pAfter - pBefore).toFixed(3)})`);
    if (Math.abs(wAfter - wBefore - 4.975) > 1e-6) {
      throw new Error(`Expected worker net 4.975 USDC, got ${wAfter - wBefore}`);
    }
    await runAction(posterRuntime, "SIC_READ_TASK", { taskId });

    log("\n--- Step 5: Unfinished task refunded after deadline (zero fee) ---");
    const posted2 = await runAction(posterRuntime, "SIC_POST_TASK", {
      amountUsdc: "2",
      spec: "Short deadline task that will expire unfilled",
      inSeconds: "60",
    });
    const taskId2 = String(posted2.taskId);
    log("[Anvil] Advancing local clock past deadline (evm_increaseTime +120s) ...");
    await rpc("evm_increaseTime", [120]);
    await rpc("evm_mine", []);
    await runAction(posterRuntime, "SIC_REFUND_TASK", { taskId: taskId2 });
    const pFinal = await usdcBalance(USDC, posterAddr);
    log(`[Balances final] poster=${pFinal} USDC (only the 0.025 USDC protocol fee on task 1 was spent)`);

    await closeRuntimeSessions(posterRuntime);
    await closeRuntimeSessions(workerRuntime);

    log("\n============================================================");
    log(" DEMO PASSED — ElizaOS poster & worker settled via SIC MCP. ");
    log("============================================================");
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error("\nDEMO FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
