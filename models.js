import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// The models the two x402 provider routes offer. TokenJet lists every model it sells over x402,
// with its USDC price per million tokens and its output cap, at GET /x402/v1/models. The plugin
// reads that list on each start, so a model TokenJet adds shows up without a new plugin release.
// Each model's capacities are sized from its price, so that one call's quote (the whole request
// priced as uncached input, plus the output cap) stays within maxPerRequestUsdc.

/** The capacities every model is held to, whatever it could do: they keep quotes small. */
export const CONTEXT_WINDOW = 256000;
export const MAX_TOKENS = 32768;
// Below these an agent cannot work, so an expensive model keeps them and may quote above the cap.
const MIN_CONTEXT_WINDOW = 32000;
const MIN_MAX_TOKENS = 4096;
// The share of maxPerRequestUsdc a full context and a full answer may each take. The rest is
// headroom: TokenJet estimates a request's tokens from its size, so the input part is approximate.
const INPUT_SHARE = 0.5;
const OUTPUT_SHARE = 0.4;

/** Display names for models whose id reads poorly; any other model shows its id. */
const NAMES = {
  "deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
  "deepseek-v4-pro": "DeepSeek V4 Pro",
};

/** What the routes offer when TokenJet's list cannot be read: the models of plugin 0.1.0. */
export const FALLBACK_MODELS = [
  { id: "deepseek-v4.1-flash", maxOutputTokens: null, inputPerMillion: null, outputPerMillion: null },
  { id: "deepseek-v4-pro", maxOutputTokens: null, inputPerMillion: null, outputPerMillion: null },
];

const positive = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

/**
 * Read TokenJet's x402 model list. Throws when it cannot be read or holds no usable model.
 * @returns {Promise<{ id: string, maxOutputTokens: number|null, inputPerMillion: number|null, outputPerMillion: number|null }[]>}
 */
export async function fetchModels(upstream, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const res = await fetchImpl(`${upstream.replace(/\/$/, "")}/x402/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`GET /x402/v1/models: HTTP ${res.status}`);
  const body = await res.json();
  const seen = new Set();
  const models = [];
  for (const m of Array.isArray(body?.data) ? body.data : []) {
    // An id goes into the provider's model list as is, so take only plain ids.
    if (typeof m?.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(m.id) || seen.has(m.id)) continue;
    // Prices are USDC per million tokens; a model priced in anything else cannot be sized.
    const usdcPriced = m.pricing?.currency == null || m.pricing.currency === "USDC";
    seen.add(m.id);
    models.push({
      id: m.id,
      maxOutputTokens: positive(m.max_output_tokens),
      inputPerMillion: usdcPriced ? positive(m.pricing?.input_per_million) : null,
      outputPerMillion: usdcPriced ? positive(m.pricing?.output_per_million) : null,
    });
  }
  if (!models.length) throw new Error("GET /x402/v1/models listed no models");
  return models;
}

const clamp = (v, lo, hi) => Math.max(Math.min(v, hi), Math.min(lo, hi));

/**
 * The provider-route entry for one model: its name, and capacities that keep its quote within
 * maxPerRequestUsdc. A model without a known price keeps the plugin's fixed capacities.
 */
export function modelEntry(m, { tag, maxPerRequestUsdc }) {
  const outputCap = Math.min(MAX_TOKENS, m.maxOutputTokens ?? MAX_TOKENS);
  const maxTokens = m.outputPerMillion
    ? Math.floor(clamp((maxPerRequestUsdc * OUTPUT_SHARE * 1e6) / m.outputPerMillion, MIN_MAX_TOKENS, outputCap))
    : outputCap;
  const contextWindow = m.inputPerMillion
    ? Math.floor(clamp((maxPerRequestUsdc * INPUT_SHARE * 1e6) / m.inputPerMillion, MIN_CONTEXT_WINDOW, CONTEXT_WINDOW))
    : CONTEXT_WINDOW;
  return { id: m.id, name: `${NAMES[m.id] ?? m.id} · ${tag}`, contextWindow: Math.max(contextWindow, maxTokens), maxTokens };
}

/**
 * The model list for a route that already exists: what it has, then each listed model it lacks
 * and was never offered before. Entries already there are the user's (the Models page edits them)
 * and are kept as they are; a model the user removed was offered before, so it stays removed.
 */
export function mergeModels(existing, wanted, offered = new Set()) {
  const have = new Set((existing ?? []).map((m) => m?.id));
  const added = wanted.filter((m) => !have.has(m.id) && !offered.has(m.id));
  return { models: [...(existing ?? []), ...added], added };
}

/**
 * The ids each route has offered, kept next to the ledger. Before this file existed the routes
 * offered the two DeepSeek models, so a route without a record counts those as offered.
 */
export async function readOffered(path, route) {
  let saved = {};
  try {
    saved = JSON.parse(await readFile(path, "utf8"));
  } catch {}
  const ids = Array.isArray(saved?.[route]) ? saved[route] : FALLBACK_MODELS.map((m) => m.id);
  return new Set(ids.filter((id) => typeof id === "string"));
}

export async function writeOffered(path, byRoute) {
  let saved = {};
  try {
    saved = JSON.parse(await readFile(path, "utf8"));
  } catch {}
  for (const [route, ids] of Object.entries(byRoute)) saved[route] = [...new Set([...(saved[route] ?? []), ...ids])];
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(saved, null, 2) + "\n", { mode: 0o600 });
}
