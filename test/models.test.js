// Tests for the x402 model list: reading TokenJet's list, sizing each model, and adding the
// models to the provider routes. A fake TokenJet and a fake settings store; no network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTEXT_WINDOW, MAX_TOKENS, fetchModels, mergeModels, modelEntry } from "../models.js";
import { ensureRoute } from "../index.js";

// Prices as TokenJet lists them (USDC per million tokens).
const LISTING = {
  object: "list",
  data: [
    { id: "deepseek-v4.1-flash", object: "model", max_output_tokens: 384000, pricing: { input_per_million: 0.11976, output_per_million: 0.479042, currency: "USDC" } },
    { id: "deepseek-v4-pro", object: "model", max_output_tokens: 384000, pricing: { input_per_million: 0.538922, output_per_million: 1.616766, currency: "USDC" } },
    { id: "claude-opus-5-5", object: "model", max_output_tokens: 128000, pricing: { input_per_million: 0.790419, output_per_million: 3.952096, currency: "USDC" } },
    { id: "claude-fable-5", object: "model", max_output_tokens: 128000, pricing: { input_per_million: 1.976048, output_per_million: 9.88024, currency: "USDC" } },
    { id: "gpt-6-luna", object: "model", max_output_tokens: 65536, pricing: { input_per_million: 0.00524, output_per_million: 0.026198, currency: "USDC" } },
  ],
};

let listing = LISTING;
let status = 200;
let upstream, upstreamUrl, dir;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "x402-models-test-"));
  upstream = createServer((req, res) => {
    if (req.url !== "/x402/v1/models") return res.writeHead(404).end();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(typeof listing === "string" ? listing : JSON.stringify(listing));
  });
  await new Promise((ok) => upstream.listen(0, "127.0.0.1", ok));
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
});

after(async () => {
  upstream.close();
  upstream.closeAllConnections();
  await rm(dir, { recursive: true, force: true });
});

/** The quote TokenJet would make for a full context and a full answer, in USDC. */
const worstQuote = (entry, m) => ((entry.contextWindow - entry.maxTokens) * m.pricing.input_per_million + entry.maxTokens * m.pricing.output_per_million) / 1e6;

test("reads every listed model with its price and output cap", async () => {
  listing = LISTING;
  status = 200;
  const models = await fetchModels(upstreamUrl + "/");
  assert.deepEqual(models.map((m) => m.id), LISTING.data.map((m) => m.id));
  assert.deepEqual(models[3], { id: "claude-fable-5", maxOutputTokens: 128000, inputPerMillion: 1.976048, outputPerMillion: 9.88024 });
});

test("skips ids that are not plain model names, and duplicates", async () => {
  listing = { data: [{ id: "ok-1" }, { id: "ok-1" }, { id: "bad id" }, { id: "" }, { id: 7 }, { id: "x".repeat(200) }, null] };
  const models = await fetchModels(upstreamUrl);
  assert.deepEqual(models, [{ id: "ok-1", maxOutputTokens: null, inputPerMillion: null, outputPerMillion: null }]);
});

test("a price in another currency is not used to size the model", async () => {
  listing = { data: [{ id: "m", pricing: { input_per_million: 1, output_per_million: 1, currency: "CNY" } }] };
  const [m] = await fetchModels(upstreamUrl);
  assert.equal(m.inputPerMillion, null);
  assert.equal(m.outputPerMillion, null);
});

test("an unreadable or empty list is an error", async () => {
  status = 503;
  listing = LISTING;
  await assert.rejects(fetchModels(upstreamUrl), /HTTP 503/);
  status = 200;
  listing = "not json";
  await assert.rejects(fetchModels(upstreamUrl));
  listing = { data: [] };
  await assert.rejects(fetchModels(upstreamUrl), /no models/);
});

