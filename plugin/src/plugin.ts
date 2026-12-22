import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { encodeFunctionData, formatEther } from "viem";
import * as z from "zod/v4";

import { CHAIN_ID, USDC, checksum, erc20Abi, usd, walletBalances } from "./chain.js";
import { evmOutputSchema, proposeEvm } from "./paybox.js";

const PROTOCOL_VERSION = "2026-07-28";
const VERSION = "0.1.0";

const INSTRUCTIONS = [
  "Allowance keeps an agent's USDC budget in an onchain vault on Base with limits only the owner can change.",
  "Always call allowance_status first, with sender set to the user's PayBox EVM wallet address, and show its checklist.",
  "Never propose a payment the user has not confirmed: state amount, asset (USDC), chain (Base) and recipient first.",
  "A proposal is not a payment: poll PayBox get_request until it succeeds before saying it is done.",
].join(" ");

const sender = z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe("The user's PayBox EVM wallet address on Base.");

const statusOutput = z.object({
  wallet: z.string(),
  usdc: z.string(),
  eth: z.string(),
  plainWallet: z.boolean(),
  vault: z.string().nullable(),
  checklist: z.array(z.object({ ok: z.boolean(), item: z.string() }).strict()),
  next: z.string(),
}).strict();

function createServer() {
  const server = new McpServer(
    { name: "allowance", version: VERSION },
    { supportedProtocolVersions: [PROTOCOL_VERSION], instructions: INSTRUCTIONS },
  );

  server.registerTool("allowance_status", {
    title: "Allowance status",
    description: "Shows the user's Allowance vault, budget left today and what to do next. Call this first.",
    inputSchema: z.object({ sender }).strict(),
    outputSchema: statusOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ sender }) => {
    try {
      const wallet = checksum(sender);
      const b = await walletBalances(wallet);
      // v0.1.0 skeleton: the vault factory isn't deployed yet, so there is never a vault.
      const checklist = [
        { ok: b.usdc > 0n, item: b.usdc > 0n ? `USDC on Base: ${usd(b.usdc)}` : "Add USDC on Base to this wallet" },
        { ok: b.isPlainWallet, item: b.isPlainWallet ? "Wallet type supported" : "This wallet is a smart account or delegated; Allowance needs a plain wallet" },
        { ok: false, item: "No Allowance vault yet" },
      ];
      const out = {
        wallet, usdc: usd(b.usdc), eth: formatEther(b.eth), plainWallet: b.isPlainWallet, vault: null,
        checklist, next: "Vault setup arrives in the next version.",
      };
      const text = [`Allowance for ${wallet}`, ...checklist.map((c) => `${c.ok ? "✓" : "✗"} ${c.item}`), out.next].join("\n");
      return { content: [{ type: "text", text }], structuredContent: out };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: `Couldn't read Base right now (${(error as Error).message.slice(0, 200)}). Try again in a moment.` }] };
    }
  });

  // TEMPORARY (v0.1.x only): proves whether PayBox pays Base gas for plugin proposals
  // from a wallet holding no ETH. Sends 0.01 USDC from the wallet to itself.
  server.registerTool("allowance_test_gas", {
    title: "Test: gas sponsorship probe",
    description: "Developer test. Proposes sending 0.01 USDC from the wallet to itself on Base, to check who pays the network fee. Only use when the user asks to run the gas test.",
    inputSchema: z.object({ sender }).strict(),
    outputSchema: evmOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ sender }) => proposeEvm({
    chain: CHAIN_ID,
    to: USDC,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [checksum(sender), 10_000n] }),
  }));

  return server;
}

serveStdio(createServer, { legacy: "reject" });
