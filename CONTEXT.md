# Allowance for PayBox

A PayBox plugin that keeps an agent's USDC budget in an onchain Vault on Base. The agent can only spend from the Vault within the Owner's limits; it cannot raise them or withdraw.

## Language

### Parties

**Owner**:
The human's personal wallet (not their PayBox wallet). It alone can change the Policy, withdraw, pause or revoke.
_Avoid_: User wallet, admin

**Agent Wallet**:
The user's PayBox EVM wallet, which the agent drives through PayBox. Its only power over the Vault is to spend from it.
_Avoid_: Agent (when you mean the address), PayBox wallet (ambiguous once an Owner exists)

**Vault**:
A per-user Allowance contract on Base that holds the budget USDC and enforces the Policy on every Spend. Each Agent Wallet can have at most one Vault.
_Avoid_: Allowance (the product name), registry, account

**Relayer**:
Our hosted service that submits signed Vault actions to Base and pays the gas in ETH. The Vault repays it a Relayer Fee in USDC. It can't change what was signed.
_Avoid_: Bundler, paymaster, backend

### Rules

**Policy**:
The Vault's limits: Daily Cap, Payment Ceiling and velocity. Only the Owner can change it.
_Avoid_: Settings, config

**Daily Cap**:
The most USDC the Vault will pay out in any rolling 24 hours.
_Avoid_: Weekly budget, budget (alone)

**Relayer Fee**:
The small USDC amount (about $0.01) the Vault pays the Relayer for each action. It counts toward the Daily Cap.

**Payment Ceiling**:
The largest single Spend the Vault allows.
_Avoid_: Hard limit, max


### Checks

**Spend**:
A USDC payment from the Vault to a recipient, made by the Agent Wallet and approved in PayBox.
_Avoid_: Transfer, transaction

**Guard**:
The plugin's check of a proposed Spend against the Vault, run before anything is proposed. Its result is a Verdict.
_Avoid_: Validator, firewall

**Verdict**:
The Guard's answer for one proposed Spend: allow, warn or block, with the reasons.
_Avoid_: Decision, status

**New Recipient**:
An address the Vault hasn't paid before. A Spend to one gets a warn Verdict.
_Avoid_: Unknown address, first-time payee

A user with no Vault gets a block Verdict on any Spend, with an offer to set one up.
