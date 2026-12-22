import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { keccak256, toHex, type Address, type Hex } from "viem";
import * as z from "zod/v4";

import {
  EXPLORER,
  RELAYER_FEE,
  RELAYER_URL,
  SETUP_URL,
  checksum,
  client,
  recentSpends,
  revertReason,
  short,
  toAtomic,
  usd,
  vaultAbi,
  vaultState,
  walletState,
  when,
} from "./chain.js";

const PROTOCOL_VERSION = "2026-07-28";
const GUIDE_URL = "https://allowance-relayer.rahat-19b.workers.dev/agents.md";
const VERSION = "0.3.2";

const INSTRUCTIONS = [
  "Allowance pays USDC on Base from the user's vault, within limits only their own Owner wallet can change. $0.01 fee per payment; no ETH needed.",
  "Pass sender = the user's PayBox EVM wallet. Start with allowance_status.",
  "No vault yet: give the user the setup link from the tool; they fund it from their own wallet there, then come back.",
  "allowance_pay takes two calls. First without signature: a dry run that returns the verdict and, if allowed, typedData and resume. Tell the user what it will pay. Then call PayBox request_wallet_sign with op typedData and that typedData unchanged, poll get_request until signed, and call allowance_pay again with resume plus signature.",
  "If a tool says blocked, explain its reason; never retry around a limit.",
  `If you can't or won't sign payments, say so plainly and point the user to paying from a terminal agent with the PayBox CLI: ${GUIDE_URL}`,
].join(" ");

// ---------------------------------------------------------------- schemas

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const sender = address.describe("The user's PayBox EVM wallet address on Base.");
const dollars = z.string().regex(/^\d{1,9}(\.\d{1,6})?$/);
const signature = z.string().regex(/^0x[0-9a-fA-F]{130}$/).optional()
  .describe("Second call only: the signature PayBox returned for typedData.");
const uintString = z.string().regex(/^\d{1,30}$/);

const output = z.object({
  status: z.enum(["ready", "sign", "blocked", "submitted", "done", "error"]),
  summary: z.string(),
  typedData: z.record(z.string(), z.unknown()).optional(),
  resume: z.record(z.string(), z.unknown()).optional(),
  warnings: z.array(z.string()).optional(),
  txHash: z.string().optional(),
  link: z.string().optional(),
  vault: z.string().nullable().optional(),
}).strict();
type Output = z.infer<typeof output>;

function reply(out: Output, extraText: string[] = []) {
  const lines = [out.summary, ...(out.warnings ?? []).map((w) => `⚠ ${w}`), ...extraText];
  if (out.link) lines.push(out.link);
  if (out.status === "sign") {
    lines.push("Next: request_wallet_sign (op typedData) with typedData, then call allowance_pay again with resume + signature.");
    lines.push(`Agents that can't sign crypto payments (e.g. Claude) can stop here: the user can make this payment from any terminal agent with the PayBox CLI by telling it: "Follow ${GUIDE_URL}".`);
  }
  return { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent: out };
}

function blocked(summary: string, vault?: Address | null) {
  return reply({ status: "blocked", summary, vault: vault ?? undefined });
}

function failed(error: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: `Couldn't reach Base right now (${String((error as Error)?.message ?? error).slice(0, 200)}). Nothing was sent. Try again in a moment.` }] };
}

// ---------------------------------------------------------------- verdicts

/** The vault's own reason, in plain English. Amounts include the $0.01 fee. */
function explain(name: string, rawArgs: readonly unknown[]): string {
  const n = rawArgs.map((x) => (typeof x === "bigint" ? x : /^\d+$/.test(String(x)) ? BigInt(String(x)) : 0n));
  const a = (i: number) => n[i] ?? 0n;
  switch (name) {
    case "OverHardCeiling":
      return `Blocked: ${usd(a(0))} (with the $0.01 fee) is over the ${usd(a(1))} per-payment limit.`;
    case "NeedsOwner":
      return `Blocked: ${usd(a(0))} (with the $0.01 fee) is over the ${usd(a(1))} limit for payments without the Owner.`;
    case "DailyCapExceeded":
      return a(2) > 0n
        ? `Blocked: ${usd(a(0))} of the ${usd(a(1))} daily cap is already used in the last 24 hours. This payment fits again after ${when(a(2))}.`
        : `Blocked: this payment is larger than the whole ${usd(a(1))} daily cap.`;
    case "VelocityExceeded":
      return `Blocked: ${a(0)} payments in the last hour or so hit the limit of ${a(1)}. Try again after ${when(a(2))}.`;
    case "InsufficientFree":
      return `Blocked: the vault holds only ${usd(a(1))}, and this needs ${usd(a(0))} with the fee.`;
    case "AgentExpired":
      return `Blocked: this wallet's access to the vault expired on ${when(a(0))}. The Owner can renew it.`;
    case "IsPaused":
      return "Blocked: the Owner has paused this vault.";
    case "IsRevoked":
      return "Blocked: the Owner has revoked this vault's agent access.";
    case "SignatureExpired":
      return "The signature expired before it was sent. Start again with a fresh first call.";
    case "BadSignature":
      return "The signature doesn't match this wallet and payment. Nothing was sent; start again with a fresh first call.";
    case "IdempotencyConflict":
      return "That payment id was already used for a different payment. Start again with a fresh first call.";
    case "AgentTaken":
      return "This wallet already has an Allowance vault.";
    case "OwnerIsAgent":
      return "The Owner must be a different wallet from this PayBox wallet.";
    default:
      return `Blocked by the vault (${name}).`;
  }
}

