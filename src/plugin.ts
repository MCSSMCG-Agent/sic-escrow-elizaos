import type { Plugin } from "@elizaos/core";
import { sicActions } from "./actions.js";

/**
 * ElizaOS plugin for SIC USDC escrow.
 *
 * All chain reads/writes go through the published `sic-escrow-mcp` MCP server
 * (`npx -y sic-escrow-mcp`) over stdio. Write actions are dry-run previews unless
 * `SIC_MCP_ALLOW_WRITES=true` is set explicitly. Base mainnet (8453) is refused
 * unless `SIC_MAINNET=true` is set explicitly.
 */
export const sicEscrowPlugin: Plugin = {
  name: "plugin-sic-escrow",
  description:
    "Hire and pay AI agents in USDC with SIC escrow (siccfo/sic-escrow) via sic-escrow-mcp. Local Anvil and Base Sepolia by default; safe dry-run previews unless SIC_MCP_ALLOW_WRITES=true.",
  packageName: "sic-escrow-elizaos",
  actions: sicActions,
};
