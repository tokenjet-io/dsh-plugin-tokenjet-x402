// Tests for the payment proxy against a fake TokenJet upstream. No network, no chain: the keys
// are generated per run and never funded, and the upstream answers without asking for payment
// unless a test makes it quote. Real payments are covered by the end-to-end runs in the README.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getBase58Decoder } from "@solana/kit";
import { createPaymentProxy, TOKENJET_PAY_TO } from "../proxy.js";

const evmKey = generatePrivateKey();
const evmAddress = privateKeyToAccount(evmKey).address;

// Phantom's export format: base58 of the 32-byte seed followed by the 32-byte public key.
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const seed = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
const solanaKey = getBase58Decoder().decode(Buffer.concat([seed, pub]));
const solanaAddress = getBase58Decoder().decode(pub);

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

/** What the fake upstream does next, and what it saw. */
let reply = () => ({ status: 500, body: "no reply set" });
const seen = [];
let upstream, upstreamUrl, dir;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "x402-proxy-test-"));
  upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const r = await reply(req);
    res.writeHead(r.status, r.headers ?? { "content-type": "application/json" });
    if (Array.isArray(r.body)) for (const part of r.body) res.write(part);
    else res.write(typeof r.body === "string" ? r.body : JSON.stringify(r.body));
    res.end();
  });
  await new Promise((ok) => upstream.listen(0, "127.0.0.1", ok));
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
});

after(async () => {
  upstream.close();
  upstream.closeAllConnections();
  await rm(dir, { recursive: true, force: true });
});

async function startProxy(over = {}) {
  const lines = [];
  const proxy = createPaymentProxy({
    upstream: upstreamUrl,
    rpcUrl: "http://127.0.0.1:1",
    solanaRpcUrl: "http://127.0.0.1:1",
    budgetUsdc: 1,
    maxPerRequestUsdc: 0.5,
    ledgerPath: join(dir, `ledger-${Math.random().toString(36).slice(2)}.jsonl`),
    log: (l) => lines.push(l),
    ...over,
  });
  await new Promise((ok) => proxy.server.listen(0, "127.0.0.1", ok));
  const port = proxy.server.address().port;
  return { proxy, port, lines, close: () => new Promise((ok) => (proxy.server.close(ok), proxy.server.closeAllConnections())) };
}

/** A raw HTTP request, so the Host header can be set. */
function call(port, { method = "POST", path = "/v1/chat/completions", key, body, host } = {}) {
  return new Promise((ok, no) => {
    const headers = { "content-type": "application/json" };
    if (key) headers.authorization = `Bearer ${key}`;
    if (host) headers.host = host;
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on("error", no);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

const chat = { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] };
const usage = { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } };

test("refuses a request without a wallet key, as a credential failure", async () => {
  const p = await startProxy();
  for (const key of [undefined, "sk-not-a-wallet", "0x1234"]) {
    const r = await call(p.port, { key, body: chat });
    assert.equal(r.status, 401);
    assert.equal(JSON.parse(r.text).error.code, "invalid_api_key");
  }
  assert.equal(seen.length, 0, "nothing reached the upstream");
  await p.close();
});

test("answers only to loopback host names", async () => {
  const p = await startProxy();
  const r = await call(p.port, { method: "GET", path: "/", host: "attacker.example:4402" });
  assert.equal(r.status, 403);
  const events = await call(p.port, { method: "GET", path: "/v1/models", host: "rebind.example" });
  assert.equal(events.status, 403);
  for (const host of [`127.0.0.1:${p.port}`, `localhost:${p.port}`]) {
    const page = await call(p.port, { method: "GET", path: "/", host });
    assert.equal(page.status, 200);
    assert.match(page.text, /x402/);
  }
  await p.close();
});

test("rejects a body that is not JSON", async () => {
  const p = await startProxy();
  const r = await call(p.port, { key: evmKey, body: "{not json" });
  assert.equal(r.status, 400);
  await p.close();
});

test("passes a Base call through and records its receipt", async () => {
  const p = await startProxy();
  seen.length = 0;
  const answer = { id: "c1", choices: [{ message: { role: "assistant", content: "hello" } }], usage };
  const receipt = { success: true, amount: "1000", transaction: "0xabc", payer: evmAddress, network: "eip155:8453" };
  reply = () => ({ status: 200, headers: { "content-type": "application/json", "payment-response": b64(receipt) }, body: answer });
  const r = await call(p.port, { key: evmKey, body: chat });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.text), answer);
  assert.equal(seen[0].url, "/x402/v1/chat/completions");
  assert.equal(seen[0].headers.authorization, undefined, "the wallet key is never forwarded");
  assert.ok(!JSON.stringify(seen[0]).includes(evmKey.slice(2)), "the wallet key appears nowhere upstream");
  assert.equal(seen[0].headers["x402-payer"], undefined, "Base calls do not name the payer");

  const s = p.proxy.summary();
  assert.equal(s.wallet, evmAddress);
  assert.equal(s.calls, 1);
  assert.equal(s.spentUsdc, 0.001);
  assert.equal(s.remainingUsdc, 0.999);
  assert.equal(s.recent[0].tx, "https://basescan.org/tx/0xabc");

  await p.close();
});