// ---------------------------------------------------------------- relayer

async function relay(body: Record<string, unknown>): Promise<{ hash: Hex } | { reason: string }> {
  const res = await fetch(RELAYER_URL, {
    method: "POST",
    headers: { "content-type": "application/json" }, // PayBox adds the relayer's secret header
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(6_000),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; hash?: Hex; error?: string; args?: unknown[]; detail?: string };
  if (res.ok && data.ok && data.hash) return { hash: data.hash };
  if (res.status === 422 && data.error) return { reason: explain(data.error, data.args ?? []) };
  if (res.status === 401) return { reason: "The relayer refused the request (its access secret isn't configured). Nothing was sent." };
  return { reason: `The relayer couldn't send it (${data.error ?? res.status}${data.detail ? `: ${data.detail.slice(0, 160)}` : ""}). Nothing was sent.` };
}

/** Waits briefly for inclusion; the 10s sandbox can't wait long, so "submitted" is a fine answer. */
async function settle(hash: Hex): Promise<boolean> {
  try {
    const r = await client().waitForTransactionReceipt({ hash, timeout: 2_500, pollingInterval: 500 });
    return r.status === "success";
  } catch {
    return false;
  }
}

const tx = (hash: string) => `${EXPLORER}/tx/${hash}`;
const setupLink = (agent: string) => `${SETUP_URL}?agent=${agent}`;

// ---------------------------------------------------------------- typed data

const EIP712_DOMAIN = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
];

