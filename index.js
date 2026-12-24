// DeepSeek Harness plugin: pay for every model call with USDC over x402.
// Starts the local payment proxy (proxy.js) that the `tokenjet-x402` provider route points at,
// and gives the agent a read-only `x402_spending` tool.
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { createPaymentProxy } from "./proxy.js";
import { FALLBACK_MODELS, fetchModels, mergeModels, modelEntry, readOffered, writeOffered } from "./models.js";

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
      // Reading TokenJet's model list takes a moment; a plugin turned off meanwhile writes nothing.
      const run = { live: true };
      const timer = setTimeout(
        () => outside(() => ensureRoute(sctx, c, log, run)).catch((e) => log(`could not add the model route: ${e.message}`)),
        0,
      );
      return () => ((run.live = false), clearTimeout(timer));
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

/** The route as Settings -> Models would write it, offering the given models. */
function routeProfile(port, keyEnv, solana, models) {
  return {
    displayName: solana ? "TokenJet x402 · Solana" : "TokenJet x402",
    api: "openai-completions",
    baseURL: `http://127.0.0.1:${port}/v1`,
    // The "API key" is the payer wallet's private key. pi-ai sends it only to the loopback proxy.
    apiKeyEnv: keyEnv,
    compat: { maxTokensField: "max_tokens" },
    models,
  };
}

/**
 * Add the two routes if they are missing, offering every model TokenJet sells over x402. A route
 * that already exists is the user's: it only gains models TokenJet added since it last looked,
 * and nothing already in it changes. Exported for the tests.
 */
export async function ensureRoute(sctx, c, log, run = { live: true }) {
  let listed;
  try {
    listed = await fetchModels(c.upstream);
  } catch (e) {
    listed = FALLBACK_MODELS;
    log(`could not read TokenJet's x402 model list (${e.message}); offering DeepSeek V4.1 Flash and V4 Pro until the next start`);
  }
  if (!run.live) return;
  // Read the settings after the fetch, so a change made meanwhile on the Models page is kept.
  const form = sctx.settings.describe({ redactSecrets: true }).find((d) => d.ns === "llm-pi-ai");
  if (!form) return log(`no editable llm-pi-ai entry; add the "${ROUTE}" route by hand (see README)`);
  const routes = [
    [ROUTE, c.privateKeyEnv, false, "a Base wallet's private key (0x…)"],
    [SOLANA_ROUTE, c.solanaPrivateKeyEnv, true, "a Solana wallet's secret key (base58, as Phantom exports it)"],
  ];
  const offeredPath = join(dirname(c.ledgerPath), "models-offered.json");
  const ops = [];
  const lines = [];
  const offeredNow = {};
  for (const [id, keyEnv, solana, key] of routes) {
    const tag = solana ? "x402 Solana" : "x402";
    const models = listed.map((m) => modelEntry(m, { tag, maxPerRequestUsdc: c.maxPerRequestUsdc }));
    const existing = form.value?.providers?.[id];
    // Only what TokenJet actually listed counts as offered: the fallback list says nothing new.
    if (listed !== FALLBACK_MODELS) offeredNow[id] = models.map((m) => m.id);
    if (!existing) {
      const value = routeProfile(c.port, keyEnv, solana, models);
      ops.push({ op: "set", path: ["providers", id], value });
      lines.push(`added the "${value.displayName}" model route with ${models.length} models; enter ${key} as its API key in Settings -> Models`);
      continue;
    }
    const { models: merged, added } = mergeModels(existing.models, models, await readOffered(offeredPath, id));
    if (!added.length) continue;
    // Only the model list is written: the rest of the route, its key included, stays as it is.
    ops.push({ op: "set", path: ["providers", id, "models"], value: merged });
    lines.push(`added ${added.length} models to "${existing.displayName ?? id}": ${added.map((m) => m.id).join(", ")}`);
  }
  if (ops.length) {
    await sctx.settings.mutate("llm-pi-ai", ops);
    for (const line of lines) log(line);
  }
  if (Object.keys(offeredNow).length)
    await writeOffered(offeredPath, offeredNow).catch((e) => log(`could not record the offered models: ${e.message}`));
}
