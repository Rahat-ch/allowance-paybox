// Allowance Relayer: submits signed Allowance actions to Base and pays the gas in ETH.
// The vault or factory repays it a small USDC fee that the Agent signed. The relayer can't change
// what was signed: every action is checked onchain against the Agent's signature.
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  fallback,
  getAddress,
  http,
  isAddress,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import setupPage from "./setup.html";
import setupScript from "./setup-bundle.txt";
import agentGuide from "../../e2e/AGENTS.md";

interface Env {
  RPC_URL: string;
  FACTORY: string;
  MIN_FEE: string;
  MIN_CREATE_FEE: string;
  RELAYER_KEY: string;
  PRIMARY_RPC?: string;
  RELAY_SECRET: string;
}

const policyTuple = "(uint128 dailyCap,uint128 autoLimit,uint128 hardCeiling,uint32 velocityLimit)";
const setupTuple = `(address owner,address agent,uint64 agentExpiry,address token,${policyTuple} policy,uint256 fee)`;

export const factoryAbi = parseAbi([
  `function createWithAuth(${setupTuple} s,uint256 value,uint256 validAfter,uint256 validBefore,bytes signature) returns (address)`,
  "function allowanceOfAgent(address) view returns (address)",
  "error AgentTaken(address agent, address allowance)",
  "error FeeTooHigh(uint256 fee, uint256 value)",
  "error OwnerIsAgent()",
]);

export const vaultAbi = parseAbi([
  "function agent() view returns (address)",
  "function spendWithSig(bytes32 requestId,address payee,uint256 amount,uint256 fee,string memo,uint256 deadline,bytes signature) returns (uint8)",
  "function topUpWithAuth(address from,uint256 value,uint256 fee,uint256 validAfter,uint256 validBefore,bytes32 salt,bytes signature)",
  "error NotAgent()",
  "error IsPaused()",
  "error IsRevoked()",
  "error AgentExpired(uint256 expiredAt)",
  "error UnknownPayee(address payee)",
  "error OverHardCeiling(uint256 amount, uint256 hardCeiling)",
  "error DailyCapExceeded(uint256 used, uint256 cap, uint256 retryAfter)",
  "error VelocityExceeded(uint256 used, uint256 limit, uint256 retryAfter)",
  "error IdempotencyConflict(bytes32 requestId)",
  "error InvalidRequest()",
  "error InsufficientFree(uint256 requested, uint256 free)",
  "error SignatureExpired(uint256 deadline)",
  "error BadSignature()",
  "error NeedsOwner(uint256 total, uint256 autoLimit)",
]);

type Body =
  | { action: "create"; setup: Setup; value: string; validAfter: string; validBefore: string; signature: string }
  | { action: "spend"; vault: string; requestId: string; payee: string; amount: string; fee: string; memo: string; deadline: string; signature: string }
  | { action: "topup"; vault: string; from: string; value: string; fee: string; validAfter: string; validBefore: string; salt: string; signature: string };

type Setup = {
  owner: string;
  agent: string;
  agentExpiry: string;
  token: string;
  policy: { dailyCap: string; autoLimit: string; hardCeiling: string; velocityLimit: string };
  fee: string;
};

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