test("writes the ledger privately", async (t) => {
  const ledgerPath = join(dir, "private", "payments.jsonl");
  const p = await startProxy({ ledgerPath });
  t.after(p.close);
  const receipt = { success: true, amount: "1000", transaction: "0xdef", payer: evmAddress };
  reply = () => ({ status: 200, headers: { "content-type": "application/json", "payment-response": b64(receipt) }, body: { usage } });
  await call(p.port, { key: evmKey, body: chat });
  // The proxy answers first and appends to the ledger after.
  let text = "";
  for (let i = 0; i < 100 && !text; i++) text = await readFile(ledgerPath, "utf8").catch(() => new Promise((ok) => setTimeout(() => ok(""), 10)));
  const line = JSON.parse(text.trim());
  assert.equal(line.tx, "0xdef");
  assert.equal(line.prompt_tokens, 12);
  assert.equal(line.cached_tokens, 8);
  assert.equal((await stat(ledgerPath)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, "private"))).mode & 0o777, 0o700);
});

test("streams a Solana call through unchanged, names the payer and reads the receipt comment", async () => {
  const p = await startProxy();
  seen.length = 0;
  const receipt = { success: true, amount: "21895", transaction: "5abc", payer: solanaAddress, charged: "1000", credit: "20895" };
  const parts = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: "hel" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [], usage })}\n\n`,
    `: x402-payment-response ${b64(receipt)}\n\n`,
    "data: [DONE]\n\n",
  ];
  reply = () => ({ status: 200, headers: { "content-type": "text/event-stream" }, body: parts });
  const r = await call(p.port, { key: solanaKey, body: { ...chat, stream: true } });
  assert.equal(r.status, 200);
  assert.equal(r.text, parts.join(""), "the stream is passed through byte for byte");
  assert.equal(seen[0].headers["x402-payer"], solanaAddress);

  const s = p.proxy.summary();
  assert.equal(s.wallet, solanaAddress);
  assert.equal(s.spentUsdc, 0.021895, "spending counts what left the wallet");
  assert.equal(s.usedUsdc, 0.001);
  assert.equal(s.creditUsdc, 0.020895);
  assert.equal(s.recent[0].tx, "https://solscan.io/tx/5abc");
  await p.close();
});

test("stops at the budget without calling the upstream", async () => {
  const p = await startProxy({ budgetUsdc: 0.001 });
  const receipt = { success: true, amount: "1000", transaction: "0x1", payer: evmAddress };
  reply = () => ({ status: 200, headers: { "content-type": "application/json", "payment-response": b64(receipt) }, body: { usage } });
  assert.equal((await call(p.port, { key: evmKey, body: chat })).status, 200);
  seen.length = 0;
  const r = await call(p.port, { key: evmKey, body: chat });
  assert.equal(r.status, 402);
  const err = JSON.parse(r.text).error;
  assert.equal(err.code, "insufficient_quota", "dsh stops instead of retrying");
  assert.match(err.message, /budget exhausted/);
  assert.equal(seen.length, 0);
  await p.close();
});

test("refuses to sign a quote above maxPerRequestUsdc", async () => {
  const p = await startProxy({ maxPerRequestUsdc: 0.5 });
  const accepts = [{
    scheme: "upto",
    network: "eip155:8453",
    amount: "900000",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    payTo: "0x000000000000000000000000000000000000dEaD",
    maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2", facilitatorAddress: "0x000000000000000000000000000000000000bEEF" },
  }];
  const quote = { x402Version: 2, error: "payment required", resource: { url: `${upstreamUrl}/x402/v1/chat/completions` }, accepts };
  reply = () => ({ status: 402, headers: { "content-type": "application/json", "payment-required": b64(quote) }, body: quote });
  seen.length = 0;
  const r = await call(p.port, { key: evmKey, body: chat });
  assert.equal(r.status, 402);
  const err = JSON.parse(r.text).error;
  assert.equal(err.code, "insufficient_quota");
  assert.match(err.message, /above maxPerRequestUsdc \(0\.5 USDC\)/);
  assert.match(err.message, /0\.900000 USDC/);
  assert.ok(seen.every((s) => !s.headers["payment-signature"]), "nothing was signed or sent");
  await p.close();
});

test("passes an upstream error through and charges nothing", async () => {
  const p = await startProxy();
  reply = () => ({ status: 400, body: { error: { message: "model not found" } } });
  const r = await call(p.port, { key: evmKey, body: { ...chat, model: "nope" } });
  assert.equal(r.status, 400);
  assert.match(r.text, /model not found/);
  assert.equal(p.proxy.summary().calls, 0);
  await p.close();
});

test("replays the payments feed to a new viewer", async () => {
  const p = await startProxy();
  const receipt = { success: true, amount: "1000", transaction: "0x2", payer: evmAddress };
  reply = () => ({ status: 200, headers: { "content-type": "application/json", "payment-response": b64(receipt) }, body: { usage } });
  await call(p.port, { key: evmKey, body: chat });
  const text = await new Promise((ok, no) => {
    const req = request({ host: "127.0.0.1", port: p.port, path: "/events" }, (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c;
        if (buf.includes("event: settled")) (req.destroy(), ok(buf));
      });
    });
    req.on("error", (e) => (e.code === "ECONNRESET" ? null : no(e)));
    req.end();
  });
  assert.match(text, /event: hello/);
  assert.match(text, /event: start/);
  assert.match(text, /"network":"Base"/);
  assert.match(text, /event: settled/);
  await p.close();
});

test("clears the payments page only from the page itself, and keeps the budget", async () => {
  const p = await startProxy();
  const receipt = { success: true, amount: "1000", transaction: "0x3", payer: evmAddress };
  reply = () => ({ status: 200, headers: { "content-type": "application/json", "payment-response": b64(receipt) }, body: { usage } });
  await call(p.port, { key: evmKey, body: chat });
  const reset = (origin) =>
    new Promise((ok, no) => {
      const headers = origin ? { origin } : {};
      const req = request({ host: "127.0.0.1", port: p.port, method: "POST", path: "/reset", headers }, (res) => (res.resume(), ok(res.statusCode)));
      req.on("error", no);
      req.end();
    });
  assert.equal(await reset(), 403);
  assert.equal(await reset("https://attacker.example"), 403);
  assert.equal(await reset(`http://127.0.0.1:${p.port}`), 204);
  const text = await new Promise((ok, no) => {
    const req = request({ host: "127.0.0.1", port: p.port, path: "/events" }, (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c;
        if (buf.includes("event: hello")) setTimeout(() => (req.destroy(), ok(buf)), 50);
      });
    });
    req.on("error", (e) => (e.code === "ECONNRESET" ? null : no(e)));
    req.end();
  });
  assert.match(text, /"shownFrom":\{"id":1,"calls":1,"spentUsdc":0\.001\}/);
  assert.doesNotMatch(text, /event: settled/);
  assert.equal(p.proxy.summary().calls, 1, "the budget still counts the call");
  await p.close();
});

