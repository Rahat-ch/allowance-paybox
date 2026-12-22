import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { encodeAbiParameters, keccak256, toHex, type Address, type Hex } from "viem";
import * as z from "zod/v4";

import {
  EXPLORER,
  FACTORY,
  RELAYER_FEE,
  RELAYER_URL,
  USDC,
  checksum,
  client,
  factoryAbi,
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
const VERSION = "0.2.0";

const INSTRUCTIONS = [
  "Allowance pays from the user's USDC vault on Base, within limits only their Owner wallet can change. Fees are $0.01 USDC; no ETH needed.",
  "Pass sender = the user's PayBox EVM wallet. Start with allowance_status.",
  "allowance_setup, allowance_pay and allowance_topup take two calls. Call without signature: it checks and, if allowed, returns typedData and resume. Tell the user what it will do. Then call PayBox request_wallet_sign with op typedData and that typedData unchanged, poll get_request until signed, and call the same tool again with resume plus signature.",
  "If a tool says blocked, explain its reason to the user; never retry around a limit.",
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
  if (out.status === "sign") lines.push("Next: request_wallet_sign (op typedData) with typedData, then call this tool again with resume + signature.");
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
      return `Blocked: the vault holds only ${usd(a(1))}, and this needs ${usd(a(0))}. Add funds with allowance_topup.`;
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

// ---------------------------------------------------------------- typed data

const USDC_DOMAIN = { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC };
const EIP712_DOMAIN = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
];

function receiveAuth(from: Address, to: Address, value: bigint, validBefore: bigint, nonce: Hex) {
  return {
    domain: USDC_DOMAIN,
    types: {
      EIP712Domain: EIP712_DOMAIN,
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "ReceiveWithAuthorization",
    message: { from, to, value: value.toString(), validAfter: "0", validBefore: validBefore.toString(), nonce },
  };
}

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
        const ready = w.usdc >= 1_000_000n;
        return reply({
          status: "ready",
          vault: null,
          summary: [
            `Allowance for ${wallet}`,
            `${ready ? "✓" : "✗"} USDC on Base in this wallet: ${usd(w.usdc)}${ready ? "" : " (add some to get started)"}`,
            "✗ No Allowance vault yet",
            "Next: allowance_setup creates one with one signature. You need a second wallet you control to be its Owner (the only one who can change limits or withdraw). Defaults: fund $5, $20/day, $10 per payment, 10 payments/hour, 90 days.",
          ].join("\n"),
        });
      }
      const [v, spends] = await Promise.all([vaultState(w.vault), recentSpends(w.vault).catch(() => null)]);
      const lines = [
        `Allowance vault ${w.vault} (Owner ${short(v.owner)})`,
        `${v.paused || v.revoked ? "✗" : "✓"} ${v.revoked ? "Revoked by the Owner" : v.paused ? "Paused by the Owner" : "Active"} until ${when(v.agentExpiry)}`,
        `Balance: ${usd(v.balance)} · Left today: ${usd(v.available)} of ${usd(v.dailyCap)} · Per payment: up to ${usd(v.hardCeiling)} · ${v.velocityLimit} payments/hour`,
        `Wallet USDC outside the vault: ${usd(w.usdc)} (not protected by these limits)`,
      ];
      if (spends) lines.push(spends.length ? `Last day: ${spends.slice(0, 5).map((s) => `${usd(s.amount)} → ${short(s.payee)}`).join(", ")}` : "No payments in the last day.");
      lines.push(`Owner changes limits at ${EXPLORER}/address/${w.vault}#writeContract (setPolicy, pause, withdraw).`);
      return reply({ status: "ready", vault: w.vault, summary: lines.join("\n") });
    } catch (error) {
      return failed(error);
    }
  });

  // -------------------------------------------------------------- setup

  server.registerTool("allowance_setup", {
    title: "Create an Allowance vault",
    description: "Creates and funds the user's Allowance vault from their PayBox wallet's USDC with one signature (no ETH needed). Needs an Owner: a different wallet the user controls. Two calls: without signature to check and get typedData, then with resume + signature.",
    inputSchema: z.object({
      sender,
      owner: address.describe("The user's own other wallet. Only it can change limits, pause or withdraw."),
      fundUsd: dollars.default("5").describe("USDC to move into the vault now."),
      dailyCapUsd: dollars.default("20").describe("Most the vault may pay in any 24 hours, fees included."),
      perPaymentUsd: dollars.default("10").describe("Largest single payment, fee included."),
      paymentsPerHour: z.number().int().min(1).max(100).default(10),
      expiry: uintString.optional().describe("Second call only, from resume."),
      validBefore: uintString.optional().describe("Second call only, from resume."),
      signature,
    }).strict(),
    outputSchema: output,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input) => {
    try {
      const wallet = checksum(input.sender);
      const owner = checksum(input.owner);
      let fund: bigint, cap: bigint, ceiling: bigint;
      try {
        [fund, cap, ceiling] = [toAtomic(input.fundUsd), toAtomic(input.dailyCapUsd), toAtomic(input.perPaymentUsd)];
      } catch (e) {
        return blocked((e as Error).message);
      }
      if (owner === wallet) return blocked("The Owner must be a different wallet from this PayBox wallet; otherwise the agent could raise its own limits. Use a personal wallet you control.");
      if (fund < 1_000_000n) return blocked("Fund the vault with at least $1.");
      if (ceiling === 0n || cap < ceiling) return blocked("The per-payment limit must be above $0 and no more than the daily cap.");

      const w = await walletState(wallet);
      if (w.vault) return blocked(`This wallet already has an Allowance vault: ${w.vault}. Use allowance_topup to add funds.`, w.vault);
      const value = fund + RELAYER_FEE;
      if (w.usdc < value) return blocked(`This wallet holds ${usd(w.usdc)} USDC on Base; setup needs ${usd(value)} (${usd(fund)} plus the $0.01 fee). Add USDC to the PayBox wallet first.`);

      const expiry = input.expiry ? BigInt(input.expiry) : nowSec() + 90n * 86_400n;
      const validBefore = input.validBefore ? BigInt(input.validBefore) : nowSec() + 30n * 60n;
      const setup = {
        owner, agentExpiry: expiry, token: USDC,
        policy: { dailyCap: cap, autoLimit: ceiling, hardCeiling: ceiling, velocityLimit: input.paymentsPerHour },
        fee: RELAYER_FEE,
      };
      const terms = `Vault for ${short(wallet)}: Owner ${owner}, fund ${usd(fund)} (+$0.01 fee), up to ${usd(cap)}/day, ${usd(ceiling)} per payment, ${input.paymentsPerHour} payments/hour, until ${when(expiry)}. Any recipient allowed within these limits.`;

      if (!input.signature) {
        const nonce = await client().readContract({ address: FACTORY, abi: factoryAbi, functionName: "setupNonce", args: [setup] });
        return reply({
          status: "sign",
          summary: `Ready to create: ${terms}`,
          typedData: receiveAuth(wallet, FACTORY, value, validBefore, nonce),
          resume: { sender: wallet, owner, fundUsd: input.fundUsd, dailyCapUsd: input.dailyCapUsd, perPaymentUsd: input.perPaymentUsd, paymentsPerHour: input.paymentsPerHour, expiry: expiry.toString(), validBefore: validBefore.toString() },
        });
      }
      if (validBefore <= nowSec()) return blocked("That signature has expired. Start again with a fresh first call.");

      const sent = await relay({
        action: "create",
        setup: {
          owner, agentExpiry: expiry.toString(), token: USDC, fee: RELAYER_FEE.toString(),
          policy: { dailyCap: cap.toString(), autoLimit: ceiling.toString(), hardCeiling: ceiling.toString(), velocityLimit: String(input.paymentsPerHour) },
        },
        from: wallet, value: value.toString(), validAfter: "0", validBefore: validBefore.toString(), signature: input.signature,
      });
      if ("reason" in sent) return blocked(sent.reason);
      const ok = await settle(sent.hash);
      const vault = ok ? (await walletState(wallet)).vault : null;
      return reply({
        status: ok ? "done" : "submitted",
        summary: ok ? `Created vault ${vault}. ${terms}` : `Sent; waiting for Base to confirm. Call allowance_status in a few seconds. ${terms}`,
        txHash: sent.hash, link: tx(sent.hash), vault,
      });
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
      if (!w.vault) return blocked("Blocked: this wallet has no Allowance vault, so there are no limits protecting it. Set one up with allowance_setup (one signature, about a minute).");
      if (to === w.vault || to === wallet) return blocked("Blocked: that's the user's own wallet or vault, not a recipient.", w.vault);
      const total = amount + RELAYER_FEE;

      if (!input.signature) {
        const c = client();
        const [check, spends] = await Promise.all([
          c.readContract({ address: w.vault, abi: vaultAbi, functionName: "preview", args: [to, total] })
            .then(() => null, (e) => revertReason(e) ?? Promise.reject(e)),
          recentSpends(w.vault).catch(() => null),
        ]);
        if (check) return blocked(explain(check.name, check.args), w.vault);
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

  // -------------------------------------------------------------- top-up

  server.registerTool("allowance_topup", {
    title: "Add funds to the Allowance vault",
    description: "Moves USDC from the user's PayBox wallet into their Allowance vault with one signature (no ETH needed; $0.01 fee). Two calls: without signature, then with resume + signature.",
    inputSchema: z.object({
      sender,
      amountUsd: dollars.describe("USDC to add."),
      salt: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional().describe("Second call only, from resume."),
      validBefore: uintString.optional().describe("Second call only, from resume."),
      signature,
    }).strict(),
    outputSchema: output,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (input) => {
    try {
      const wallet = checksum(input.sender);
      let amount: bigint;
      try {
        amount = toAtomic(input.amountUsd);
      } catch (e) {
        return blocked((e as Error).message);
      }
      if (amount === 0n) return blocked("The amount must be above $0.");
      const w = await walletState(wallet);
      if (!w.vault) return blocked("This wallet has no Allowance vault yet. Create one with allowance_setup.");
      const value = amount + RELAYER_FEE;
      if (w.usdc < value) return blocked(`This wallet holds ${usd(w.usdc)} USDC on Base; adding ${usd(amount)} needs ${usd(value)} with the fee.`, w.vault);

      const salt = (input.salt as Hex | undefined) ?? randomHex();
      const validBefore = input.validBefore ? BigInt(input.validBefore) : nowSec() + 30n * 60n;
      if (!input.signature) {
        const nonce = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes32" }], [w.vault, RELAYER_FEE, salt]));
        return reply({
          status: "sign",
          vault: w.vault,
          summary: `Ready to move ${usd(amount)} USDC from ${short(wallet)} into vault ${short(w.vault)} (+$0.01 fee).`,
          typedData: receiveAuth(wallet, w.vault, value, validBefore, nonce),
          resume: { sender: wallet, amountUsd: input.amountUsd, salt, validBefore: validBefore.toString() },
        });
      }
      if (validBefore <= nowSec()) return blocked("That signature has expired. Start again with a fresh first call.", w.vault);
      const sent = await relay({
        action: "topup", vault: w.vault, from: wallet, value: value.toString(), fee: RELAYER_FEE.toString(),
        validAfter: "0", validBefore: validBefore.toString(), salt, signature: input.signature,
      });
      if ("reason" in sent) return blocked(sent.reason, w.vault);
      const ok = await settle(sent.hash);
      return reply({
        status: ok ? "done" : "submitted",
        vault: w.vault,
        summary: ok ? `Added ${usd(amount)} USDC to the vault.` : `Sent; Base hasn't confirmed yet. Check allowance_status in a few seconds.`,
        txHash: sent.hash, link: tx(sent.hash),
      });
    } catch (error) {
      return failed(error);
    }
  });

  return server;
}

serveStdio(createServer, { legacy: "reject" });