test("cheap models keep the full capacities, as in 0.1.0", () => {
  for (const id of ["deepseek-v4.1-flash", "deepseek-v4-pro"]) {
    const m = LISTING.data.find((d) => d.id === id);
    const e = modelEntry({ id, maxOutputTokens: m.max_output_tokens, inputPerMillion: m.pricing.input_per_million, outputPerMillion: m.pricing.output_per_million }, { tag: "x402", maxPerRequestUsdc: 0.5 });
    assert.equal(e.contextWindow, CONTEXT_WINDOW);
    assert.equal(e.maxTokens, MAX_TOKENS);
  }
  const flash = modelEntry({ id: "deepseek-v4.1-flash", maxOutputTokens: null, inputPerMillion: null, outputPerMillion: null }, { tag: "x402 Solana", maxPerRequestUsdc: 0.5 });
  assert.deepEqual(flash, { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash · x402 Solana", contextWindow: 256000, maxTokens: 32768 });
});

test("every listed model's worst-case quote stays within maxPerRequestUsdc", () => {
  for (const cap of [0.5, 0.2, 2]) {
    for (const m of LISTING.data) {
      const e = modelEntry({ id: m.id, maxOutputTokens: m.max_output_tokens, inputPerMillion: m.pricing.input_per_million, outputPerMillion: m.pricing.output_per_million }, { tag: "x402", maxPerRequestUsdc: cap });
      assert.ok(worstQuote(e, m) <= cap, `${m.id} at cap ${cap}: ${worstQuote(e, m)}`);
      assert.ok(e.maxTokens <= Math.min(MAX_TOKENS, m.max_output_tokens) && e.maxTokens >= 4096);
      assert.ok(e.contextWindow <= CONTEXT_WINDOW && e.contextWindow >= e.maxTokens);
    }
  }
  const fable = LISTING.data.find((d) => d.id === "claude-fable-5");
  const e = modelEntry({ id: fable.id, maxOutputTokens: 128000, inputPerMillion: 1.976048, outputPerMillion: 9.88024 }, { tag: "x402", maxPerRequestUsdc: 0.5 });
  assert.equal(e.name, "claude-fable-5 · x402");
  assert.ok(e.maxTokens < MAX_TOKENS && e.contextWindow < CONTEXT_WINDOW);
});

test("a model's own output cap below the plugin's is kept", () => {
  const e = modelEntry({ id: "small", maxOutputTokens: 2048, inputPerMillion: 0.1, outputPerMillion: 0.1 }, { tag: "x402", maxPerRequestUsdc: 0.5 });
  assert.equal(e.maxTokens, 2048);
});

test("merging keeps the user's entries and adds only models never offered", () => {
  const existing = [{ id: "deepseek-v4.1-flash", name: "Renamed by the user", contextWindow: 1000, maxTokens: 100 }];
  const wanted = ["deepseek-v4.1-flash", "deepseek-v4-pro", "claude-opus-5-5"].map((id) => ({ id }));
  const { models, added } = mergeModels(existing, wanted, new Set(["deepseek-v4.1-flash", "deepseek-v4-pro"]));
  assert.deepEqual(added.map((m) => m.id), ["claude-opus-5-5"]);
  assert.deepEqual(models, [existing[0], { id: "claude-opus-5-5" }]);
});

/** A settings store shaped like dsh's: describe() and mutate() on the llm-pi-ai namespace. */
function fakeSettings(providers = {}) {
  const state = { providers: structuredClone(providers) };
  const writes = [];
  return {
    state,
    writes,
    settings: {
      describe: () => [{ ns: "llm-pi-ai", value: structuredClone(state) }],
      mutate: async (ns, ops) => {
        assert.equal(ns, "llm-pi-ai");
        writes.push(ops);
        for (const { op, path, value } of ops) {
          assert.equal(op, "set");
          let at = state;
          for (const k of path.slice(0, -1)) at = at[k] ??= {};
          at[path.at(-1)] = structuredClone(value);
        }
      },
    },
  };
}

const config = (name) => ({
  port: 4402,
  upstream: upstreamUrl,
  privateKeyEnv: "TOKENJET_X402_PRIVATE_KEY",
  solanaPrivateKeyEnv: "TOKENJET_X402_SOLANA_PRIVATE_KEY",
  maxPerRequestUsdc: 0.5,
  ledgerPath: join(dir, name, "payments.jsonl"),
});

test("a first start adds both routes with every listed model", async () => {
  listing = LISTING;
  status = 200;
  const s = fakeSettings();
  const lines = [];
  await ensureRoute(s, config("fresh"), (l) => lines.push(l));
  for (const id of ["tokenjet-x402", "tokenjet-x402-solana"]) {
    assert.deepEqual(s.state.providers[id].models.map((m) => m.id), LISTING.data.map((m) => m.id));
    assert.equal(s.state.providers[id].baseURL, "http://127.0.0.1:4402/v1");
  }
  assert.equal(s.state.providers["tokenjet-x402-solana"].models[0].name, "DeepSeek V4.1 Flash · x402 Solana");
  assert.match(lines[0], /with 5 models/);
  // A second start finds nothing new and writes nothing.
  await ensureRoute(s, config("fresh"), () => {});
  assert.equal(s.writes.length, 1);
});

test("an existing 0.1.0 route gains the new models and keeps the rest, its key included", async () => {
  listing = LISTING;
  const old = {
    displayName: "TokenJet x402",
    apiKeyEnv: "TOKENJET_X402_PRIVATE_KEY",
    apiKey: "[redacted]",
    models: [
      { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash · x402", contextWindow: 256000, maxTokens: 32768 },
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro · x402", contextWindow: 256000, maxTokens: 32768 },
    ],
  };
  const s = fakeSettings({ "tokenjet-x402": old, "tokenjet-x402-solana": { ...old, displayName: "TokenJet x402 · Solana" } });
  const lines = [];
  await ensureRoute(s, config("upgrade"), (l) => lines.push(l));
  // Only the model lists are written, never the route itself (whose key describe() redacts).
  for (const op of s.writes[0]) assert.deepEqual(op.path.slice(-1), ["models"]);
  assert.equal(s.state.providers["tokenjet-x402"].apiKey, "[redacted]");
  assert.deepEqual(s.state.providers["tokenjet-x402"].models.slice(0, 2), old.models);
  assert.deepEqual(s.state.providers["tokenjet-x402"].models.map((m) => m.id).slice(2), ["claude-opus-5-5", "claude-fable-5", "gpt-6-luna"]);
  assert.match(lines[0], /added 3 models to "TokenJet x402"/);

  // The user removes a model; it stays removed. A model TokenJet adds later still shows up.
  s.state.providers["tokenjet-x402"].models = s.state.providers["tokenjet-x402"].models.filter((m) => m.id !== "claude-fable-5");
  listing = { data: [...LISTING.data, { id: "glm-5.4", max_output_tokens: 65536, pricing: { input_per_million: 0.479042, output_per_million: 1.676647, currency: "USDC" } }] };
  await ensureRoute(s, config("upgrade"), () => {});
  const ids = s.state.providers["tokenjet-x402"].models.map((m) => m.id);
  assert.ok(!ids.includes("claude-fable-5"));
  assert.equal(ids.at(-1), "glm-5.4");
  const offered = JSON.parse(await readFile(join(dir, "upgrade", "models-offered.json"), "utf8"));
  assert.ok(offered["tokenjet-x402"].includes("glm-5.4"));
});

test("without TokenJet's list a first start offers the two DeepSeek models, and nothing is recorded", async () => {
  status = 503;
  const s = fakeSettings();
  const lines = [];
  await ensureRoute(s, config("offline"), (l) => lines.push(l));
  assert.match(lines[0], /could not read TokenJet's x402 model list/);
  assert.deepEqual(s.state.providers["tokenjet-x402"].models.map((m) => m.id), ["deepseek-v4.1-flash", "deepseek-v4-pro"]);
  await assert.rejects(readFile(join(dir, "offline", "models-offered.json")));
  // Once the list is back, the next start adds the rest.
  status = 200;
  listing = LISTING;
  await ensureRoute(s, config("offline"), () => {});
  assert.equal(s.state.providers["tokenjet-x402"].models.length, LISTING.data.length);
});

test("a plugin turned off while the list loads writes nothing", async () => {
  status = 200;
  listing = LISTING;
  const s = fakeSettings();
  await ensureRoute(s, config("off"), () => {}, { live: false });
  assert.equal(s.writes.length, 0);
});