// Exercise the actual x402 SDK with a throwaway signer, a local mint and a gateway-provided blockhash.
for (const mode of ["blockhash", "offline", "lost reply", "pending"]) {
  test(`Solana ${mode}: only reads are retried and payment errors are not quota errors`, async (t) => {
    const methods = [];
    const rpc = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { method, id } = JSON.parse(raw);
      methods.push(method);
      if (methods.length === 1 || mode === "offline") return req.socket.destroy();
      const mint = Buffer.alloc(82);
      mint[44] = 6;
      mint[45] = 1;
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: {
        data: [mint.toString("base64"), "base64"], executable: false, lamports: 1, rentEpoch: 0, space: 82,
        owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      } } }));
    });
    await new Promise((ok) => rpc.listen(0, "127.0.0.1", ok));
    const p = await startProxy({ solanaRpcUrl: `http://127.0.0.1:${rpc.address().port}` });
    t.after(async () => { rpc.close(); rpc.closeAllConnections(); await p.close(); });
    const quote = { x402Version: 2, error: "payment required", resource: { url: upstreamUrl + "/x402/v1/chat/completions" },
      accepts: [{ scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "1000",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: TOKENJET_PAY_TO[1],
        maxTimeoutSeconds: 60, extra: { feePayer: "CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5",
          recentBlockhash: solanaAddress, lastValidBlockHeight: "1234" } }] };
    let signed = 0;
    reply = (req) => {
      if (!req.headers["payment-signature"]) return { status: 402, headers: { "payment-required": b64(quote) }, body: quote };
      signed++;
      if (mode === "lost reply") { req.socket.destroy(); return { status: 503, body: {} }; }
      const error = mode === "pending" ? "Settlement failed: settlement_pending" : "Payment invalid: solana_blockhash_not_found";
      return { status: 402, headers: { "payment-required": b64(quote) }, body: { ...quote, error } };
    };
    const r = await call(p.port, { key: solanaKey, body: chat });
    assert.equal(r.status, 422, r.text);
    assert.equal(JSON.parse(r.text).error.code, mode === "offline" ? "x402_network_error" :
      mode === "blockhash" ? "x402_blockhash_not_found" : "x402_payment_unknown", r.text);
    assert.deepEqual(methods, ["getAccountInfo", "getAccountInfo"]);
    assert.equal(signed, mode === "offline" ? 0 : 1);
  });
}

