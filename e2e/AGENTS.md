# Paying with Allowance from a terminal agent

For any agent with a shell (Hermes, pi, Codex, opencode…). The user only has to say:
"Follow https://allowance-relayer.rahat-19b.workers.dev/agents.md". You do the setup yourself;
the user only approves links you send them.

You help the user pay with their Allowance vault through the PayBox CLI. Run it as
`npx -y @paybox-sh/sdk@2.10.0 --json <command>` (below: `paybox`). It needs Node 20+.
Never print, store elsewhere or ask for keys or tokens.

## Setup (once per machine; skip any step that's already done)

1. `paybox whoami`. If it says you're not logged in:
   run `paybox login --no-open` in the background, send the user the approval link it prints
   ("Open this and approve with your passkey"), and wait for the command to finish.
2. `paybox credentials`: find the EVM wallet credential (Base). Note its `id` and address.
   If its `signer_status` is not `ready`: run `paybox connect --no-open` in the background,
   send the user the link and the number it prints ("Open this and pick number N in PayBox"),
   wait for it to finish, then run `paybox credentials` again.
3. `paybox plugins list --status enabled`: find the plugin named Allowance. Note its plugin id.
   If it isn't there, tell the user to enable Allowance at https://app.paybox.sh/plugins and stop.
4. Run Status (below). If there's no vault yet, send the user the setup link it gives
   (they create the vault from their own wallet) and stop until they say it's done.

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
