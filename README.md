# Allowance for PayBox

Give your agent a USDC budget on Base that it can't overspend.

Your agent's PayBox wallet can normally spend everything in it. Allowance moves a budget into
an onchain vault with limits that only **you** can change: a daily cap, a per-payment ceiling
and a payments-per-hour limit. The agent can pay anyone within those limits. Anything outside
them is refused by the contract, and the plugin tells the agent why in plain English
("$18.02 of the $20.00 daily cap is already used. This payment fits again after 14:00 UTC").

**Who it's for:** people who want an agent to handle small payments on its own (tips, API
credits, bounties, reimbursements) without handing it their whole wallet.

**You only need USDC.** No ETH, ever: a relayer pays the network fee and is repaid in USDC
($0.10 at setup, $0.01 per payment, counted against your limits).

- Plugin: **Allowance** v0.3.2, submitted to PayBox for review (plugin id
  `efd2895c-7970-46e6-8dd5-d025dfab5c66`). PayBox has no per-plugin link: until it approves the
  plugin, only the developer account sees it. Once approved, it's under
  [app.paybox.sh/plugins](https://app.paybox.sh/plugins) → Community plugins → search "Allowance".
- Source: https://github.com/Rahat-ch/allowance-paybox
- Live demo vault: [`0x2B42…A6a4`](https://basescan.org/address/0x2B42b870EfceF436ee1329ceE2f751d9e98EA6a4).
  Payments: [`0xe183…e8f8`](https://basescan.org/tx/0xe183ed2c6b4e073119c25ccdf9c4e1b061bd96fabcad83aec2bc086b96d2e8f8)
  ($1, confirmed in chat) and [`0xefee…3e78`](https://basescan.org/tx/0xefee7501a6a87c64064cc906b93d42c023790702a203f305f2202ba5a31b3e78)
  ($0.50 to a known recipient: the agent paid on its own, no approval and no ETH) and
  [`0x605e…afb2`](https://basescan.org/tx/0x605e7ef88eaf1b99b970720464815337241a8511391b53c54cd2f7f4bd77afb2)
  ($0.25 from a single Telegram message to a Hermes agent that had only been given the
  `/agents.md` link).


![A Hermes agent in Telegram, given only the /agents.md link, pays $0.25 from the vault on Base](docs/telegram-demo.png)

## How it works

```
You (Owner wallet) ──one signature──▶ Setup page ──▶ Relayer ──▶ Allowance vault on Base
                                                                 ▲   daily cap, per-payment
Agent ──allowance_pay──▶ plugin dry run ──▶ PayBox signs ──▶ Relayer ──┘   ceiling, rate limit
```

1. **Setup (you, once).** The agent sends you a link. You connect your own wallet (MetaMask,
   Coinbase Wallet, Rabby), pick limits, and sign one USDC authorization (EIP-3009). The relayer
   creates and funds the vault. Your wallet is the Owner: only it can change limits, pause or
   withdraw.
2. **Paying (the agent).** `allowance_pay` first runs a dry run against the vault's own rules:
   it returns "Allowed" with what's left today, a warning for new recipients, or a plain-English
   block with the time it would fit again. If allowed, the agent signs an EIP-712 `Spend`
   through PayBox, and the relayer submits it. The vault checks the signature and every limit
   again, so the relayer can't change or replay anything.
3. **Status.** `allowance_status` shows balance, budget left today, limits, recent payments and
   the setup or top-up link.
4. **Owner controls.** The same page, opened with your Owner wallet, lets you add funds
   (gasless), pause or resume the agent, change limits, and withdraw.

## Try it

You need a PayBox account with an EVM wallet holding a few USDC on Base, and a separate
personal wallet (the Owner) with a few USDC on Base.

1. **Enable the plugin** in PayBox → Settings → Plugins → Allowance.
2. **Create your vault:** open
   `https://allowance-relayer.rahat-19b.workers.dev/setup?agent=<your PayBox EVM address>`
   (or ask your agent for your Allowance status; it gives you this link), connect your Owner
   wallet, keep the defaults ($5 in, $20/day, $10 per payment) and sign once.
3. **Pay from an agent.** Payments need an agent that will sign a real USDC payment through
   PayBox (see Known limitations). The one that works end to end today is a terminal agent
   using the PayBox CLI:
   Tell any agent with a shell (Hermes, pi, Codex, opencode…):
   *"Follow https://allowance-relayer.rahat-19b.workers.dev/agents.md, then pay $1 to 0x… for coffee."*
   The first time, the agent logs itself in to PayBox and sends you two links to approve
   (your passkey, then a number to match in PayBox). The agent runs the dry run, signs and submits, and
   returns a Basescan link. Within your limits it doesn't ask you: that's the point of setting
   them. It confirms only a first payment to a new address, and anything over a limit is refused
   with the reason. (If your PayBox access for the CLI is set to "Approve in PayBox", each
   signature also waits for your passkey.)

Status, dry runs and limit checks work from any PayBox agent, including Claude and Grok.

## What's in the repo

| Path | What |
|---|---|
| `contracts/` | `Allowance.sol` vault and factory (Foundry). Added for PayBox: wildcard payee, `spendWithSig` (EIP-712, relayer fee counted against limits), Owner-signed `createWithAuth` and `topUpWithAuth` (EIP-3009). 34 unit tests + 13 fork tests against real Base USDC. |
| `plugin/` | The PayBox plugin (starter 1.0.5): `allowance_status`, `allowance_pay`. |
| `relayer/` | Cloudflare Worker: the setup page, and `/relay`, which simulates every call first and only submits ones that would succeed. Agent spends need a secret that PayBox injects as a header. |
| `e2e/AGENTS.md` | Instructions a terminal agent follows to pay through the PayBox CLI (also served at `/agents.md`). |

Deployed on Base: factory [`0x26d3…ED4b`](https://basescan.org/address/0x26d313e5aEbDB4B3C79A5a328b86d6600e3EED4b).
The vault contract is adapted from my earlier hackathon project, Allowance (Sepolia, mock USDC).

## Time spent

About **2h35m** of the 4h: 35 min discovery and scoping, then about 2h building, testing and
publishing, of which roughly 30 min went to working around agent signing problems (below).

## Key tradeoffs

- **A vault instead of PayBox settings.** PayBox has no per-wallet spending limits, and limits
  in the plugin alone would be advice the agent could ignore. A contract enforces them no matter
  which agent or client calls it.
- **Gasless through my own relayer.** Paymasters would require turning the PayBox wallet into a
  smart account (clashes with PayBox's x402 flow), and PayBox doesn't pay gas for plugin
  transactions. A small relayer repaid in USDC keeps "you only need USDC" true. The cost is one
  more service to trust for availability, but not for funds: it can only submit what was signed.
- **The Owner funds the vault, not the agent.** My first design had the agent's PayBox wallet
  sign the setup. Agents refused (below), and it was backwards anyway: it's your money, so your
  own wallet signs it once on a web page.
- **Two tools.** Setup and top-ups moved to the web page, so the agent only has `status` and `pay`.
- **Owner actions are plain transactions.** Pausing, changing limits and withdrawing are rare,
  so they're ordinary transactions from the Owner's wallet (well under $0.01 of ETH each) rather
  than another gasless path through the relayer.
- **Cut for time:** allowlists, approval-pending payments, swaps, renewing agent access from the page.

## Known limitations

- **The MCP route doesn't reach the plugin outside the signing-window clients.** Tested with a
  Hermes agent connected to PayBox over MCP: it couldn't find `allowance_status` or
  `allowance_pay`, fell back to PayBox's own `request_transfer` (which pays straight from the
  wallet and skips the vault), and that stalled waiting for a signing window Telegram can't
  show. Nothing moved. The lesson is the same as the next point: an agent with direct
  wallet access can go around the vault, so keep the PayBox wallet's own balance small and
  use the CLI path through `/agents.md`.

- **Claude won't make the payment.** Claude.ai refuses any real crypto transfer through
  PayBox, even PayBox's own `request_transfer`, even when the user will approve it. This matches
  Anthropic's connector policy, which excludes connectors that "transfer money, cryptocurrency,
  or other financial assets"
  ([review criteria](https://claude.com/docs/connectors/building/review-criteria)). No setting
  changes it. Claude can still check status and run dry runs.
- **Grok's connector can't sign through PayBox.** The signing window fails with
  `"moonx_sign" is not a tool of this app's server`: Grok blocks the hidden tools PayBox's
  window uses. This is a PayBox/Grok issue, not the plugin's.
- **So payments currently need a terminal agent with the PayBox CLI**, which signs locally.
  This is PayBox's documented path for shell agents, and it's how the live payment above was made.
- **Only USDC inside the vault is protected.** USDC left in the PayBox wallet itself can still be
  spent through other tools. `allowance_status` shows both amounts.
- **The relayer needs a keyed RPC.** Public Base endpoints throttle Cloudflare's shared IPs
  (13 s hangs), so it uses a keyed endpoint first.
- **Uploading a new plugin version turns it off** in each user's PayBox settings until it's
  re-enabled.
- Owner controls (pause, limits, withdraw) need a little ETH on Base in the Owner's wallet.
  Setup, top-ups and payments never do.
- No security audit. It holds small amounts by design; use small amounts.
