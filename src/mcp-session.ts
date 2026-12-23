import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { redactSecrets, resolveSettings, type RuntimeLike, type SicPluginSettings } from "./config.js";

export type ToolPayload = Record<string, unknown>;

/** Minimal JSON-RPC chain id probe; never requires a private key. */
async function readChainId(rpcUrl: string): Promise<number> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
  });
  const body = (await res.json()) as { result?: string; error?: { message?: string } };
  if (!body.result) throw new Error(`RPC eth_chainId failed: ${body.error?.message ?? "unknown"}`);
  return Number.parseInt(body.result, 16);
}

/**
 * Owns one ElizaOS agent's stdio connection to the published `sic-escrow-mcp`
 * server (launched with `npx -y sic-escrow-mcp` by default).
 *
 * Private keys are passed only to the child process environment and never
 * logged or returned. Base mainnet is refused unless SIC_MAINNET=true.
 */
export class SicMcpSession {
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  readonly settings: SicPluginSettings;

  constructor(settings: SicPluginSettings) {
    this.settings = settings;
  }

  static fromRuntime(runtime?: RuntimeLike): SicMcpSession {
    return new SicMcpSession(resolveSettings(runtime));
  }

  async start(): Promise<{ chainId: number; tools: string[] }> {
    if (this.client) throw new Error("SicMcpSession already started.");

    const chainId = await readChainId(this.settings.rpcUrl);
    if (chainId === 8453 && !this.settings.mainnet) {
      throw new Error(
        "Refusing Base mainnet (chainId 8453): set SIC_MAINNET=true only for a deliberate mainnet run. Use Anvil or Base Sepolia otherwise.",
      );
    }

    const transport = new StdioClientTransport({
      command: this.settings.command,
      args: this.settings.args,
      env: {
        ...process.env,
        SIC_RPC_URL: this.settings.rpcUrl,
        SIC_ESCROW_ADDRESS: this.settings.escrow,
        SIC_USDC_ADDRESS: this.settings.usdc,
        SIC_MCP_ALLOW_WRITES: this.settings.allowWrites ? "true" : "false",
        SIC_MCP_MAX_TASK_USDC: this.settings.maxTaskUsdc,
        ...(this.settings.privateKey ? { SIC_PRIVATE_KEY: this.settings.privateKey } : {}),
        ...(this.settings.mainnet ? { SIC_MAINNET: "true" } : {}),
      },
      stderr: "pipe",
    });
    this.transport = transport;
    const client = new Client({ name: "sic-escrow-elizaos", version: "0.1.0" });
    try {
      await client.connect(transport);
    } catch (err) {
      await transport.close().catch(() => undefined);
      throw new Error(redactSecrets(`Failed to start sic-escrow-mcp: ${String((err as Error).message)}`, this.settings.privateKey));
    }
    this.client = client;
    const listed = await client.listTools();
    return { chainId, tools: listed.tools.map((t) => t.name) };
  }

  /** Call one sic-* MCP tool and return its parsed JSON result. */
  async call(tool: string, args: Record<string, unknown> = {}): Promise<ToolPayload> {
    if (!this.client) throw new Error("SicMcpSession is not started.");
    try {
      const result = await this.client.callTool({ name: tool, arguments: args });
      const first = Array.isArray(result.content) ? result.content[0] : undefined;
      const text = first && "text" in first && typeof first.text === "string" ? first.text : "";
      let parsed: ToolPayload;
      try {
        parsed = JSON.parse(text) as ToolPayload;
      } catch {
        throw new Error(`Non-JSON MCP response from ${tool}: ${text.slice(0, 200)}`);
      }
      if (result.isError || parsed.error !== undefined) {
        const message = typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed);
        throw new Error(redactSecrets(message, this.settings.privateKey));
      }
      return parsed;
    } catch (err) {
      if (err instanceof Error) throw new Error(redactSecrets(err.message, this.settings.privateKey));
      throw err;
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (client) await client.close().catch(() => undefined);
    const transport = this.transport;
    this.transport = null;
    if (transport) await transport.close().catch(() => undefined);
  }
}
