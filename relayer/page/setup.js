import { createPublicClient, createWalletClient, custom, http, getAddress, isAddress, parseAbi, parseUnits, formatUnits, keccak256, encodeAbiParameters, toHex } from "viem";
import { base } from "viem/chains";

const FACTORY = getAddress(document.documentElement.dataset.factory);
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const CREATE_FEE = 100000n, TOPUP_FEE = 10000n;
const policyT = "(uint128 dailyCap,uint128 autoLimit,uint128 hardCeiling,uint32 velocityLimit)";
const factoryAbi = parseAbi([
  "function allowanceOfAgent(address) view returns (address)",
  `function setupNonce((address owner,address agent,uint64 agentExpiry,address token,${policyT} policy,uint256 fee) s) view returns (bytes32)`,
]);
const vaultAbi = parseAbi([
  "function owner() view returns (address)", "function agentExpiry() view returns (uint64)",
  `function policy() view returns ${policyT}`, "function available() view returns (uint256)",
  "function paused() view returns (bool)", "function pause()", "function unpause()",
  `function setPolicy(${policyT} p)`, "function withdraw(address to, uint256 amount)",
  "error NotOwner()", "error InvalidPolicy()", "error InsufficientFree(uint256 requested, uint256 free)",
]);
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const pub = createPublicClient({ chain: base, transport: http("https://base-rpc.publicnode.com") });
const $ = (id) => document.getElementById(id);
const usd = (x) => `$${Number(formatUnits(x, 6)).toFixed(2)}`;
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const now = () => BigInt(Math.floor(Date.now() / 1000));
const RECEIVE = [
  { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
];
const USDC_DOMAIN = { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC };

let agent = null, owner = null, wallet = null, vault = null, paused = false, policyNow = null;

const fromUrl = new URLSearchParams(location.search).get("agent");
if (fromUrl && isAddress(fromUrl)) { agent = getAddress(fromUrl); $("agentShow").textContent = agent; }
else { $("agentShow").parentElement.hidden = true; $("agentAsk").hidden = false; }
$("agentIn").addEventListener("input", (e) => { agent = isAddress(e.target.value.trim()) ? getAddress(e.target.value.trim()) : null; if (owner) refresh(); });
if (!window.ethereum) { $("noWallet").hidden = false; $("connect").disabled = true; }

function say(el, text, ok) { $(el).textContent = text; $(el).className = `msg ${ok === true ? "ok" : ok === false ? "bad" : ""}`; }

$("connect").onclick = async () => {
  try {
    const [acct] = await window.ethereum.request({ method: "eth_requestAccounts" });
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x2105" }] });
    owner = getAddress(acct);
    wallet = createWalletClient({ chain: base, transport: custom(window.ethereum), account: owner });
    $("ownerShow").textContent = owner; $("connect").hidden = true; $("balRow").hidden = false;
    await refresh();
  } catch (e) { say("createMsg", e.shortMessage ?? e.message, false); $("setupCard").hidden = false; }
};

async function refresh() {
  $("bal").textContent = usd(await pub.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [owner] }));
  if (!agent) { $("setupCard").hidden = true; $("vaultCard").hidden = true; return; }
  const v = await pub.readContract({ address: FACTORY, abi: factoryAbi, functionName: "allowanceOfAgent", args: [agent] });
  vault = /^0x0{40}$/.test(v) ? null : getAddress(v);
  $("setupCard").hidden = !!vault; $("vaultCard").hidden = !vault;
  $("create").disabled = false; $("topup").disabled = false;
  if (owner === agent) { say("createMsg", "Connect your own wallet, not the agent's: the Owner must be a different wallet.", false); $("create").disabled = true; }
  if (vault) {
    const [vOwner, exp, pol, left, bal, isPaused] = await Promise.all([
      pub.readContract({ address: vault, abi: vaultAbi, functionName: "owner" }),
      pub.readContract({ address: vault, abi: vaultAbi, functionName: "agentExpiry" }),
      pub.readContract({ address: vault, abi: vaultAbi, functionName: "policy" }),
      pub.readContract({ address: vault, abi: vaultAbi, functionName: "available" }),
      pub.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [vault] }),
      pub.readContract({ address: vault, abi: vaultAbi, functionName: "paused" }),
    ]);
    $("vaultLink").textContent = short(vault); $("vaultLink").href = `https://basescan.org/address/${vault}`;
    $("vOwner").textContent = vOwner === owner ? `${short(vOwner)} (you)` : short(vOwner);
    $("vBal").textContent = usd(bal); $("vLeft").textContent = `${usd(left)} of ${usd(pol[0])}`;
    $("vCeil").textContent = usd(pol[2]); $("vExp").textContent = new Date(Number(exp) * 1000).toLocaleDateString();
    const isOwner = vOwner === owner;
    $("ownerCard").hidden = !isOwner;
    if (isOwner) {
      paused = isPaused; policyNow = pol;
      $("vState").textContent = isPaused ? "Paused" : "Active";
      $("pauseBtn").textContent = isPaused ? "Resume the agent" : "Pause the agent";
      if (!$("newCap").value) { $("newCap").value = formatUnits(pol[0], 6); $("newCeil").value = formatUnits(pol[2], 6); $("newRate").value = String(pol[3]); }
      if (!$("wdAmt").value) $("wdAmt").value = formatUnits(bal, 6);
    }
  } else {
    $("ownerCard").hidden = true;
  }
}