test("an interrupted Solana stream keeps the prepayment receipt from the headers", async (t) => {
  const p = await startProxy();
  t.after(p.close);
  const receipt = { success: true, amount: "1000", transaction: "5header", payer: solanaAddress };
  reply = () => ({
    status: 200,
    headers: { "content-type": "text/event-stream", "payment-response": b64(receipt) },
    body: ["data: {}\n\n"],
  });
  await call(p.port, { key: solanaKey, body: { ...chat, stream: true } });
  assert.equal(p.proxy.summary().spentUsdc, 0.001);
  assert.equal(p.proxy.summary().recent[0].tx, "https://solscan.io/tx/5header");
});

// A fake Solana RPC that answers the mint lookup, so the real SDK signs with a throwaway key.
async function solanaRpc(t) {
  const rpc = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { id } = JSON.parse(raw);
    const mint = Buffer.alloc(82);
    mint[44] = 6;
    mint[45] = 1;
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: {
      data: [mint.toString("base64"), "base64"], executable: false, lamports: 1, rentEpoch: 0, space: 82,
      owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    } } }));
  });
  await new Promise((ok) => rpc.listen(0, "127.0.0.1", ok));
  t.after(() => (rpc.close(), rpc.closeAllConnections()));
  return `http://127.0.0.1:${rpc.address().port}`;
}

