# Private Inference as Bok's model provider (opt-in)

Bok can send its model calls to [Private Inference](https://docs.privateinference.gg/api/chat-completions) (PI)
instead of Venice. Venice stays the default. Nothing changes for Rolling Chat users: they fund and withdraw as
before, and the on-chain escrow, reservation and settlement rules are the same. With PI selected, the operator
pays PI from its own prepaid PI balance, and each request is settled on chain for the charge PI confirmed.

This covers the Rolling hosted service (`runRollingHostedService`). The legacy hosted flow (`runHostedService`)
refuses to start with `BOK_PROVIDER` set to anything other than `venice`, so it never falls back to Venice silently.

## Configuration

Server environment only: never in the browser, the repository, fixtures, logs or generated artifacts.

```sh
BOK_PROVIDER=private-inference
PI_API_KEY=pi_<operator key>           # from https://privateinference.gg/keys; give the key a spending limit
PI_MODEL=<model id from GET https://privateinference.gg/v1/models>
PI_SUMMARY_MODEL=<cheaper model id>    # every published rate no higher than PI_MODEL's, at least one lower
# PI_PRIVACY=zdr                       # the only accepted value; it is the default
```

Without `BOK_PROVIDER` (or with `BOK_PROVIDER=venice`) the existing Venice configuration is used unchanged.
With `BOK_PROVIDER=private-inference`, a missing or malformed key, `auto`, a model with a `:` suffix (`:online`
turns on web search), a missing summary model or any privacy level other than `zdr` stops the service at startup.
No Venice key is needed or read. At startup the service also reads PI's catalog and the operator's balance
session (no paid call). It stops if the key is refused, the session is not open or has no credit, either model has
no priced ZDR offer, or the summary model is not cheaper at every published rate (ordinary and long-context). A key's
own spending limit cannot be read this way; a key that has reached it is refused by PI at the first call.

A call quoted by one provider is never sent through the other: after a restart with a different `BOK_PROVIDER`,
a saved quote is refused before the call is marked sent.

## Venice as the fallback (opt-in)

```sh
BOK_FALLBACK=venice
VENICE_WALLET_PRIVATE_KEY=...      # with credits bought in advance: the service does not top up by itself
VENICE_MODEL=<stand-in for PI_MODEL>
VENICE_SUMMARY_MODEL=<stand-in for PI_SUMMARY_MODEL>
```

PI takes every call first. Venice takes a call only when it cannot be paid for twice:

| What happened at PI | Goes to Venice |
| --- | --- |
| Catalog or balance cannot be read, the operator's PI credit is too low | Yes: nothing was sent |
| Refused before any hold: `401`, `402`, `403`, `404`, `429` without a request id, `503 maintenance` | Yes |
| `429` or `5xx` with a request id (the supplier is overloaded or down) | Yes, if PI's statement (`GET /v1/requests/{id}`) shows the call released at zero |
| Lost response, timeout, `502 upstream_unreachable`, pending or confirmed charge, `409 duplicate_request`, `400` | No: stopped for reconciliation, as without a fallback |

The journal saves the Venice quote before Venice is called, with PI's diagnostic under `fallback`. A call switches
once, and the rest of that Bok request stays on Venice; the next request starts with PI again. The user is charged
what the provider that answered charged, within the same reservation. A model the user named with `--model=` has no
stand-in and is not switched, nor is a prompt that does not fit the Venice model.

With the fallback on, the service also starts while PI is unreachable; a wrong key or model still stops it. A
timeout is not covered: a call PI accepted and never answered stops after the client's ten minutes. The prompt of a
switched call goes to Venice under Venice's own data policy.

## Paying from private sessions on Aztec (opt-in)

In place of a prepaid PI account, the operator can pay PI from its own private sessions: vaults on Aztec funded from
the operator's Aztec account, each with an API key for its whole deposit. PI then sees a session's key, not the
operator's account. A session lasts a few hours (four by default) and holds $1 to $20, so the keys run out and are
replaced:

```sh
PI_API_KEYS_FILE=/var/lib/bok/pi-keys.json   # in place of PI_API_KEY; never both
# PI_KEYS_MIN_USD=0.5                        # a key with less left is given back; set it to at least the
                                             # largest reservation users choose for Bok, or a call is refused
                                             # on a key with too little left while the next key has enough
```

The file is written by `pi-vault`, PI's command line for servers (`vault-web/src/cli.ts` in PI's repository), run
from cron: each `pi-vault keep` moves refunds home, closes sessions whose keys were given back or are near their end,
takes back a deposit PI never settled, opens new ones up to `PI_VAULT_STASH` and writes the working keys to the file. Bok reads the file on every call and
uses the first key that is not given back and has more than 25 minutes left. When PI refuses a key before holding
anything (its limit is reached, its session ended, its vault is spent, or it is unknown), Bok appends the session's id
to `<file>.retired`, which tells `pi-vault` to close that session and refund the rest (and keeps Bok from using it
again after a restart), and sends the call again with the next key, trying at most eight. Nothing was charged for the refused call, and the next key is another PI account, so the
Idempotency-Key cannot collide. Any other refusal, and any call PI held, is handled as with a single key.