async function relay(body) {
  const res = await fetch("/relay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error ? `${data.error}${data.args?.length ? ` (${data.args.join(", ")})` : ""}${data.detail ? `: ${data.detail}` : ""}` : `relayer error ${res.status}`);
  return data.hash;
}

async function confirm(hash, el) {
  say(el, "Sent. Waiting for Base to confirm…");
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (r.status !== "success") throw new Error("the transaction reverted");
}

const dollars = (id) => { const s = $(id).value.trim(); if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`Enter a dollar amount in "${$(id).previousElementSibling.textContent}".`); return parseUnits(s, 6); };

$("create").onclick = async () => {
  $("create").disabled = true;
  try {
    const fund = dollars("fund"), cap = dollars("cap"), ceiling = dollars("ceiling");
    const rate = Number($("rate").value), days = Number($("days").value);
    if (fund < 1_000_000n) throw new Error("Fund at least $1.");
    if (ceiling === 0n || ceiling > cap) throw new Error("Per payment must be above $0 and no more than the daily cap.");
    if (!(rate >= 1 && rate <= 100 && Number.isInteger(rate))) throw new Error("Payments per hour must be 1 to 100.");
    if (!(days >= 1 && days <= 365 && Number.isInteger(days))) throw new Error("Access must last 1 to 365 days.");
    const setup = { owner, agent, agentExpiry: now() + BigInt(days) * 86400n, token: USDC,
      policy: { dailyCap: cap, autoLimit: ceiling, hardCeiling: ceiling, velocityLimit: rate }, fee: CREATE_FEE };
    const value = fund + CREATE_FEE, validBefore = now() + 1800n;
    const nonce = await pub.readContract({ address: FACTORY, abi: factoryAbi, functionName: "setupNonce", args: [setup] });
    say("createMsg", `Sign in your wallet: ${usd(value)} USDC to the Allowance factory.`);
    const signature = await wallet.signTypedData({ domain: USDC_DOMAIN, types: { ReceiveWithAuthorization: RECEIVE }, primaryType: "ReceiveWithAuthorization",
      message: { from: owner, to: FACTORY, value, validAfter: 0n, validBefore, nonce } });
    const s = (x) => x.toString();
    const hash = await relay({ action: "create", value: s(value), validAfter: "0", validBefore: s(validBefore), signature,
      setup: { owner, agent, agentExpiry: s(setup.agentExpiry), token: USDC, fee: s(CREATE_FEE),
        policy: { dailyCap: s(cap), autoLimit: s(ceiling), hardCeiling: s(ceiling), velocityLimit: s(rate) } } });
    await confirm(hash, "createMsg");
    await refresh();
    say("topMsg", "Vault created. Go back to your agent: it can now pay within these limits.", true);
  } catch (e) { say("createMsg", e.shortMessage ?? e.message, false); $("create").disabled = false; }
};

