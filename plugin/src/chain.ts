import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  formatUnits,
  getAddress,
  http,
  parseAbi,
  parseAbiItem,
  type Address,
} from "viem";
import { base } from "viem/chains";

export const CHAIN_ID = "eip155:8453";
export const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const RPC_URL = "https://base-rpc.publicnode.com";
export const RELAYER_URL = "https://allowance-relayer.rahat-19b.workers.dev/relay";
export const EXPLORER = "https://basescan.org";
// Production factory. Set the FACTORY variable in the PayBox portal to point at a test factory.
export const FACTORY: Address = getAddress(process.env.FACTORY ?? "0xe09D544865572484A00938524FF68DAE2A82A605");
export const RELAYER_FEE = 10_000n; // $0.01 in USDC atomic units, paid to the Relayer per action
export const LOG_WINDOW = 49_000n; // blocks per eth_getLogs (publicnode allows 50k), about 27 hours on Base

export const erc20Abi = parseAbi(["function balanceOf(address) view returns (uint256)"]);

const policyTuple = "(uint128 dailyCap,uint128 autoLimit,uint128 hardCeiling,uint32 velocityLimit)";
export const factoryAbi = parseAbi([
  "function allowanceOfAgent(address) view returns (address)",
  `function setupNonce((address owner,uint64 agentExpiry,address token,${policyTuple} policy,uint256 fee) s) view returns (bytes32)`,
]);

export const vaultAbi = parseAbi([
  "function owner() view returns (address)",
  "function agent() view returns (address)",
  "function agentExpiry() view returns (uint64)",
  `function policy() view returns ${policyTuple}`,
  "function paused() view returns (bool)",
  "function revoked() view returns (bool)",
  "function usedInWindow() view returns (uint256)",
  "function available() view returns (uint256)",
  "function free() view returns (uint256)",
  "function preview(address payee, uint256 amount) view returns (uint8)",
  "function getRequest(bytes32) view returns ((address payee,uint128 amount,uint64 requestedAt,uint64 reservedHour,uint8 status,bytes32 memoHash,uint8 kind,uint128 minAmountOut))",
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

export const spendPaidEvent = parseAbiItem(
  "event SpendPaid(bytes32 indexed requestId, address indexed payee, uint256 amount, bool byOwner)",
);

// One client per call: every call runs in a fresh sandbox with a 10s budget, so keep requests short.
export function client() {
  return createPublicClient({ chain: base, transport: http(RPC_URL, { timeout: 4_000, retryCount: 1 }) });
}

export function usd(atomic: bigint): string {
  const cents = (atomic + 5_000n) / 10_000n; // round to the nearest cent
  return `$${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}

export function toAtomic(dollars: string): bigint {
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(dollars)) throw new Error("Use a dollar amount like 5 or 2.50.");
  const [whole, frac = ""] = dollars.split(".");
  return BigInt(whole ?? "0") * 1_000_000n + BigInt(frac.padEnd(6, "0"));
}

export function checksum(address: string): Address {
  return getAddress(address);
}

export function short(address: string) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function when(unixSeconds: bigint) {
  return new Date(Number(unixSeconds) * 1000).toISOString().replace("T", " ").replace(/:\d\d\.\d+Z$/, " UTC");
}

export async function walletState(wallet: Address) {
  const c = client();
  const [usdc, code, vault] = await Promise.all([
    c.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
    c.getCode({ address: wallet }),
    c.readContract({ address: FACTORY, abi: factoryAbi, functionName: "allowanceOfAgent", args: [wallet] }),
  ]);
  return {
    usdc,
    isPlainWallet: !code || code === "0x",
    vault: vault === "0x0000000000000000000000000000000000000000" ? null : getAddress(vault),
  };
}

export async function vaultState(vault: Address) {
  const c = client();
  const read = <T,>(functionName: string) =>
    c.readContract({ address: vault, abi: vaultAbi, functionName: functionName as never }) as Promise<T>;
  const [owner, agentExpiry, policy, paused, revoked, used, available, free, balance] = await Promise.all([
    read<Address>("owner"),
    read<bigint>("agentExpiry"),
    read<readonly [bigint, bigint, bigint, number]>("policy"),
    read<boolean>("paused"),
    read<boolean>("revoked"),
    read<bigint>("usedInWindow"),
    read<bigint>("available"),
    read<bigint>("free"),
    c.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [vault] }),
  ]);
  const [dailyCap, autoLimit, hardCeiling, velocityLimit] = policy;
  return { owner, agentExpiry, dailyCap, autoLimit, hardCeiling, velocityLimit, paused, revoked, used, available, free, balance };
}

export async function recentSpends(vault: Address) {
  const c = client();
  const latest = await c.getBlockNumber();
  const logs = await c.getLogs({ address: vault, event: spendPaidEvent, fromBlock: latest > LOG_WINDOW ? latest - LOG_WINDOW : 0n, toBlock: latest });
  return logs.map((l) => ({ payee: getAddress(l.args.payee!), amount: l.args.amount!, tx: l.transactionHash })).reverse();
}

/** The contract's own reason a call would fail, or null if it isn't a contract revert. */
export function revertReason(error: unknown): { name: string; args: readonly unknown[] } | null {
  if (!(error instanceof BaseError)) return null;
  const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
  if (reverted instanceof ContractFunctionRevertedError && reverted.data?.errorName) {
    return { name: reverted.data.errorName, args: reverted.data.args ?? [] };
  }
  return null;
}