const solanaQuote = (amount, payTo = TOKENJET_PAY_TO[1]) => ({
  x402Version: 2, error: "payment required", resource: { url: upstreamUrl + "/x402/v1/chat/completions" },
  accepts: [{ scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: String(amount),
    asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo,
    maxTimeoutSeconds: 60, extra: { feePayer: "CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5",
      recentBlockhash: solanaAddress, lastValidBlockHeight: "1234" } }],
});
const quoted = (quote) => ({ status: 402, headers: { "payment-required": b64(quote) }, body: quote });

test("concurrent calls cannot together sign for more than the budget", async (t) => {
  const p = await startProxy({ budgetUsdc: 0.0015, solanaRpcUrl: await solanaRpc(t) });
  t.after(p.close);
  const quote = solanaQuote(1000);
  let signed = 0, releasePaid;
  const paidHeld = new Promise((ok) => (releasePaid = ok));
  reply = async (req) => {
    if (!req.headers["payment-signature"]) return quoted(quote);
    signed++;
    await paidHeld; // the first paid call is still in flight while the second one asks to pay
    const receipt = { success: true, amount: "1000", transaction: "5conc", payer: solanaAddress };
    return { status: 200, headers: { "content-type": "application/json", "payment-response": b64(receipt) }, body: { usage } };
  };
  const first = call(p.port, { key: solanaKey, body: chat });
  while (signed === 0) await new Promise((ok) => setTimeout(ok, 10));
  assert.equal(p.proxy.summary().inFlightUsdc, 0.001, "the first call's quote is reserved while it runs");
  const second = await call(p.port, { key: solanaKey, body: chat });
  assert.equal(second.status, 402, second.text);
  const err = JSON.parse(second.text).error;
  assert.equal(err.code, "insufficient_quota");
  assert.match(err.message, /may cost up to 0\.001000 USDC, more than the 0\.000500 USDC left/);
  releasePaid();
  assert.equal((await first).status, 200);
  assert.equal(signed, 1, "only one payment was signed");
  const s = p.proxy.summary();
  assert.equal(s.spentUsdc, 0.001);
  assert.equal(s.inFlightUsdc, undefined, "the reservation is replaced by the receipt");
  assert.equal(s.remainingUsdc, 0.0005);
});

test("a payment with an unknown outcome stays counted against the budget", async (t) => {
  const p = await startProxy({ budgetUsdc: 0.0015, solanaRpcUrl: await solanaRpc(t) });
  t.after(p.close);
  const quote = solanaQuote(1000);
  reply = (req) => {
    if (!req.headers["payment-signature"]) return quoted(quote);
    return { status: 402, headers: { "payment-required": b64(quote) }, body: { ...quote, error: "Settlement failed: settlement_pending" } };
  };
  const r = await call(p.port, { key: solanaKey, body: chat });
  assert.equal(JSON.parse(r.text).error.code, "x402_payment_unknown");
  let s = p.proxy.summary();
  assert.equal(s.unconfirmedUsdc, 0.001);
  assert.equal(s.remainingUsdc, 0.0005);
  seen.length = 0;
  const next = await call(p.port, { key: solanaKey, body: chat });
  assert.equal(next.status, 402);
  assert.match(JSON.parse(next.text).error.message, /more than the 0\.000500 USDC left/);
  assert.ok(seen.every((x) => !x.headers["payment-signature"]), "the next call was not signed");
});

