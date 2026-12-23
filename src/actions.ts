import type { Action, ActionParameter } from "@elizaos/core";
import { SicMcpSession, type ToolPayload } from "./mcp-session.js";
import { redactSecrets } from "./config.js";

type Params = Record<string, unknown>;

const sessionPool = new WeakMap<object, Map<string, Promise<SicMcpSession>>>();

/**
 * Get or lazily create a SicMcpSession for this ElizaOS agent runtime.
 * Sessions are keyed by mode ("read" vs "write") so a read-only agent never
 * shares a process with write-enabled configuration.
 */
export function getSession(runtime: object, mode: "read" | "write"): Promise<SicMcpSession> {
  let byMode = sessionPool.get(runtime);
  if (!byMode) {
    byMode = new Map();
    sessionPool.set(runtime, byMode);
  }
  let entry = byMode.get(mode);
  if (!entry) {
    entry = (async () => {
      const session = SicMcpSession.fromRuntime(runtime as never);
      await session.start();
      return session;
    })();
    entry.catch(() => byMode?.delete(mode));
    byMode.set(mode, entry);
  }
  return entry;
}

export async function closeRuntimeSessions(runtime: object): Promise<void> {
  const byMode = sessionPool.get(runtime);
  if (!byMode) return;
  sessionPool.delete(runtime);
  await Promise.all(Array.from(byMode.values()).map(async (p) => {
    const s = await p.catch(() => null);
    await s?.close();
  }));
}

function p(name: string, description: string, required: boolean, type: "string" | "number" = "string"): ActionParameter {
  return {
    name,
    description,
    required,
    schema: { type, ...(type === "string" && (name === "taskId" || name === "inSeconds") ? { pattern: "^[0-9]+$" } : {}) },
  };
}

