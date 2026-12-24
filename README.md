# dsh-plugin-tokenjet-x402

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) plugin that pays for every model call with USDC, on Base or Solana, over [x402](https://www.x402.org/). There is no account and no API key: your agent works as usual, and each model request is a separate onchain payment to [TokenJet](https://tokenjet.io) for what it used.

- Models: every text model TokenJet sells over x402 (DeepSeek, Claude, GPT, GLM, Kimi and more), read from TokenJet each time dsh starts, so new ones show up without a plugin update.
- Price: TokenJet's per-token price, at least 0.001 USDC per call. A short agent step usually costs the minimum.
- Your wallet key stays on your computer. The plugin signs with it locally and never sends it anywhere.
- Spending is capped: 1 USDC per dsh process and 0.5 USDC per call by default.

```
dsh agent ── chat completions ──▶ 127.0.0.1:4402/v1 (this plugin, inside dsh)
  API key = your wallet key          │ 1. asks TokenJet for a quote (HTTP 402)
                                     │ 2. signs a payment for it with your key
                                     │ 3. streams the answer back, records the receipt
                                     ▼
                              https://api.tokenjet.io/x402
```

## Install

You need dsh 0.2.2-rc.5 (the plugin API changes between dsh releases), Node 24.9 or later, and a wallet holding a little USDC:

- **Base**: any Base mainnet wallet, for example from MetaMask or Coinbase Wallet. No ETH is needed.
- **Solana**: any Solana wallet, for example Phantom. No SOL is needed.

A few cents of USDC lasts for dozens of agent steps. Use a separate wallet for the agent and keep only what you are willing to spend in it.

**Desktop or Web UI.** Open **Plugins → Add plugin**, enter `dsh-plugin-tokenjet-x402`, **Install**, then **Enable now**. dsh warns that plugins run with your permissions: this one runs the local payment proxy.

**Command line.** Name the profile to install into (`desktop` is the Desktop app's):

```bash
dsh plugin --profile <profile> add dsh-plugin-tokenjet-x402
```

On its first start, the plugin adds two model providers next to your others, exactly as Settings → Models would. It never replaces an existing provider:

| Provider | Models | API key |
|---|---|---|
| TokenJet x402 | Every model in TokenJet's x402 list, named "… · x402" | A Base wallet's private key: `0x` and 64 hex digits |
| TokenJet x402 · Solana | The same models, named "… · x402 Solana" | A Solana wallet's secret key in base58, as Phantom exports it |

The list comes from `https://api.tokenjet.io/x402/v1/models` on each start. When TokenJet adds a model, the next start adds it to both providers; models already there, and any you edited or removed on the Models page, stay as you left them. If the list cannot be read, a first start offers DeepSeek V4.1 Flash and V4 Pro, and the rest arrive on a later start.

Enter the key as that provider's API key on the **Models** page; dsh stores it like any other key. On the command line you can export it instead, as `TOKENJET_X402_PRIVATE_KEY` (Base) or `TOKENJET_X402_SOLANA_PRIVATE_KEY` (Solana). Set up one provider or both.

The plugin makes DeepSeek V4.1 Flash on the Base provider the default model. A model you pick yourself wins, so to pay from Solana, pick a "· x402 Solana" model.

## Use

Pick an x402 model and give the agent a task. Each paid call prints one line on the command line:

```
[x402] #3 deepseek-v4.1-flash  0.001000 USDC  in 7132 / out 120 tok  5.2s  https://basescan.org/tx/0x…  total 0.003000 USDC
```

The agent can also report its own spending: the plugin adds a read-only `x402_spending` tool, so "how much have you spent?" works.

**Live payments page.** <http://127.0.0.1:4402/> shows each call as it is quoted, signed, streamed and settled, with the amount, tokens, time and a link to the transaction. It follows the browser language; switch with 中文 | EN at the top, or add `?lang=zh` or `?lang=en`. **Reset** (click twice) clears the page before a new demo; the budget, the ledger and `x402_spending` still count every call. It covers this dsh process from its start, both chains.

Every receipt is also appended to `~/.tokenjet-x402/payments.jsonl`, readable by you only.

To try it on a small task, [`examples/cart`](examples/cart) is a shopping cart with 3 of its 6 tests failing. Copy it, open the copy as the workspace and ask the agent to fix it:

> The tests in this repo fail. Run npm test, fix the bugs in cart.js without changing the tests, run the tests again to confirm they pass, then call x402_spending to report what this cost.

A run takes about seven paid calls and 0.007 USDC on Base.

## How payment works

**Base** (scheme `upto`): the plugin signs an authorization for the call's maximum. TokenJet runs the model and then charges only what the call used; the rest of the authorization is never taken. The wallet must hold the maximum, not only the charge.

**Solana** (scheme `exact`): a signed Solana transaction expires within about a minute, too soon to wait for the answer, so TokenJet settles the call's maximum *before* the model runs. What the call did not use stays with TokenJet as credit for your wallet, and the plugin names your wallet on each later call so the quote is the maximum less that credit. In practice the first call pays a few cents and later calls pay about 0.001 USDC each until the credit runs out. If a call fails after payment, the whole amount becomes credit. Credit does not expire, but cannot be withdrawn. In the log line and on the payments page, the amount is what left the wallet; `used` is what the call cost and `credit` is the wallet's TokenJet balance after it.

The maximum depends on the request's size and the model's output cap, priced as if no input were cached. A long context therefore costs more to authorize than it is charged. The plugin sizes each model from its price so that a full context and a full answer stay within `maxPerRequestUsdc`: at most a 256K-token context window and a 32,768-token output cap, and less for expensive models. At the default 0.5 USDC, DeepSeek keeps the full 256K and 32,768 (a Flash quote stays under 0.1 USDC), while Claude Fable gets about 126K of context and 20K of output. Raising `maxPerRequestUsdc` gives models added after that more room; a model already on the Models page keeps its sizes.

On Solana each call prepays its maximum, so an expensive model leaves more unused credit at TokenJet after the first call. That credit pays for later calls from the same wallet but cannot be withdrawn.

Full protocol details: [x402 at TokenJet](https://tokenjet.io/docs/x402/).

## Settings

Set these on the plugin entry (`tokenjet-x402`) in your profile's `cordis.patch.yml`, or per run with `--patch`. Most people need none of them:

```yaml
- id: tokenjet-x402
  config:
    budgetUsdc: 5
    maxPerRequestUsdc: 0.5
```

| Field | Default | Meaning |
|---|---|---|
| `budgetUsdc` | `1` | Total USDC this dsh process may spend, across its sessions and both chains. Each call reserves its quoted maximum before it is signed, so a call that may cost more than what is left is refused, and the agent stops without paying. |
| `maxPerRequestUsdc` | `0.5` | The most one payment may be signed for, whatever TokenJet quotes. Models added to a provider are sized to it. |
| `allowedPayTo` | TokenJet's addresses | Addresses a payment may go to. A quote naming any other recipient is refused unsigned. Set this only if you point `upstream` at another x402 server you trust. |
| `port` | `4402` | Local proxy port. A provider added on a later start uses it; an existing one keeps its base URL, so change that on the Models page too. |
| `upstream` | `https://api.tokenjet.io` | TokenJet origin. |
| `privateKeyEnv` | `TOKENJET_X402_PRIVATE_KEY` | The Base provider's key name: the Models page stores the key under it, and the command line reads the variable of this name. |
| `solanaPrivateKeyEnv` | `TOKENJET_X402_SOLANA_PRIVATE_KEY` | The same, for the Solana provider. |
| `ledgerPath` | `~/.tokenjet-x402/payments.jsonl` | Where receipts are appended. |
| `rpcUrl` | public Base RPC | Base RPC, for the Permit2 allowance check when signing and the balance on the payments page. |
| `solanaRpcUrl` | public Solana RPC | Solana RPC for mint metadata, balance, and a recent blockhash if the quote omits one. |
| `solanaNetwork`, `solanaAsset`, `solanaExplorer` | Solana mainnet, USDC, Solscan | For testing against another Solana network. |

## Troubleshooting

Check the local payments page for details. The plugin retries a failed Solana network read once during payment preparation. It never resubmits a signed request for the same call.

| What dsh shows | Cause and fix |
|---|---|
| `MISSING_CREDENTIAL … no credential for provider route "tokenjet-x402"` | No wallet key yet. Enter it as the provider's API key on the Models page, or export the variable on the command line. |
| `AUTH: 401 No payer wallet key …` | The key is neither a Base private key nor a Solana secret key. Correct it on the Models page. |
| `x402_network_error` | No payment was submitted. Check access to the gateway and your RPC. |
| `x402_blockhash_not_found` | Solana verification rejected the blockhash. Request a new quote. |
| `x402_payment_unknown` | The payment may have settled. Check wallet activity before trying again. |
| `x402_payment_refused` | Read the verification reason. A simulation failure alone does not establish insufficient funds. |
| `x402_payee_not_allowed` | The quote asked to pay an address outside `allowedPayTo`. Nothing was signed. Check the `upstream` setting. |
| `QUOTA: 402 … x402 budget: this call may cost up to …` | The call's quoted maximum is more than what is left of `budgetUsdc`. Restart dsh, or raise it. |
| `x402_insufficient_funds` | Check the USDC balance on the selected chain against the quoted amount. |
| `QUOTA: 402 … quote of … USDC for this call is above maxPerRequestUsdc` | The context has grown too large for one payment. Start a new session, or raise `maxPerRequestUsdc`. Desktop only says "Request quota exhausted"; the reason is in the session's trajectory. |
| `QUOTA: 402 … x402 budget exhausted` | `budgetUsdc` is reached. Restart dsh, or raise it. |
| `[x402] port 4402 is taken …` at start | Another dsh with this plugin is running. This process's calls then go through its proxy and count against its budget, though still paid from this process's key. Stop the other one, or set another `port`. |
| `[x402] no editable llm-pi-ai entry …` at start | The profile's model settings could not be written. Add an "OpenAI completions" provider by hand on the Models page: base URL `http://127.0.0.1:4402/v1`, models such as `deepseek-v4.1-flash` (the full list is at <http://127.0.0.1:4402/v1/models>), API key your wallet key. |
| `[x402] could not read TokenJet's x402 model list …` at start | TokenJet was unreachable. The providers keep the models they have; new ones are added on the next start that reads the list. |

## Security

- The wallet key is the provider's API key, so dsh sends it only to the local proxy at `127.0.0.1:4402`. The proxy uses it to sign and never forwards it: requests to TokenJet carry only the signed payment (and, on Solana, the wallet's public address).
- The proxy listens on loopback only and answers only requests addressed to `127.0.0.1` or `localhost`, so a web page cannot reach it through DNS rebinding. Without the key, a request to it is refused.
- Payments are capped by `maxPerRequestUsdc` and `budgetUsdc` whatever the server quotes. Each call reserves its quoted maximum against the budget before it is signed, so calls running at the same time cannot together exceed it. A payment whose outcome is unknown stays counted until dsh restarts.
- The plugin pays only TokenJet's own receiving addresses (`allowedPayTo`). A quote that names another recipient is refused without signing.
- Keep only what you are willing to spend in the agent's wallet.

Report security issues privately to security@tokenjet.io.

## Uninstall

Turn the plugin off or uninstall it on the Plugins page (`dsh plugin --profile <profile> remove dsh-plugin-tokenjet-x402` on the command line). The two providers stay on the Models page, holding your keys: delete them there.

## Development

```bash
npm install
npm test
```

The tests run the proxy against a fake TokenJet with throwaway keys; no network or funds are involved. To try local changes in dsh, add this folder by its path instead of the package name (`dsh plugin --profile <name> add "$PWD"`); dsh links it, so edits take effect when the plugin reloads.

### Releasing

Pushing a version tag publishes to npm; merging to `main` does not.

1. In a pull request, run `npm version <version> --no-git-tag-version` and rename the "Unreleased" section of `CHANGELOG.md` to that version. Merge it.
2. Tag the merged commit and push the tag:

   ```bash
   git switch main && git pull
   git tag v<version> && git push origin v<version>
   ```

[`publish.yml`](.github/workflows/publish.yml) then runs the tests, checks that the tag matches `package.json` and is on `main`, and publishes with provenance. A version already on npm is skipped, so a failed run is safe to re-run. A prerelease such as `0.2.0-rc.1` goes to the `next` dist-tag instead of `latest`.

There is no npm token: npm trusts this workflow through [trusted publishing](https://docs.npmjs.com/trusted-publishers), set up in the package's settings on npmjs.com for this repository and the file name `publish.yml`.

## License

[MIT](LICENSE)