A session's key cannot read PI's statement (`/v1/requests`): a call whose charge is uncertain stays held in Bok until
the operator reconciles it. `pi-vault statement <session id>` prints PI's row for each request of that session, with
its Idempotency-Key and charge; Bok has no automatic path to it yet.

### Funding the operator's Aztec account from Ethereum

Earnings are USDC on Ethereum after `redeem-earnings`. `bridge-aztec` sends them to the operator's own Aztec account as
Inference Money, in one private deposit into [Inference Money](https://github.com/Galactica-corp/inference-money)'s
bridge; `pi-vault keep` then claims it there:

```sh
PI_VAULT_OPERATOR=0x...                         # the operator's Aztec address: `pi-vault address`
PI_VAULT_BRIDGES=/var/lib/bok/pi-vault.bridges.jsonl   # the file pi-vault claims from (its PI_VAULT_BRIDGES)
node --env-file=plugins/.env plugins/private-inference-cli.mjs bridge-aztec 50
```

- The deposit is private: the Ethereum transaction names neither the operator's Aztec account nor PI. It shows the
  wallet, the amount and the time. Amounts are 1, 5, 10, 50, 100, 500, 1000 or 5000 USD.
- The command draws the claim's secret, signs and sends the deposit (Permit2 is allowed once per wallet, as for
  `top-up-ethereum`), and once Ethereum mines it appends the claim ticket, one JSON line, to `PI_VAULT_BRIDGES`. That
  file is the only copy of each deposit's secret: keep it (mode 0600) and never edit it; `pi-vault` never removes a line.