$("topup").onclick = async () => {
  $("topup").disabled = true;
  try {
    const amount = dollars("topAmt"), value = amount + TOPUP_FEE, validBefore = now() + 1800n;
    const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const nonce = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes32" }], [vault, TOPUP_FEE, salt]));
    say("topMsg", `Sign in your wallet: ${usd(value)} USDC to your vault.`);
    const signature = await wallet.signTypedData({ domain: USDC_DOMAIN, types: { ReceiveWithAuthorization: RECEIVE }, primaryType: "ReceiveWithAuthorization",
      message: { from: owner, to: vault, value, validAfter: 0n, validBefore, nonce } });
    const hash = await relay({ action: "topup", vault, from: owner, value: value.toString(), fee: TOPUP_FEE.toString(), validAfter: "0", validBefore: validBefore.toString(), salt, signature });
    await confirm(hash, "topMsg");
    await refresh();
    say("topMsg", `Added ${usd(amount)}.`, true);
  } catch (e) { say("topMsg", e.shortMessage ?? e.message, false); }
  $("topup").disabled = false;
};

// ---------------------------------------------------------------- Owner controls (transactions from the Owner's wallet)

async function ownerTx(label, functionName, args, btn) {
  $(btn).disabled = true;
  try {
    say("ownerMsg", `Confirm in your wallet: ${label}.`);
    const hash = await wallet.writeContract({ address: vault, abi: vaultAbi, functionName, args });
    await confirm(hash, "ownerMsg");
    await refresh();
    say("ownerMsg", `Done: ${label}.`, true);
  } catch (e) {
    const name = e.walk?.((x) => x?.data?.errorName)?.data?.errorName;
    say("ownerMsg", name === "InsufficientFree" ? "That's more than the vault holds." : name === "InvalidPolicy" ? "Those limits aren't valid: per payment must be above $0 and no more than the daily cap." : /insufficient funds/i.test(e.message) ? "Your wallet needs a little ETH on Base for this transaction." : (e.shortMessage ?? e.message), false);
  }
  $(btn).disabled = false;
}

$("pauseBtn").onclick = () => ownerTx(paused ? "resume the agent" : "pause the agent", paused ? "unpause" : "pause", [], "pauseBtn");

$("policyBtn").onclick = () => {
  try {
    const cap = dollars("newCap"), ceiling = dollars("newCeil"), rate = Number($("newRate").value);
    if (ceiling === 0n || ceiling > cap) throw new Error("Per payment must be above $0 and no more than the daily cap.");
    if (!(rate >= 1 && rate <= 100 && Number.isInteger(rate))) throw new Error("Payments per hour must be 1 to 100.");
    ownerTx(`set limits to ${usd(cap)}/day, ${usd(ceiling)} per payment, ${rate}/hour`, "setPolicy",
      [{ dailyCap: cap, autoLimit: ceiling, hardCeiling: ceiling, velocityLimit: rate }], "policyBtn");
  } catch (e) { say("ownerMsg", e.message, false); }
};

$("wdBtn").onclick = () => {
  try {
    const amount = dollars("wdAmt");
    if (amount === 0n) throw new Error("Enter an amount above $0.");
    ownerTx(`withdraw ${usd(amount)} to ${short(owner)}`, "withdraw", [owner, amount], "wdBtn");
  } catch (e) { say("ownerMsg", e.message, false); }
};
