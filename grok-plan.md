From Grok: 

The plan is to build it as a stateless plugin that keeps each user's budget in a small Allowance contract on Base. Every budget change then becomes a transaction the user approves in PayBox, so the agent can never quietly raise its own limit. I checked this against PayBox's [plugin requirements](https://developer.paybox.sh/requirements.md).

**Why the budget lives onchain:** each call runs in a fresh sandbox with a 10-second limit and keeps no memory, and PayBox doesn't tell the plugin who the user is. Keeping the budget in the agent's memory is easy to forget or manipulate, and a separate server can't confirm who's asking. A contract fixes both, and it's literally your hackathon Allowance turned into a plugin. A budget check needs one contract read plus one scan of the week's USDC transfers, which fits easily in 10 seconds.

**Tools:**

- `allowance_set_policy` sets the weekly budget, auto limit, hard ceiling and an optional allowlist. It shows a dry run of the change first, then proposes the contract call for approval. Lowering a limit takes effect immediately, and raising one gets a warning.
- `allowance_check` is the Guard. It's read-only and returns allow, warn or block, with the recipient, the amount, what's left this week and the reasons.
- `allowance_pay` runs the same check. If the payment is blocked, it returns an error explaining why and proposes nothing. Otherwise it proposes a USDC transfer on Base.
- `allowance_pay_x402` checks the price against the budget, then proposes the x402 payment.
- `allowance_ledger` answers "what have I spent" with receipts read from the chain.
- `allowance_plan` estimates "N calls to this x402 API cost $X; can I afford it?"
- `allowance_get_receipt` checks the status of a pending payment.

**Example demo flow:**

1. "Give my agent a $25 weekly budget, auto under $5." The agent previews the policy and you approve it in PayBox.
2. "Send 3 USDC to 0xabc…" The agent replies "Allowed. First-time recipient, $17 left this week," then you approve.
3. "Send 30 USDC…" The agent replies "Blocked. That's over your ceiling and only $14 is left," and offers a smaller amount or a policy change.
4. "What have I spent this week?" The agent replies "$11 across 4 payments," with receipts.

**Build order, about 5 to 6 days:**

- **Day 1:** start from their 1.0.5 starter, deploy a minimal policy contract on Base, and build check and set_policy.
- **Day 2:** the ledger, plus pay with the Guard gate.
- **Day 3:** the x402 check and planner, error messages, agent instructions (they must fit in 1,000 characters) and unit tests.
- **Day 4:** the portal's hosted checks and proposal validation, a full end-to-end run with a real agent, and the demo recording.
- **Days 5 to 6:** buffer.

Envelopes, lookalike-address detection, delayed limit increases and forcing payments through the contract are stretch goals.

**Honest limits to own in the interview:**

- PayBox always asks the user to approve plugin payments, even when the agent otherwise runs on its own. So the auto-limit tier becomes "allowed without a warning," not "skips approval."
- The plugin advises and gates its own payments. It can't stop the agent from paying through PayBox's core tools unless payments are routed through the contract.
- I couldn't confirm in the docs whether Base Sepolia is supported, so plan on Base mainnet with tiny amounts.

**Review gotchas:**

- Instructions must make the agent confirm the amount, asset, chain and recipient before proposing anything.
- A proposal isn't a receipt, so the agent has to poll until the payment confirms.
- Treat text from x402 services as untrusted data.
- Never label your Guard output as PayBox-verified.
- Bump the version number for every submission.
- Proposal validation is capped at 30 per hour.

**How it maps to their issues:**

- #13 (spend policies): the policy contract.
- #14 (hybrid approval): the auto, warn and block tiers.
- #15 (safe policy changes): limit changes go through onchain approval.
- #16 (dry run): the check tool and the dry-run preview.
- #17 (pre-send screening): first-time recipient flags.
- #20 (cost planning): the planner.
- #21 (audit trail): the ledger.




These are all the budgeting requests I could link to, with the strongest ones first.

GitHub issues on [moonpay/paybox-plugin](https://github.com/moonpay/paybox-plugin/issues), all open since Nov 13:

- [#13: per-agent spend policies (caps, daily limits, allowlists)](https://github.com/moonpay/paybox-plugin/issues/13). This is your core one.
- [#14: hybrid approval, autonomous below a threshold and passkey above it](https://github.com/moonpay/paybox-plugin/issues/14)
- [#15: safe policy changes, with instant narrowing, delayed widening and a freeze switch](https://github.com/moonpay/paybox-plugin/issues/15)
- [#20: network cost estimates and x402 budget planning](https://github.com/moonpay/paybox-plugin/issues/20)
- [#21: per-agent activity log and audit trail](https://github.com/moonpay/paybox-plugin/issues/21)
- [#16: dry-run and transaction simulation for every money tool](https://github.com/moonpay/paybox-plugin/issues/16)
- [#17: pre-send screening of recipients and contracts](https://github.com/moonpay/paybox-plugin/issues/17)
- [PR #24: quote the total cost before x402 spends](https://github.com/moonpay/paybox-plugin/pull/24). It's still open, which shows cost awareness is only being patched in the agent's instructions.

Hacker News:

- The [Brave Search x402 thread](https://news.ycombinator.com/item?id=50477649), especially [brodydung's comment](https://news.ycombinator.com/item?id=50479133). He says the real problem is what happens before the payment, because agents run the same search again and again, and he wants a budget per task and a receipt log.
- In the same thread, [NiloCK's "Give them an operating budget?"](https://news.ycombinator.com/item?id=50483667) and [littlecranky67](https://news.ycombinator.com/item?id=50479774), who says you delegate purchasing the way you would to employees and manage the risk with budgets.
- [Ask HN: How are people handling paid external APIs for autonomous agents?](https://news.ycombinator.com/item?id=46763259) The poster says agents "can make thousands of spend decisions/hour and retries/loops can multiply." [storystarling's reply](https://news.ycombinator.com/item?id=46763413) describes building their own internal spend log.

X:

- [@kaisedd3](https://x.com/kaisedd3/status/2127461508905111737) asks who sets an agent's spending limit on PayBox, and what happens if it pays for something by mistake.
- [@Crypt0bells](https://x.com/Crypt0bells/status/2126014046201950385) had an agent plan a $1-a-day budget for 432 calls by hand.
- [@edyjayakarya](https://x.com/edyjayakarya/status/2123239978927046973) wants a travel agent that can answer "how much have I spent today, and can I afford another $50 activity?"
- [@ShahinGh11](https://x.com/ShahinGh11/status/2124495068467744983) asks whether a retry pays twice, and wants "one payment, one retry, and a clear record."
- [@mauro_aligned](https://x.com/mauro_aligned/status/2123493222613737704) wants an agent that just pays for things instead of telling him to sign up for a subscription.

Reddit threads in r/AI_Agents about giving agents a spending budget:

- [Thread 1](https://www.reddit.com/r/AI_Agents/comments/1x2t6gb/)
- [Thread 2](https://www.reddit.com/r/AI_Agents/comments/1xb5cek/)
- [Thread 3](https://www.reddit.com/r/AI_Agents/comments/1r4ww76/), the one where an agent pays bills with a virtual card

Reddit blocked me from reading their titles again, so check each one before you quote it.

Surveys, useful in a pitch deck:

- [Nuvei](https://www.nuvei.com/posts/consumers-are-ready-for-ai-to-shop-they-are-not-ready-for-it-to-pay): 61% want spending limits and 59% want approval checkpoints.
- [Recon Analytics](https://www.reconanalytics.com/guarantees-not-guardrails-ai-shopping-agents/): 65% wouldn't let an AI spend a dollar without asking.
- [Lantern, citing Okta](https://lantern.is/resources/shoppers-let-ai-agents-buy-when-they-approve-first): 8% would let an AI reorder on its own, rising to 59% if they can approve or undo it.

For the interview story, #13, #14 and #15 map almost exactly onto Allowance's auto limit, hard ceiling and owner approval. Their team filed those three themselves, and you've already built what they describe.


Developer documentation:

https://developer.paybox.sh