test("a definite payment failure releases its reservation", async (t) => {
  const p = await startProxy({ budgetUsdc: 0.001, solanaRpcUrl: await solanaRpc(t) });
  t.after(p.close);
  const quote = solanaQuote(1000);
  let attempt = 0;
  reply = (req) => {
    if (!req.headers["payment-signature"]) return quoted(quote);
    if (++attempt === 1)
      return { status: 402, headers: { "payment-required": b64(quote) }, body: { ...quote, error: "Payment invalid: solana_blockhash_not_found" } };
    const receipt = { success: true, amount: "1000", transaction: "5again", payer: solanaAddress };
    return { status: 200, headers: { "content-type": "application/json", "payment-response": b64(receipt) }, body: { usage } };
  };
  const r = await call(p.port, { key: solanaKey, body: chat });
  assert.equal(JSON.parse(r.text).error.code, "x402_blockhash_not_found");
  assert.equal(p.proxy.summary().remainingUsdc, 0.001, "nothing left the wallet, so the whole budget is back");
  assert.equal((await call(p.port, { key: solanaKey, body: chat })).status, 200, "the retry may spend it");
  assert.equal(p.proxy.summary().remainingUsdc, 0);
});

test("refuses to pay a recipient outside allowedPayTo", async (t) => {
  for (const [key, quote] of [
    [solanaKey, solanaQuote(1000, "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU")],
    [evmKey, { x402Version: 2, error: "payment required", resource: { url: `${upstreamUrl}/x402/v1/chat/completions` }, accepts: [{
      scheme: "upto", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300,
      extra: { name: "USD Coin", version: "2", facilitatorAddress: "0x000000000000000000000000000000000000bEEF" } }] }],
  ]) {
    const p = await startProxy({ solanaRpcUrl: await solanaRpc(t) });
    reply = () => quoted(quote);
    seen.length = 0;
    const r = await call(p.port, { key, body: chat });
    assert.equal(r.status, 422, r.text);
    const err = JSON.parse(r.text).error;
    assert.equal(err.code, "x402_payee_not_allowed");
    assert.ok(err.message.includes(quote.accepts[0].payTo));
    assert.ok(seen.every((x) => !x.headers["payment-signature"]), "nothing was signed or sent");
    assert.equal(p.proxy.summary().remainingUsdc, 1);
    await p.close();
  }
});

test("allowedPayTo: Solana addresses match exactly, Base addresses without case", async (t) => {
  const rpcUrl = await solanaRpc(t);
  const other = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const receipt = { success: true, amount: "1000", transaction: "5ok", payer: solanaAddress };
  const paid = (quote) => (req) => req.headers["payment-signature"]
    ? { status: 200, headers: { "content-type": "application/json", "payment-response": b64(receipt) }, body: { usage } }
    : quoted(quote);

  let p = await startProxy({ allowedPayTo: [other.toUpperCase()], solanaRpcUrl: rpcUrl });
  reply = paid(solanaQuote(1000, other));
  assert.equal(JSON.parse((await call(p.port, { key: solanaKey, body: chat })).text).error.code, "x402_payee_not_allowed");
  await p.close();

  p = await startProxy({ allowedPayTo: [other], solanaRpcUrl: rpcUrl });
  assert.equal((await call(p.port, { key: solanaKey, body: chat })).status, 200, "an added recipient is paid");
  await p.close();

  // TokenJet's Base address quoted in checksum case passes the recipient check (signing then needs
  // the Base RPC, which this test does not have).
  p = await startProxy();
  reply = () => quoted({ x402Version: 2, error: "payment required", resource: { url: `${upstreamUrl}/x402/v1/chat/completions` }, accepts: [{
    scheme: "upto", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    payTo: "0x50Bd604C433c394E5e95F267Df8c4cA7fE760420", maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2", facilitatorAddress: "0x000000000000000000000000000000000000bEEF" } }] });
  const r = await call(p.port, { key: evmKey, body: chat });
  assert.notEqual(JSON.parse(r.text).error.code, "x402_payee_not_allowed", r.text);
  assert.equal(p.proxy.summary().remainingUsdc, 1, "the failed signing released its reservation");
  await p.close();
});
