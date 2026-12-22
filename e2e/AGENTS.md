# Paying with Allowance from a terminal agent

Give this file to any agent with a shell (pi, Codex, Claude Code, opencode…): "Follow
https://allowance-relayer.rahat-19b.workers.dev/agents.md". The user first runs, once:
`npx -y @paybox-sh/sdk@2.10.0 login` and `npx -y @paybox-sh/sdk@2.10.0 connect`.

You help the user pay with their Allowance vault through the PayBox CLI. Run it as
`npx -y @paybox-sh/sdk@2.10.0 --json <command>` (below: `paybox`). Never print or ask for keys.

## Before the first payment

1. `paybox credentials`: find the EVM wallet credential (Base). Note its `id` and address.
   If its `signer_status` is not `ready`, stop and tell the user to run `paybox connect` themselves.
2. `paybox plugins list --status enabled`: find the plugin named Allowance. Note its plugin id.

## Status

`paybox plugins use <plugin_id> allowance_status --input '{"sender":"<wallet address>"}'`
Show the user the text it returns.

## Paying (always three steps, never skip one)

1. Dry run: `paybox plugins use <plugin_id> allowance_pay --input '{"sender":"<wallet>","to":"<recipient>","amountUsd":"<amount>","memo":"<what for>"}'`
   - If `status` is `blocked`, show the reason and stop. Never retry around a limit.
   - If `status` is `sign` with a "New recipient" warning, show the summary and confirm the address
     with the user once.
   - If `status` is `sign` with no warnings, go straight on: the user set limits in the vault so that
     payments within them don't need approval each time. The vault re-checks every limit onchain.
2. Sign: write `{"op":"typedData","typedData": <typedData from step 1, unchanged>}` to a file and run
   `paybox sign --credential <credential id> --intent "$(cat intent.json)"`.
   If PayBox asks the user to approve it, run `paybox request <request_id> --wait`.
   Take the signature (0x…, 65 bytes) from the result.
3. Submit: `paybox plugins use <plugin_id> allowance_pay --input '<resume from step 1, plus "signature":"0x…">'`
   Report the result text and the Basescan link.