function addr(value: unknown, name: string): Address {
  if (typeof value !== "string" || !isAddress(value)) throw new HttpError(400, `${name} must be an address`);
  return getAddress(value);
}
function hex(value: unknown, name: string): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]*$/.test(value)) throw new HttpError(400, `${name} must be hex`);
  return value as Hex;
}
function uint(value: unknown, name: string): bigint {
  if (typeof value !== "string" || !/^[0-9]{1,78}$/.test(value)) throw new HttpError(400, `${name} must be a decimal string`);
  return BigInt(value);
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// Constant-time comparison for the shared secret.
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function revertInfo(error: unknown) {
  if (error instanceof BaseError) {
    const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError && reverted.data) {
      return {
        error: reverted.data.errorName,
        args: (reverted.data.args ?? []).map((a) => (typeof a === "bigint" ? a.toString() : a)),
      };
    }
    return { error: "Reverted", detail: error.shortMessage };
  }
  return { error: "Unknown", detail: String(error).slice(0, 300) };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && (path === "/" || path === "/setup")) {
      return new Response(setupPage.replace("__FACTORY__", env.FACTORY), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (request.method === "GET" && path === "/agents.md") {
      return new Response(agentGuide, { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "public, max-age=300" } });
    }
    if (request.method === "GET" && path === "/setup.js") {
      return new Response(setupScript, {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300" },
      });
    }
    if (request.method !== "POST" || path !== "/relay") return json(404, { error: "NotFound" });

    const t0 = Date.now();
    const lap = (label: string) => console.log(`${label} +${Date.now() - t0}ms`);
    try {
      const body = (await request.json()) as Body;
      // Setup and top-ups are signed by the Owner's own wallet and pay their own fee, so the setup page may
      // send them. Agent spends come only from the plugin, through PayBox, which adds the shared secret.
      if (body.action === "spend" && !safeEqual(request.headers.get("x-relay-secret") ?? "", env.RELAY_SECRET)) {
        return json(401, { error: "Unauthorized" });
      }
      const minFee = BigInt(env.MIN_FEE);
      const factory = addr(env.FACTORY, "FACTORY");
      // A keyed RPC (PRIMARY_RPC secret) first: free public endpoints throttle Cloudflare's shared IPs at random.
      const transport = fallback([
        ...(env.PRIMARY_RPC ? [http(env.PRIMARY_RPC, { timeout: 2_500, retryCount: 1 })] : []),
        http("https://mainnet.base.org", { timeout: 2_500, retryCount: 0 }),
        http(env.RPC_URL, { timeout: 2_500, retryCount: 0 }),
      ]);
      const pub = createPublicClient({ chain: base, transport });
      const account = privateKeyToAccount(env.RELAYER_KEY as Hex);
      const wallet = createWalletClient({ chain: base, transport, account });

      let call: Parameters<typeof pub.simulateContract>[0];
      if (body.action === "create") {
        const s = body.setup;
        const setup = {
          owner: addr(s.owner, "owner"),
          agent: addr(s.agent, "agent"),
          agentExpiry: uint(s.agentExpiry, "agentExpiry"),
          token: addr(s.token, "token"),
          policy: {
            dailyCap: uint(s.policy.dailyCap, "dailyCap"),
            autoLimit: uint(s.policy.autoLimit, "autoLimit"),
            hardCeiling: uint(s.policy.hardCeiling, "hardCeiling"),
            velocityLimit: Number(uint(s.policy.velocityLimit, "velocityLimit")),
          },
          fee: uint(s.fee, "fee"),
        };
        // Creating a vault costs ~3.8M gas, so setup carries a larger fee than a payment.
        if (setup.fee < BigInt(env.MIN_CREATE_FEE)) throw new HttpError(400, `fee below ${env.MIN_CREATE_FEE}`);
        call = {
          address: factory, abi: factoryAbi, functionName: "createWithAuth", account,
          args: [setup, uint(body.value, "value"), uint(body.validAfter, "validAfter"), uint(body.validBefore, "validBefore"), hex(body.signature, "signature")],
        };
      } else if (body.action === "spend" || body.action === "topup") {
        // Only vaults our factory created.
        const vault = addr(body.vault, "vault");
        lap("start");
        const agent = await pub.readContract({ address: vault, abi: vaultAbi, functionName: "agent" });
        lap("agent");
        const known = await pub.readContract({ address: factory, abi: factoryAbi, functionName: "allowanceOfAgent", args: [agent] });
        lap("known");
        if (getAddress(known) !== vault) throw new HttpError(400, "vault was not created by the Allowance factory");
        const fee = uint(body.fee, "fee");
        if (fee < minFee) throw new HttpError(400, `fee below ${minFee}`);
        call = body.action === "spend"
          ? {
              address: vault, abi: vaultAbi, functionName: "spendWithSig", account,
              args: [hex(body.requestId, "requestId"), addr(body.payee, "payee"), uint(body.amount, "amount"), fee, String(body.memo ?? "").slice(0, 200), uint(body.deadline, "deadline"), hex(body.signature, "signature")],
            }
          : {
              address: vault, abi: vaultAbi, functionName: "topUpWithAuth", account,
              args: [addr(body.from, "from"), uint(body.value, "value"), fee, uint(body.validAfter, "validAfter"), uint(body.validBefore, "validBefore"), hex(body.salt, "salt"), hex(body.signature, "signature")],
            };
      } else {
        throw new HttpError(400, "action must be create, spend or topup");
      }

      // Simulate first: a call that would revert costs nothing and returns the exact contract error.
      try {
        await pub.simulateContract(call);
        lap("simulated");
      } catch (error) {
        lap("simulate-reverted");
        return json(422, { ok: false, ...revertInfo(error) });
      }
      lap("writing");
      const hash = await wallet.writeContract(call as Parameters<typeof wallet.writeContract>[0]);
      return json(200, { ok: true, hash });
    } catch (error) {
      if (error instanceof HttpError) return json(error.status, { ok: false, error: "BadRequest", detail: error.message, ...error.extra });
      return json(502, { ok: false, error: "RelayFailed", detail: (error as Error).message?.slice(0, 300) });
    }
  },
};
