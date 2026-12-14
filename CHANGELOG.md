# Changelog

## Unreleased

- The providers offer every text model TokenJet sells over x402, not only DeepSeek: the plugin reads TokenJet's list on each start and adds new models to both providers. Models already on the Models page, and ones you removed, are left as they are.
- Each model's context window and output cap are sized from its price, so that a full request stays within `maxPerRequestUsdc`. DeepSeek models keep 256K and 32,768 as before.

## 0.1.2

- `budgetUsdc` is a hard cap: each call reserves its quoted maximum before it is signed, so calls running at the same time cannot together exceed the budget. A payment whose outcome is unknown stays counted.
- Pays only TokenJet's own receiving addresses. A quote naming another recipient is refused unsigned (`x402_payee_not_allowed`); the new `allowedPayTo` setting lists the accepted addresses.
- The payments page builds transaction links safely and links only https explorers.

## 0.1.1

- Distinguish network failures, rejected payments and stale Solana blockhashes from budget limits.
- Retry a failed Solana network read once during payment preparation. Block repeat signed submissions within the same call.
- Mark uncertain payment outcomes on the dashboard and retain Solana prepayment receipts when streams end early.

## 0.1.0

First release.

- The payments page has a Reset button that clears its calls and totals before a new demo (two clicks). The budget, the ledger and `x402_spending` still count every call since dsh started.
- The payments page follows the browser language, with a 中文 | EN switch; `?lang=zh` and `?lang=en` pick one.
- Pays for every model call of a dsh agent with USDC over x402 through TokenJet: on Base (scheme `upto`, charged for what the call used) or on Solana (scheme `exact`, prepaid, with the unused part kept as credit for the wallet).
- Adds the "TokenJet x402" and "TokenJet x402 · Solana" model providers, with DeepSeek V4.1 Flash and DeepSeek V4 Pro.
- Live payments page at http://127.0.0.1:4402/, the `x402_spending` tool, and a ledger of receipts.
- Spending caps per process (`budgetUsdc`) and per call (`maxPerRequestUsdc`).
