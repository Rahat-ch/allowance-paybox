import { createPublicClient, formatUnits, getAddress, http, parseAbi, type Address } from "viem";
import { base } from "viem/chains";

export const CHAIN_ID = "eip155:8453";
export const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const RPC_URL = "https://base-rpc.publicnode.com";
export const EXPLORER = "https://basescan.org";

export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);

// One client per call: the sandbox is fresh every time, and each call has a 10s budget,
// so keep every request short and retry only once.
export function client() {
  return createPublicClient({
    chain: base,
    transport: http(RPC_URL, { timeout: 4_000, retryCount: 1 }),
  });
}

export function usd(atomic: bigint): string {
  return `$${Number(formatUnits(atomic, 6)).toFixed(2)}`;
}

export function checksum(address: string): Address {
  return getAddress(address);
}

export async function walletBalances(address: Address) {
  const c = client();
  const [usdc, eth, code] = await Promise.all([
    c.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
    c.getBalance({ address }),
    c.getCode({ address }),
  ]);
  return { usdc, eth, isPlainWallet: !code || code === "0x" };
}