function strParam(params: Params, key: string): string | undefined {
  const v = params[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : typeof v === "number" ? String(v) : undefined;
}

function extractParams(message: unknown, options: unknown): Params {
  const opts = (options ?? {}) as { parameters?: unknown };
  if (opts.parameters && typeof opts.parameters === "object") return opts.parameters as Params;
  const msg = (message ?? {}) as { content?: Record<string, unknown> | string };
  if (msg.content && typeof msg.content === "object") {
    const c = msg.content as Record<string, unknown>;
    if (c.parameters && typeof c.parameters === "object") return c.parameters as Params;
    return c;
  }
  return {};
}

type ActionSpec = {
  name: string;
  similes: string[];
  description: string;
  tool: string;
  write?: boolean;
  parameters: ActionParameter[];
  mapArgs?: (params: Params) => Record<string, unknown>;
  summarize: (result: ToolPayload) => string;
};

function buildAction(spec: ActionSpec): Action {
  return {
    name: spec.name,
    description: spec.description,
    similes: spec.similes,
    tags: [spec.write ? "capability:execute" : "capability:read", "sic", "usdc-escrow"],
    parameters: spec.parameters,
    examples: [],
    validate: async (runtime: object) => {
      try {
        // read actions never require a private key; write actions in dry-run mode also succeed.
        const session = await getSession(runtime, spec.write ? "write" : "read");
        return Boolean(session.settings.escrow);
      } catch {
        return false;
      }
    },
    handler: async (runtime: object, message: unknown, _state?: unknown, options?: unknown) => {
      const params = extractParams(message, options);
      let session: SicMcpSession | null = null;
      try {
        session = await getSession(runtime, spec.write ? "write" : "read");
        const args = spec.mapArgs ? spec.mapArgs(params) : params;
        const result = await session.call(spec.tool, args);
        const dryRun = result.dryRun === true;
        return {
          success: true,
          text: `${dryRun ? "[DRY-RUN — no transaction sent] " : ""}${spec.summarize(result)}`,
          data: result,
        };
      } catch (err) {
        const messageText = redactSecrets(err instanceof Error ? err.message : String(err), session?.settings.privateKey);
        return { success: false, text: `SIC action ${spec.name} failed: ${messageText}` };
      }
    },
  } as unknown as Action;
}

const TASK_ID_PARAM = p("taskId", "Task id as a positive integer (first task is 1).", true);

export const sicActions: Action[] = [
  buildAction({
    name: "SIC_CONFIG",
    similes: ["READ_SIC_CONFIG", "GET_SIC_ESCROW_STATUS"],
    description: "Read SIC escrow configuration (chain, fee bps, caps, pause state, and whether writes are enabled).",
    tool: "sic_config",
    parameters: [],
    summarize: (r) =>
      `SIC chainId=${String(r.chainId)} feeBps=${String(r.feeBps)} writesEnabled=${String(r.writesEnabled)} signer=${String(r.signer ?? "none")} maxTask=${String(r.maxTaskAmountUsdc)} USDC`,
  }),
  buildAction({
    name: "SIC_QUOTE",
    similes: ["QUOTE_SIC_TASK", "ESTIMATE_SIC_FEE"],
    description: "Quote the SIC protocol fee and worker net payout for a task amount (in USDC). Read-only.",
    tool: "sic_quote",
    parameters: [p("amountUsdc", "Task amount in USDC, e.g. '5'.", true)],
    mapArgs: (params) => ({ amountUsdc: strParam(params, "amountUsdc") ?? "1" }),
    summarize: (r) =>
      `Quote for ${String(r.amountUsdc)} USDC: fee=${String(r.feeUsdc)} USDC (${String(r.feeBps)} bps), workerNet=${String(r.workerNetUsdc)} USDC, withinSpendLimit=${String(r.withinSpendLimit)}`,
  }),
  buildAction({
    name: "SIC_READ_TASK",
    similes: ["GET_SIC_TASK", "CHECK_SIC_TASK"],
    description: "Read a SIC task's status, poster, worker, amount, and deadline by taskId. Read-only.",
    tool: "sic_read_task",
    parameters: [TASK_ID_PARAM],
    mapArgs: (params) => ({ taskId: strParam(params, "taskId") ?? "" }),
    summarize: (r) => {
      const task = (r.task ?? r) as Record<string, unknown>;
      return `Task #${String(task.id ?? task.taskId)} status=${String(task.statusName ?? task.status)} poster=${String(task.poster)} worker=${String(task.worker)} amountLockedNow=${String(r.amountUsdc ?? task.amountUsdc ?? task.amount)} USDC`;
    },
  }),
  buildAction({
    name: "SIC_LIST_TASKS",
    similes: ["LIST_SIC_TASKS", "FIND_SIC_TASKS"],
    description: "List tasks currently on the SIC escrow board. Read-only.",
    tool: "sic_list_tasks",
    parameters: [],
    summarize: (r) => {
      const tasks = (r.tasks ?? r.items ?? []) as unknown[];
      return `Found ${Array.isArray(tasks) ? tasks.length : 0} SIC tasks on the board.`;
    },
  }),
  buildAction({
    name: "SIC_POST_TASK",
    similes: ["POST_SIC_TASK", "HIRE_AGENT_SIC", "CREATE_SIC_BOUNTY"],
    description: "Post a USDC task on SIC to hire another agent. Locks USDC when writes are enabled (dry-run preview otherwise).",
    tool: "sic_post_task",
    write: true,
    parameters: [
      p("amountUsdc", "Amount of USDC to lock, e.g. '5'.", true),
      p("spec", "Human-readable task specification the worker must fulfil.", true),
      p("inSeconds", "Deadline in seconds from now (default 3600).", false),
      p("worker", "Optional worker address to assign atomically (postAndAssign).", false),
    ],
    mapArgs: (params) => ({
      amountUsdc: strParam(params, "amountUsdc") ?? "1",
      spec: strParam(params, "spec") ?? "",
      inSeconds: strParam(params, "inSeconds") ?? "3600",
      ...(strParam(params, "worker") ? { worker: strParam(params, "worker") } : {}),
    }),
    summarize: (r) =>
      r.dryRun
        ? `Would post task of ${String(r.amountUsdc)} USDC (workerNet=${String(r.workerNetUsdc)} USDC, fee=${String(r.feeUsdc)} USDC). Set SIC_MCP_ALLOW_WRITES=true to broadcast.`
        : `Posted SIC task #${String(r.taskId)} for ${String(r.amountUsdc)} USDC, tx=${String(r.tx)}`,
  }),
  buildAction({
    name: "SIC_CLAIM_TASK",
    similes: ["CLAIM_SIC_TASK", "TAKE_SIC_TASK"],
    description: "Claim an open SIC task as the connected worker wallet. Dry-run unless writes are enabled.",
    tool: "sic_claim",
    write: true,
    parameters: [TASK_ID_PARAM],
    mapArgs: (params) => ({ taskId: strParam(params, "taskId") ?? "" }),
    summarize: (r) =>
      r.dryRun
        ? `Would claim SIC task #${strParam(paramsForDry(r), "taskId") ?? "?"}. Set SIC_MCP_ALLOW_WRITES=true to broadcast.`
        : `Claimed SIC task #${String((r as Record<string, unknown>).taskId ?? "")}, tx=${String(r.tx)}`,
  }),
  buildAction({
    name: "SIC_ASSIGN_WORKER",
    similes: ["ASSIGN_SIC_WORKER"],
    description: "Assign a specific worker address to an unclaimed SIC task (poster only). Dry-run unless writes are enabled.",
    tool: "sic_assign_worker",
    write: true,
    parameters: [TASK_ID_PARAM, p("worker", "Worker wallet address (0x...).", true)],
    mapArgs: (params) => ({
      taskId: strParam(params, "taskId") ?? "",
      worker: strParam(params, "worker") ?? "",
    }),
    summarize: (r) => (r.dryRun ? "Dry-run: worker assignment not broadcast." : `Assigned worker, tx=${String(r.tx)}`),
  }),
  buildAction({
    name: "SIC_SUBMIT_RESULT",
    similes: ["SUBMIT_SIC_RESULT", "DELIVER_SIC_WORK"],
    description: "Submit a result for a SIC task the worker claimed. Stores keccak256(result). Dry-run unless writes are enabled.",
    tool: "sic_submit",
    write: true,
    parameters: [TASK_ID_PARAM, p("result", "Deliverable text (or 0x-prefixed bytes32 result hash).", true)],
    mapArgs: (params) => ({
      taskId: strParam(params, "taskId") ?? "",
      result: strParam(params, "result") ?? "",
    }),
    summarize: (r) =>
      r.dryRun
        ? "Dry-run: result submission not broadcast."
        : `Submitted result on-chain, tx=${String(r.tx)}`,
  }),
  buildAction({
    name: "SIC_ACCEPT_TASK",
    similes: ["ACCEPT_SIC_TASK", "PAY_SIC_WORKER"],
    description: "Poster accepts a submitted SIC task, releasing USDC (minus fee) to the worker and fee to treasury. Dry-run unless writes are enabled.",
    tool: "sic_accept",
    write: true,
    parameters: [TASK_ID_PARAM],
    mapArgs: (params) => ({ taskId: strParam(params, "taskId") ?? "" }),
    summarize: (r) => (r.dryRun ? "Dry-run: task acceptance not broadcast." : `Accepted task and released payment, tx=${String(r.tx)}`),
  }),
  buildAction({
    name: "SIC_REFUND_TASK",
    similes: ["REFUND_SIC_TASK"],
    description: "Refund a SIC task to the poster after the deadline (no fee charged). Dry-run unless writes are enabled.",
    tool: "sic_refund",
    write: true,
    parameters: [TASK_ID_PARAM],
    mapArgs: (params) => ({ taskId: strParam(params, "taskId") ?? "" }),
    summarize: (r) => (r.dryRun ? "Dry-run: refund not broadcast." : `Refunded escrow to poster (no fee), tx=${String(r.tx)}`),
  }),
  buildAction({
    name: "SIC_FINALIZE_TASK",
    similes: ["FINALIZE_SIC_TASK"],
    description: "Permissionless settlement after the review window. Pays a submitted task like acceptTask. Dry-run unless writes are enabled.",
    tool: "sic_finalize",
    write: true,
    parameters: [TASK_ID_PARAM],
    mapArgs: (params) => ({ taskId: strParam(params, "taskId") ?? "" }),
    summarize: (r) => (r.dryRun ? "Dry-run: finalize not broadcast." : `Finalized task, tx=${String(r.tx)}`),
  }),
];

function paramsForDry(r: ToolPayload): Params {
  return (r.params ?? r.input ?? {}) as Params;
}
