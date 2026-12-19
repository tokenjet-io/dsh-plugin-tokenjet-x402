// DeepSeek Harness plugin: pay for every model call with USDC over x402.
// Starts the local payment proxy (proxy.js) that the `tokenjet-x402` provider route points at,
// and gives the agent a read-only `x402_spending` tool.
import { homedir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { createPaymentProxy } from "./proxy.js";

export const name = "tokenjet-x402";
export const inject = ["tools"];

const defaults = {
  port: 4402,
  upstream: "https://api.tokenjet.io",
  privateKeyEnv: "TOKENJET_X402_PRIVATE_KEY",
  solanaPrivateKeyEnv: "TOKENJET_X402_SOLANA_PRIVATE_KEY",
  rpcUrl: undefined,
  budgetUsdc: 1,
  maxPerRequestUsdc: 0.5,
  // Recipients a quote may name; undefined means TokenJet's own addresses (proxy.js).
  allowedPayTo: undefined,
  ledgerPath: join(homedir(), ".tokenjet-x402", "payments.jsonl"),
  // Solana wallets (base58 key); the defaults are mainnet USDC (proxy.js).
  solanaNetwork: undefined,
  solanaAsset: undefined,
  solanaRpcUrl: undefined,
  solanaExplorer: undefined,
};

export function apply(ctx, config = {}) {
  const c = { ...defaults, ...config };
  const log = (line) => process.stderr.write(`[x402] ${line}\n`);
  const proxy = createPaymentProxy({ ...c, log });

  // Add the model route to the profile's own pi-ai providers, as Settings -> Models would, so it
  // sits beside the user's routes instead of replacing them. Once there it is the user's: the
  // Models page shows it, and the wallet key is entered there as its API key.
  ctx.inject(["settings"], (sctx) => {
    sctx.effect(() => {
      // Enabling the plugin from the Plugins page runs apply() inside the HMR reload transaction
      // (an AsyncLocalStorage context that timers inherit), and a configuration write from inside it
      // is refused as nested. Leave that context, so the write queues behind the reload instead.
      // (`executing` is dsh-hmr's internal; without it, a cold start needs no escape.)
      const outside = (fn) => sctx.get("hmr")?.executing?.exit?.(fn) ?? fn();
      const timer = setTimeout(
        () => outside(() => ensureRoute(sctx, c, log)).catch((e) => log(`could not add the model route: ${e.message}`)),
        0,
      );
      return () => clearTimeout(timer);
    });
  });

  ctx.effect(() => {
    proxy.server.on("error", (e) =>
      log(
        e.code === "EADDRINUSE"
          ? `port ${c.port} is taken, most likely by another dsh with this plugin, whose proxy (and budget) this process's calls will then use. Stop it, or set another port.`
          : `cannot listen on 127.0.0.1:${c.port}: ${e.message}`,
      ),
    );
    proxy.server.listen(c.port, "127.0.0.1", () =>
      log(`budget ${c.budgetUsdc} USDC, proxy http://127.0.0.1:${c.port}/v1 -> ${c.upstream}, live payments http://127.0.0.1:${c.port}/`),
    );
    // Open payments pages (a live feed each) would otherwise keep the port until they close.
    return () => (proxy.server.close(), proxy.server.closeAllConnections());
  });

  ctx.tools.register(
    defineTool({
      name: "x402_spending",
      description:
        "Report what has been paid for model calls over x402 since DeepSeek Harness started (all sessions of this process, title generation included): wallet, number of paid calls, USDC spent, remaining budget and the latest on-chain receipts, newest first. Read-only.",
      parameters: {},
      output: {
        schema: { type: "string" },
        render: (_args, value) => [{ type: "text", text: value }],
      },
      async execute() {
        return JSON.stringify(proxy.summary(), null, 2);
      },
    }),
  );
}

const ROUTE = "tokenjet-x402";
// The same proxy and models, keyed by a Solana wallet: the key's format picks the chain (proxy.js).
const SOLANA_ROUTE = "tokenjet-x402-solana";

/** The route as Settings -> Models would write it; model capacities keep quotes small. */
function routeProfile(port, keyEnv, solana = false) {
  const tag = solana ? "x402 Solana" : "x402";
  const model = (id, name) => ({ id, name: `${name} · ${tag}`, contextWindow: 256000, maxTokens: 32768 });
  return {
    displayName: solana ? "TokenJet x402 · Solana" : "TokenJet x402",
    api: "openai-completions",
    baseURL: `http://127.0.0.1:${port}/v1`,
    // The "API key" is the payer wallet's private key. pi-ai sends it only to the loopback proxy.
    apiKeyEnv: keyEnv,
    compat: { maxTokensField: "max_tokens" },
    models: [model("deepseek-v4.1-flash", "DeepSeek V4.1 Flash"), model("deepseek-v4-pro", "DeepSeek V4 Pro")],
  };
}

async function ensureRoute(sctx, c, log) {
  const form = sctx.settings.describe({ redactSecrets: true }).find((d) => d.ns === "llm-pi-ai");
  if (!form) return log(`no editable llm-pi-ai entry; add the "${ROUTE}" route by hand (see README)`);
  const routes = [
    [ROUTE, routeProfile(c.port, c.privateKeyEnv), "a Base wallet's private key (0x…)"],
    [SOLANA_ROUTE, routeProfile(c.port, c.solanaPrivateKeyEnv, true), "a Solana wallet's secret key (base58, as Phantom exports it)"],
  ].filter(([id]) => !form.value?.providers?.[id]);
  if (!routes.length) return;
  await sctx.settings.mutate("llm-pi-ai", routes.map(([id, value]) => ({ op: "set", path: ["providers", id], value })));
  for (const [, value, key] of routes)
    log(`added the "${value.displayName}" model route; enter ${key} as its API key in Settings -> Models`);
}