- A private claim can only come from its recipient, so `pi-vault keep` makes it from the operator's account, a few
  minutes after the deposit (when the bridge's message reaches Aztec), and marks it done once it is final. On mainnet
  the claim's network fee comes from the account's own fee juice.
- **The first claim ties the operator's Aztec account to this Ethereum wallet for good**: every later deposit must
  come from the same wallet (`PI_WALLET_PRIVATE_KEY`). One from another wallet is not claimed; only its sender can take
  it back from the bridge.
- The journal (`PI_BRIDGE_JOURNAL`, default `wallets/pi-bridge-aztec.json`) holds the draft and the signed transaction
  until the ticket is handed over: after any failure run the same command again, and it sends and reports the same
  deposit. `PI_BRIDGE_NETWORK=testnet` uses the Sepolia bridge; `PI_MAX_GAS_ETH` and `ETHEREUM_RPC_URL` work as above.
- `pi-vault` opens sessions in the token PI's vaults take (`VAULT_TOKEN`, cUSDC today). Sessions are paid in
  Inference Money only once PI's vaults can hold it; until then the claimed tokens wait in the operator's account.

## Topping up the operator's PI balance

`plugins/private-inference-cli.mjs` does for PI what `venice-cli.mjs` does for Venice, so steps 1 to 3 of the treasury
flow (`withdraw-earnings`, `redeem-earnings`, `treasury.mjs`) stay as they are and only the recipient changes:

```sh
PI_WALLET_PRIVATE_KEY=...          # a dedicated Base wallet holding USDC; it needs no ETH
PI_MAX_TOP_UP_USD=5
node --env-file=plugins/.env plugins/private-inference-cli.mjs address      # the recipient for treasury.mjs
node --env-file=plugins/.env plugins/private-inference-cli.mjs top-up 5     # buy credit over x402
node --env-file=plugins/.env plugins/private-inference-cli.mjs status
```

Or pay with USDC on Ethereum, where earnings already are after `redeem-earnings`, without moving them to Base:

```sh
node --env-file=plugins/.env plugins/private-inference-cli.mjs top-up-ethereum 5
```

This is one deposit into [Inference Money](https://github.com/Galactica-corp/inference-money)'s bridge to Aztec that only
PI can claim; the wallet needs USDC and some ETH for gas, and no Aztec account. The first run sends one more transaction:
it lets Permit2 move the wallet's USDC, without a limit, against a signature of this wallet. Amounts are 1, 5, 10, 50, 100,
500, 1000 or 5000 USD. The bridge's addresses are fixed in the code, and the permit is built from checked fields, so the
money can only go into that bridge. Who can claim it there is fixed by a hash PI prepares, which this command cannot check:
it trusts PI for that, as for the balance itself. A transaction is not sent if its gas could cost more than `PI_MAX_GAS_ETH`
(default 0.01). The
signed transaction is saved (`PI_ETHEREUM_TOP_UP_JOURNAL`, default `wallets/pi-top-up-ethereum.json`) before it is sent: after
any failure run the same command again, and it sends and reports the same deposit. Do not run it for one wallet on two machines. `ETHEREUM_RPC_URL` names another node.

For the Base command, the signed payment is saved (`PI_TOP_UP_JOURNAL`, default `wallets/pi-top-up.json`) before it is sent. After a lost answer,
run the same command again: it sends the same payment, which Base accepts once. A new payment starts only after the
old one expired and a final Base block (`BASE_RPC_URL`) shows it was never taken, which can take half an hour. The
saved payment is sent only with the same key, wallet and amount.

The model must support function tools. PI's catalog does not say which models do, so check it before
switching real traffic (the ones below were checked).

## What a call sends

`POST https://privateinference.gg/v1/chat/completions`, non-streaming:

- `Authorization: Bearer <PI_API_KEY>`, `X-PI-Privacy: zdr`, and an `Idempotency-Key` of the form `bok-<sha256>`
  derived from the escrow's network and address, the Bok request id, the call's input digest, the quoted model and
  the output limit. It is the same
  for the same logical call and can be derived again from the billing journal. PI refuses a reused key
  (`409 duplicate_request`) instead of charging twice.
- Body: `model`, `messages` (the whole history, including assistant tool calls and tool results), `tools` when
  there are any, `max_tokens`, `stream: false`. No `plugins`, so no web search.

ZDR is PI's ordinary API privacy level: the supplier keeps no data, but PI's gateway and the supplier read the
prompt. It is not PI's attested private execution, which is a separate protocol and outside this integration.

## Cost bound before the call

The quote uses PI's public catalog (`GET /v1/models`, one snapshot per Bok request) for the configured model at
ZDR:

- every input token at the dearest input-side rate PI publishes for the model: input, cached input, cache write,
  and the same three long-context rates;
- every output token at the dearest output rate (normal or long-context);
- input bounded by the larger of the model's published context length and what Bok actually sends (one token per
  byte of the request JSON plus room for the chat template). The catalog publishes the standard offer's context
  length; a ZDR route may accept a longer prompt;
- a margin of input tokens worth at least one micro-dollar, because PI rounds input and output up separately;
- output bounded by `min(requested, budget, 32768)`.

The quote is refused before any paid request when the model is not in the catalog, has no ZDR offer, has a price
that cannot be parsed exactly, or when the budget does not cover the bound with at least PI's 16-token minimum
output. The existing reservation, call-count, token and input-size limits apply unchanged. Before the call the
operator's PI balance (`GET /v1/session`, `available`) must cover the whole invocation budget, net of other
invocations in flight, as it must for Venice. The check uses the session's funded minus charged, less every Bok
allocation in this process, so Bok's own calls already held at PI are not counted twice. Spending by other clients of
the same PI account is not seen here; PI refuses such a call itself (`402`, before any hold). A refusal PI gives
before holding anything (a `4xx` without `x-pi-request-id`, or `503 maintenance`) releases the allocation; any other
failure keeps the call's maximum allocated until reconciliation.

`canFitInput` (whether earlier thread messages fit the first call without a summary) still uses the published
context length, so a ZDR route with a longer context may get a summary call it did not strictly need.

## Billing

A response is accepted only when all of these hold: the `x-pi-request-id` header equals `pi.request_id` in the
body, `x-pi-model` is the quoted model, `x-pi-privacy` is `zdr`, `pi.pending` is `false`, `pi.charged_micros` is
a whole number no larger than the quoted maximum, and the reported tokens are within the quoted bounds.

The journal records PI's own charge (`charged_micros`, in micro-dollars, the same unit as Bok's micro-USDC
accounting), the PI request id, model, token counts and tariff version, under the quote's `provider:
'private-inference'`. A PI quote accepts only a PI billing record, and a quote without a provider (every existing
Venice journal) keeps its exact Venice token-price validation. One PI request id can be accounted only once.

## When the outcome is not a confirmed charge

The call is fenced exactly as an unknown Venice call is: no second paid call, no other provider (unless the fallback
above is on and the call is proved uncharged), no change to the settlement rules. The journal keeps a closed diagnostic: category, HTTP status, PI error code from a fixed list,
the PI request id when PI sent one, and the idempotency key. No response text is kept.

| Outcome | Request id known | Next step |
| --- | --- | --- |
| `pi.pending: true` (supplier has not reported usage) | yes | Wait for PI to settle, then reconcile from the statement |
| Charge above the quoted maximum, tokens past the bound, model or privacy differs | yes | Investigate; PI's charge does not fit the reservation |
| Header and body ids differ | no | Investigate; look the request up by idempotency key |
| `409 duplicate_request` | no | A request with this key already exists at PI: look it up by idempotency key |
| `402` (balance), `403 key_limit_reached` | no | PI refused before holding anything, so its statement has no row for this call. Not reconciled automatically: an absent row is not proof, so the operator decides, as for a rejected Venice call |
| `429` / `5xx` from the supplier (`upstream_error`) | yes | Usually released at zero by PI; reconcile from the statement |
| `502 upstream_unreachable` (PI held the call and left it pending; PI sends no id with this error) | no | Look the request up by idempotency key once PI settles it |
| Lost response or timeout | no | Look the request up by idempotency key; if no row is found, do not guess |

Reconciliation input comes from PI's own statement, never from an estimate or the quoted maximum:

```js
import {privateInferenceClient,privateInferenceIdempotencyKey,privateInferenceBillingFromStatement} from './private-inference.mjs';
const client=privateInferenceClient({apiKey:process.env.PI_API_KEY});
const key=privateInferenceIdempotencyKey({network:binding.network,escrow:binding.escrow,requestId:binding.requestId,inputDigest:call.inputDigest,modelId:call.quote.modelId,maxTokens:call.quote.maxTokens});
const row=call.providerDiagnostic?.requestId?await client.request(call.providerDiagnostic.requestId):await client.findRequestByIdempotencyKey(key);
const billing=privateInferenceBillingFromStatement({row,quote,idempotencyKey:key});
```

`privateInferenceBillingFromStatement` accepts only a final row of the exact original request: `charged` with a
charge within the quote, or `released` or `written_off` at zero. `held` and `pending` rows are refused. `findRequestByIdempotencyKey`
searches the current PI balance period (latest 500 requests) and needs exactly one match; an older request, or one
from an earlier balance period, has to be found by its request id or in that period's statement
(`GET /v1/requests?session_id=`). When the journal holds the PI request id for the
call, hosted reconciliation refuses a receipt for any other PI request. The billing record then
goes into the existing `reconcile-billing` receipt file: `schemaVersion`, `binding`, `callId`, `inputDigest`,
`billing`, `evidenceFile` (the saved statement row, for example) and `evidenceSha256` (its SHA-256).

If PI's response arrived with a confirmed charge but could not be journaled (for example the receipt-ownership read
failed), the call is fenced with a `received-unaccounted` diagnostic that keeps PI's request id.

## Tests

The tests run against in-process PI and Venice stubs with synthetic data; they make no network request and need no key.

```sh
NODE_BACKEND=js node --test plugins/test/private-inference.test.mjs plugins/test/private-inference-keys.test.mjs plugins/test/private-inference-cli.test.mjs plugins/test/private-inference-ethereum.test.mjs plugins/test/private-inference-bridge.test.mjs plugins/test/bok-fallback.test.mjs
NODE_BACKEND=js npm run test:plugins
```

## What was run live (8 December 2026)

- Bok's agent, metering and journal against PI's staging with real models: `google/gemini-3.8-flash`,
  `moonshotai/kimi-k2.7-code` and `openai/gpt-6-luna-pro` each answered, called a function tool, and were charged what the
  journal recorded.
- The Rolling app, board, escrow and hosted service on a disposable local network (chain 31337, proofs disabled): two
  `@bok` messages with the app's default $0.25 limit, answered by `moonshotai/kimi-k2.7-code`; the escrow charged exactly PI's
  charge and returned the rest.
- `top-up-ethereum 1` on Ethereum mainnet against PI's production.

On 9 December 2026, PI's production with a private session on Aztec mainnet: `pi-vault keep` opened a $1 session
with its key (about three minutes), Bok's agent, metering and journal answered a plain message and a function-tool call
on `moonshotai/kimi-k2.7-code` with the key from the file (the journal's charge was the session's charge, to the
micro-dollar), gave back a dead key placed first in the file, and later passes of `keep` closed the session, moved the
$0.997251 left back to the operator's account and opened the next session.

Not run live: the Venice fallback, the Base top-up, generated applications, and a network with real proofs.

**Choose a model that fits the limit.** The bound covers the model's whole context, so with the default $0.25 limit a
model with a million tokens of context may not fit: `gemini-3.8-flash` needs about $0.8, `gpt-6-sol` about $2.3.
`kimi-k2.7-code` fits.

**For `node plugins/main.mjs` from a plain checkout**, `proveTxWithPublicValidation` was missing from the installed PXE, and the
reply could not be published with any provider until the repository's `validatedPxeProve` and `validatedKernelProve`
transforms were applied to it.

## Charges above the reservation: open decision

PI does not cap an account's final charge at the amount it held. If a supplier returns more output tokens than
`max_tokens`, PI charges the actual tokens up to the hold plus the account's free balance, and absorbs anything beyond
that (`charge` in PI's `src/ledger.ts`). PI's prices
can also change between two model calls of one Bok request, while the quote uses one catalog snapshot per request.
In both cases the charge can exceed the quoted maximum. Bok also refuses a response with more output tokens than the
limit even when its charge happens to fit. Bok then refuses it: the call is fenced, nothing more is
charged to the user than the reservation allows, and reconciliation cannot clear it, because the on-chain settlement
cannot exceed the reservation.

The operator's PI account pays PI the full charge either way. Who absorbs the difference, and whether such a call
should be settled at the reserved maximum with the operator covering the rest, has to be decided before real
traffic. This patch does neither automatically.

## Not covered

- Users' AI credit, top-up and withdrawal in Rolling Chat are unchanged; this does not address partial or full
  withdrawal of a user balance.
- Streaming, web search, image input and PI's attested private execution are not used.
- Whether a PI model other than those above calls tools reliably.
- The idempotency key covers the escrow, the Bok request id, the call's input, model and output limit, not the call
  number. Two calls with identical input in one request would get `409 duplicate_request` for the second; looking that
  key up finds the first call's PI request, which the journal has already accounted, so it cannot be settled twice.
- Summary calls carry Bok's `reasoningEffort: 'none'` policy, but it is not forwarded: PI has no portable switch.
  Their cost bound does not depend on it.