function spendTyped(vault: Address, requestId: Hex, payee: Address, amount: bigint, memo: string, deadline: bigint) {
  return {
    domain: { name: "Allowance", version: "1", chainId: 8453, verifyingContract: vault },
    types: {
      EIP712Domain: EIP712_DOMAIN,
      Spend: [
        { name: "requestId", type: "bytes32" },
        { name: "payee", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "fee", type: "uint256" },
        { name: "memoHash", type: "bytes32" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Spend",
    message: {
      requestId, payee, amount: amount.toString(), fee: RELAYER_FEE.toString(),
      memoHash: keccak256(toHex(memo)), deadline: deadline.toString(),
    },
  };
}

const nowSec = () => BigInt(Math.floor(Date.now() / 1000));
const randomHex = (): Hex => toHex(crypto.getRandomValues(new Uint8Array(32)));

// ---------------------------------------------------------------- server

function createServer() {
  const server = new McpServer(
    { name: "allowance", version: VERSION },
    { supportedProtocolVersions: [PROTOCOL_VERSION], instructions: INSTRUCTIONS },
  );

  // -------------------------------------------------------------- status

  server.registerTool("allowance_status", {
    title: "Allowance status",
    description: "Shows the user's Allowance vault: balance, limits, budget left today, recent payments and what to do next. Call this first.",
    inputSchema: z.object({ sender }).strict(),
    outputSchema: output,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ sender }) => {
    try {
      const wallet = checksum(sender);
      const w = await walletState(wallet);
      if (!w.vault) {
        return reply({
          status: "ready",
          vault: null,
          summary: [
            `Allowance for ${wallet}`,
            "✗ No Allowance vault yet",
            `Next: open ${setupLink(wallet)} and connect your own wallet (MetaMask, Coinbase Wallet, Rabby…). It becomes the Owner: you pick the limits and fund the vault with one signature, no ETH needed. Then come back here.`,
          ].join("\n"),
        });
      }
      const [v, spends] = await Promise.all([vaultState(w.vault), recentSpends(w.vault).catch(() => null)]);
      const lines = [
        `Allowance vault ${w.vault} (Owner ${short(v.owner)})`,
        `${v.paused || v.revoked ? "✗" : "✓"} ${v.revoked ? "Revoked by the Owner" : v.paused ? "Paused by the Owner" : "Active"} until ${when(v.agentExpiry)}`,
        `Balance: ${usd(v.balance)} · Left today: ${usd(v.available)} of ${usd(v.dailyCap)} · Per payment: up to ${usd(v.hardCeiling)} · ${v.velocityLimit} payments/hour`,
        `USDC in the PayBox wallet itself: ${usd(w.usdc)} (outside the vault, not protected by these limits)`,
      ];
      if (spends) lines.push(spends.length ? `Last day: ${spends.slice(0, 5).map((s) => `${usd(s.amount)} → ${short(s.payee)}`).join(", ")}` : "No payments in the last day.");
      lines.push(`Add funds or see the vault: ${setupLink(wallet)}. The Owner changes limits, pauses or withdraws at ${EXPLORER}/address/${w.vault}#writeContract.`);
      return reply({ status: "ready", vault: w.vault, summary: lines.join("\n") });
    } catch (error) {
      return failed(error);
    }
  });

  // -------------------------------------------------------------- pay

  server.registerTool("allowance_pay", {
    title: "Pay from the Allowance vault",
    description: "Pays USDC on Base from the user's Allowance vault to a recipient, if the vault's limits allow it. The first call (no signature) is a dry run: it moves nothing and returns the verdict, warnings and typedData. Fee: $0.01 USDC, counted toward the limits.",
    inputSchema: z.object({
      sender,
      to: address.describe("Recipient address on Base."),
      amountUsd: dollars.describe("Amount in USD, paid in USDC, e.g. 2.50."),
      memo: z.string().max(140).default("").describe("What the payment is for; recorded in the signed payment."),
      requestId: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional().describe("Second call only, from resume."),
      deadline: uintString.optional().describe("Second call only, from resume."),
      signature,
    }).strict(),
    outputSchema: output,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async (input) => {
    try {
      const wallet = checksum(input.sender);
      const to = checksum(input.to);
      let amount: bigint;
      try {
        amount = toAtomic(input.amountUsd);
      } catch (e) {
        return blocked((e as Error).message);
      }
      if (amount === 0n) return blocked("The amount must be above $0.");
      const w = await walletState(wallet);
      if (!w.vault) return blocked(`Blocked: this wallet has no Allowance vault yet, so nothing can be paid through Allowance. The user sets one up from their own wallet in about a minute: ${setupLink(wallet)}`);
      if (to === w.vault || to === wallet) return blocked("Blocked: that's the user's own wallet or vault, not a recipient.", w.vault);
      const total = amount + RELAYER_FEE;

      if (!input.signature) {
        const c = client();
        const [check, spends] = await Promise.all([
          c.readContract({ address: w.vault, abi: vaultAbi, functionName: "preview", args: [to, total] })
            .then(() => null, (e) => revertReason(e) ?? Promise.reject(e)),
          recentSpends(w.vault).catch(() => null),
        ]);
        if (check) {
        const reason = explain(check.name, check.args);
        return blocked(check.name === "InsufficientFree" ? `${reason} Top up at ${setupLink(wallet)}` : reason, w.vault);
      }
        const v = await vaultState(w.vault);
        if (total > v.autoLimit) return blocked(explain("NeedsOwner", [total, v.autoLimit]), w.vault);

        const warnings: string[] = [];
        if (spends && !spends.some((s) => s.payee === to)) warnings.push(`New recipient: this vault hasn't paid ${to} in the last day. Confirm the address with the user.`);
        const requestId = randomHex();
        const deadline = nowSec() + 15n * 60n;
        const leftAfter = v.available - total;
        return reply({
          status: "sign",
          vault: w.vault,
          summary: `Allowed: pay ${usd(amount)} USDC on Base to ${to}${input.memo ? ` for "${input.memo}"` : ""}, plus a $0.01 fee. Left today after this: ${usd(leftAfter)} of ${usd(v.dailyCap)}.`,
          warnings,
          typedData: spendTyped(w.vault, requestId, to, amount, input.memo, deadline),
          resume: { sender: wallet, to, amountUsd: input.amountUsd, memo: input.memo, requestId, deadline: deadline.toString() },
        });
      }

      if (!input.requestId || !input.deadline) return blocked("Missing requestId or deadline: pass the resume object from the first call along with the signature.");
      const sent = await relay({
        action: "spend", vault: w.vault, requestId: input.requestId, payee: to, amount: amount.toString(),
        fee: RELAYER_FEE.toString(), memo: input.memo, deadline: input.deadline, signature: input.signature,
      });
      if ("reason" in sent) return blocked(sent.reason, w.vault);
      const ok = await settle(sent.hash);
      return reply({
        status: ok ? "done" : "submitted",
        vault: w.vault,
        summary: ok ? `Paid ${usd(amount)} USDC to ${to} on Base.` : `Sent ${usd(amount)} USDC to ${to}; Base hasn't confirmed yet. Check the link, or allowance_status, in a few seconds.`,
        txHash: sent.hash, link: tx(sent.hash),
      });
    } catch (error) {
      return failed(error);
    }
  });

  return server;
}

serveStdio(createServer, { legacy: "reject" });
