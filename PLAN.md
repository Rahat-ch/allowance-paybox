# Allowance for PayBox: build plan

About 35 minutes of discovery and scoping are done (December 17). That leaves about 3h25m of the 4h. Glossary: CONTEXT.md.

## What it is
- An agent's USDC budget sits in a Vault on Base. The Owner is any address the user controls; the Agent Wallet is the PayBox wallet, and it can only spend.
- The Vault is Allowance.sol plus its factory, copied into this repo with these changes:
  - add an allowAnyPayee flag (turns off the payee allowlist);
  - set autoLimit equal to the ceiling, so there's no pending tier;
  - keep the rolling 24h Daily Cap.
- Tools:
  - `allowance_setup`: creates and funds the Vault.
  - `allowance_pay`: has a dry-run mode, warns on New Recipients, and explains refusals in plain English.
  - `allowance_topup`: adds USDC to the Vault.
  - `allowance_status`: also gives the onboarding checklist when there's no Vault yet.
- Defaults: $5 funding, $20 Daily Cap, $10 Payment Ceiling, 10 spends an hour, 90-day agent expiry.

## Block 0: wallets (prep, before the clock starts)
- Generate a throwaway deployer key (`cast wallet new`) and send it about $0.50 of Base ETH.
- Fund the PayBox evm-default wallet with about $10 USDC. Hold off on ETH until the gas test.
- Have an Owner address you control (any wallet that isn't the PayBox wallet).
- Connect Grok to PayBox.

## Block 1 (about 45m): skeleton and the riskiest unknowns
- Scaffold the PayBox starter 1.0.5 into `plugin/` and add a read-only `allowance_status` that reads the chain through publicnode.
- Upload it, configure the network hosts, run the hosted checks, and submit v0.1.0 (this starts the review clock).
- Test 1: does PayBox sponsor gas for a plugin proposal sent from a wallet with no ETH?
- Test 2: will PayBox's `request_wallet_sign` sign EIP-712 typed data for a custom contract?
- Test 3: does the PayBox signer match the `sender` address the agent passes in (that is, is it a plain wallet)?
- Decide the gas route:
  - PayBox sponsors gas: proposals only, no Relayer.
  - Signing works: build the Relayer.
  - Neither: users need a little ETH, and the README says so.

## Block 2 (about 60m): contracts
- Copy the contracts and tests into `contracts/` and add allowAnyPayee, with tests.
- If we need the Relayer, add:
  - `createForWithAuth` and `topUpWithAuth` (fund through USDC `receiveWithAuthorization`);
  - `spendWithSig`, with a nonce and a fee of about $0.01 that counts toward the Daily Cap.
- Fork-test against Base. Deploy a test factory, then the real factory, and verify both on Basescan.
- If we need the Relayer, deploy a Cloudflare Worker of about 40 lines with its own key, and protect it with a header secret that PayBox injects.

## Block 3 (about 60m): plugin tools
- Setup: run the preflight (USDC balance, no existing Vault, owner differs from sender), then propose the transaction or return the data to sign.
- Pay: decode the `preview()` revert into a Verdict, then propose the spend. Each requestId gets its own nonce so a repeat payment can't be silently skipped.
- Status: show the limits, how much is used and left today, the balance, and recent Spends with transaction links.
- Owner-only changes: give the exact `setPolicy` values plus a Basescan link.
- Write agent instructions under 1,000 characters, then run conformance, the hosted checks, and an end-to-end run with Grok.

## Block 4 (about 20m): submit
- Write the README: what it is and who it's for, how to try it, time spent, tradeoffs, limits (including that USDC left outside the Vault isn't guarded), and next steps.
- Bump the version, submit, and send the published plugin link and the repo link.

## Cut, or listed as next steps in the README
x402, the cost planner, a 7-day window, the allowlist, a pending tier, ENS owners, timelocked owner actions, the $5 warn tier.

## Block 1 results (2026-12-21)
- Skeleton v0.1.0 is uploaded, passed the hosted checks, and is submitted and enabled privately. `allowance_status` ran in the hosted sandbox in 3.4s and reached Base through publicnode.
- Gas: PayBox does NOT pay gas for plugin proposals. The 0.01 USDC self-transfer failed with "wallet has 0 ETH but about 0.00000057 ETH is required"; no funds moved.
- Typed data: PayBox `request_wallet_sign` with op typedData signed an EIP-712 `Spend` for a custom domain (Allowance v1, chain 8453, a made-up verifyingContract). `cast wallet verify` recovered 0xB3eb…B67F.
- Signer: PayBox signs as the plain EOA the agent passes as `sender` (nonce 0, no code).
- Agent: Grok can't sign. The embedded signing window fails with `"moonx_resolve_binding" is not a tool of this app's server`, and requests stay at pending_signature. Switched the E2E agent to Claude, where signing works.
- Decision: build the Relayer route (Block 2 relayer items are in).
