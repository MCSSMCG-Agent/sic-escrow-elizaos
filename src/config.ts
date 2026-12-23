export type SicPluginSettings = {
  rpcUrl: string;
  escrow: string;
  usdc: string;
  privateKey?: string;
  allowWrites: boolean;
  maxTaskUsdc: string;
  mainnet: boolean;
  command: string;
  args: string[];
};

export type RuntimeLike = {
  getSetting?: (key: string) => string | boolean | null | undefined;
};

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const PK_RE = /^0x[0-9a-fA-F]{64}$/;

function readSetting(runtime: RuntimeLike | undefined, key: string): string | undefined {
  const fromRuntime = runtime?.getSetting?.(key);
  if (typeof fromRuntime === "string" && fromRuntime.trim() !== "") return fromRuntime.trim();
  if (typeof fromRuntime === "boolean") return String(fromRuntime);
  const fromEnv = process.env[key];
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim();
  return undefined;
}

/**
 * Replace any configured private key with "[redacted]" in error or log text.
 * Only the exact configured key is replaced so tx hashes stay readable.
 */
export function redactSecrets(text: string, privateKey?: string): string {
  if (privateKey && privateKey.length >= 20) {
    return text.split(privateKey).join("[redacted]");
  }
  return text;
}

export function resolveSettings(runtime?: RuntimeLike): SicPluginSettings {
  const rpcUrl = readSetting(runtime, "SIC_RPC_URL");
  const escrow = readSetting(runtime, "SIC_ESCROW_ADDRESS");
  const usdc = readSetting(runtime, "SIC_USDC_ADDRESS");
  const privateKey = readSetting(runtime, "SIC_PRIVATE_KEY");
  const allowWritesRaw = (readSetting(runtime, "SIC_MCP_ALLOW_WRITES") ?? "false").toLowerCase();
  const mainnetRaw = (readSetting(runtime, "SIC_MAINNET") ?? "false").toLowerCase();
  const maxTaskUsdc = readSetting(runtime, "SIC_MCP_MAX_TASK_USDC") ?? "5";
  const command = readSetting(runtime, "SIC_MCP_COMMAND") ?? "npx";
  const argsRaw = readSetting(runtime, "SIC_MCP_ARGS");

  if (!rpcUrl) throw new Error("Missing SIC_RPC_URL. Set it in the agent settings or environment.");
  if (!escrow || !ADDRESS_RE.test(escrow)) throw new Error("SIC_ESCROW_ADDRESS must be a 0x address.");
  if (!usdc || !ADDRESS_RE.test(usdc)) throw new Error("SIC_USDC_ADDRESS must be a 0x address.");
  if (privateKey && !PK_RE.test(privateKey)) {
    throw new Error("SIC_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key (value not shown).");
  }

  const mainnet = mainnetRaw === "true" || mainnetRaw === "1";
  if (escrow.toLowerCase() === "0x6a156bb17046cb941b79ac7691b242163f98a472" && !mainnet) {
    throw new Error("SIC live mainnet escrow requested. Set SIC_MAINNET=true only if you intend to use Base mainnet.");
  }

  const args = argsRaw
    ? argsRaw.split(/\s+/).filter(Boolean)
    : ["-y", "sic-escrow-mcp"];

  return {
    rpcUrl,
    escrow,
    usdc,
    privateKey,
    allowWrites: allowWritesRaw === "true" || allowWritesRaw === "1",
    maxTaskUsdc,
    mainnet,
    command,
    args,
  };
}
