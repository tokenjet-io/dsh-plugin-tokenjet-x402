// A local OpenAI-compatible endpoint that pays for every model call over x402.
// DeepSeek Harness sends ordinary chat completions here; the proxy forwards them to
// TokenJet's /x402/v1/chat/completions, signs the 402 quote with a local wallet, streams the
// answer back unchanged and records each settlement receipt. The key decides the chain:
// - 0x and 64 hex digits: a Base wallet, scheme upto (pays what the call used, after it ran).
// - a base58 64-byte secret key (Phantom's export format): a Solana wallet, scheme exact. TokenJet
//   charges the call's maximum before the model runs and keeps the unused part as credit for the
//   wallet; the proxy names the wallet in X402-Payer so each quote is the maximum less that credit.
import { createServer } from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from "@x402/fetch";
import { toClientEvmSigner } from "@x402/evm";
import { UptoEvmScheme } from "@x402/evm/upto/client";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { createKeyPairSignerFromBytes, getBase58Encoder } from "@solana/kit";
import { createPublicClient, http, formatUnits, erc20Abi } from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

const NETWORK = "eip155:8453";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const EXPLORER = "https://basescan.org/tx/";
const SOLANA = {
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  rpcUrl: "https://api.mainnet-beta.solana.com",
  explorer: "https://solscan.io/tx/",
};
// TokenJet's own receiving addresses. A quote that asks to pay anyone else is refused.
export const TOKENJET_PAY_TO = [
  "0x50bd604c433c394e5e95f267df8c4ca7fe760420", // Base
  "yuru1ARL4bcmSFpufUCdCrF4joamZRui9CawdgE4ZCW", // Solana
];
// EVM addresses compare without case; Solana addresses are case-sensitive base58.
const sameAddress = (a, b) => (/^0x/i.test(a) ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);
const toAtomic = (n) => Math.round(Number(n) * 1e6);
const isEvmKey = (k) => /^0x[0-9a-fA-F]{64}$/.test(k);
const isSolanaKey = (k) => /^[1-9A-HJ-NP-Za-km-z]{86,90}$/.test(k);
const usdc = (atomic) => Number(formatUnits(BigInt(atomic ?? 0), 6));
const DASHBOARD = new URL("./dashboard.html", import.meta.url);
// ExactSvmScheme reads the mint and (for older gateways) the blockhash before signing.
// This local signer never submits a transaction. Never retry the paid HTTP request.
class SolanaPayment extends ExactSvmScheme {
  async createPaymentPayload(...args) {
    try {
      return await super.createPaymentPayload(...args);
    } catch (error) {
      if (!/fetch failed|ECONNRESET|ETIMEDOUT/i.test(error.message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
      return super.createPaymentPayload(...args);
    }
  }
}
// The proxy listens on loopback only. A web page that rebinds its own domain to 127.0.0.1 still
// sends its domain in Host, so anything but a loopback name is refused.
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

/**
 * @param {{ upstream: string, rpcUrl?: string, budgetUsdc: number,
 *   maxPerRequestUsdc: number, ledgerPath: string, log: (line: string) => void }} opts
 * The payer key arrives with each request as its bearer credential: dsh's pi-ai route sends the
 * key the user saved for "TokenJet x402" (or "TokenJet x402 · Solana") in Settings -> Models.
 * It goes no further than this loopback proxy, which only uses it to sign. Each call pays from
 * the wallet it carries, so a second dsh reaching this proxy pays from its own wallet.
 */
export function createPaymentProxy(opts) {
  const chain = createPublicClient({ chain: base, transport: http(opts.rpcUrl) });
  // Solana settings; the defaults are mainnet USDC. A test chain can be configured instead.
  const sol = {
    network: opts.solanaNetwork ?? SOLANA.network,
    usdc: opts.solanaAsset ?? SOLANA.usdc,
    rpcUrl: opts.solanaRpcUrl ?? SOLANA.rpcUrl,
    explorer: opts.solanaExplorer ?? SOLANA.explorer,
  };
  // Live feed for the payments page (GET /): every event is kept and replayed to a new viewer.
  /** @type {Set<import("node:http").ServerResponse>} */
  const viewers = new Set();
  /** @type {{ type: string, data: any }[]} */
  const events = [];
  const emit = (type, data) => {
    events.push({ type, data });
    if (events.length > 2000) events.splice(0, events.length - 2000);
    for (const v of viewers) v.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  let callSeq = 0;
  // Where the page was last cleared (POST /reset): it shows calls and spending after this point.
  // Budget, ledger and x402_spending still count everything since dsh started.
  let shownFrom = { id: 0, calls: 0, spentUsdc: 0 };
  // The call being paid, so the 402 quote seen inside @x402/fetch is attributed to it.
  const current = new AsyncLocalStorage();
  const watchQuote = async (input, init) => {
    const call = current.getStore();
    const headers = new Headers(init?.headers ?? input.headers);
    if (call && (headers.has("payment-signature") || headers.has("x-payment"))) {
      if (call.submitted) throw Error("Duplicate payment submission blocked");
      call.submitted = true;
    }
    return fetch(input, { ...init, redirect: "error" }).then((r) => {
      if (call && r.status === 402) {
        try {
          const accepts = JSON.parse(Buffer.from(r.headers.get("payment-required") ?? "", "base64").toString()).accepts ?? [];
          const amount = (accepts.find((a) => a.network === call.network) ?? accepts[0])?.amount;
          if (amount) emit("quote", { id: call.id, maxUsdc: usdc(amount) });
        } catch {}
      }
      return r;
    });
  };
  // Budget accounting in atomic USDC (6 decimals). A payment is reserved at its quoted amount
  // before it is signed, so concurrent calls cannot together sign for more than the budget.
  // Settled calls count what the receipt says; a payment whose outcome is unknown stays counted
  // at its reserved amount; only a definite failure releases the reservation.
  const budgetAtomic = toAtomic(opts.budgetUsdc);
  /** @type {Map<number, number>} call id -> reserved atomic amount, for calls in flight */
  const reserved = new Map();
  /** @type {Map<number, number>} call id -> atomic amount kept counted because the outcome is unknown */
  const unconfirmed = new Map();
  const sum = (m) => [...m.values()].reduce((s, a) => s + a, 0);
  const committed = () => toAtomic(spent()) + sum(reserved) + sum(unconfirmed);
  const allowedPayTo = opts.allowedPayTo ?? TOKENJET_PAY_TO;
  // Drops any quote whose recipient is not allowed. With none left, the SDK refuses to sign.
  const payToPolicy = (_version, reqs) => {
    const ok = reqs.filter((r) => allowedPayTo.some((a) => sameAddress(a, r.payTo)));
    const call = current.getStore();
    if (call && !ok.length) call.refusedPayTo = reqs.map((r) => r.payTo).join(", ");
    return ok;
  };
  // Runs after a quote is chosen and before it is signed. No await between the check and the
  // reservation, so two calls cannot both pass on the same remaining budget.
  const reserve = async ({ selectedRequirements: r }) => {
    const call = current.getStore();
    if (!call) return { abort: true, reason: "payment outside a proxied call" };
    if (reserved.has(call.id)) return { abort: true, reason: "Duplicate payment submission blocked" };
    const amount = Number(r.amount ?? r.maxAmountRequired ?? NaN);
    if (!Number.isSafeInteger(amount) || amount < 0) return { abort: true, reason: "quote without a valid amount" };
    if (committed() + amount > budgetAtomic) {
      call.overBudget = amount;
      return { abort: true, reason: "x402 budget" };
    }
    reserved.set(call.id, amount);
  };
  const payClient = (schemes, controls) =>
    wrapFetchWithPayment(watchQuote, x402Client.fromConfig({ schemes, spendControls: controls, policies: [payToPolicy] }).onBeforePaymentCreation(reserve));
  // A definite failure: nothing left the wallet for this call.
  const release = (call) => reserved.delete(call.id);
  // The outcome is not known: keep the reserved amount counted against the budget.
  const hold = (call) => {
    const amount = reserved.get(call.id);
    if (amount == null) return;
    reserved.delete(call.id);
    unconfirmed.set(call.id, amount);
  };
  /** @type {Map<string, { account: { address: string }, solana: boolean, network: string, chainName: string, explorer: string, pay: typeof fetch }>} */
  const wallets = new Map();
  let lastWallet = null;
  // Refuse to sign any single authorization above this, whatever the server quotes.
  const spendControls = { maxAmountPerPayment: opts.maxPerRequestUsdc };
  const walletFor = async (key) => {
    let w = wallets.get(key);
    if (!w && isSolanaKey(key)) {
      const signer = await createKeyPairSignerFromBytes(getBase58Encoder().encode(key));
      w = {
        account: { address: signer.address },
        solana: true,
        network: sol.network,
        chainName: "Solana",
        explorer: sol.explorer,
        pay: payClient(
          [{ network: sol.network, client: new SolanaPayment(signer, { rpcUrl: sol.rpcUrl }) }],
          // The SDK pays only in assets it knows (USDC); a configured test token is allowed under the same cap.
          sol.usdc === SOLANA.usdc
            ? spendControls
            : { ...spendControls, allowedAssets: [{ network: sol.network, asset: sol.usdc, maxAmountPerPayment: String(Math.round(opts.maxPerRequestUsdc * 1e6)) }] },
        ),
      };
      wallets.set(key, w);
    } else if (!w) {
      const account = privateKeyToAccount(key);
      w = {
        account,
        solana: false,
        network: NETWORK,
        chainName: "Base",
        explorer: EXPLORER,
        pay: payClient([{ network: NETWORK, client: new UptoEvmScheme(toClientEvmSigner(account, chain)) }], spendControls),
      };
      wallets.set(key, w);
    }
    return (lastWallet = w);
  };
  const solanaBalance = async (owner) => {
    const res = await fetch(sol.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [owner, { mint: sol.usdc }, { encoding: "jsonParsed" }] }),
    });
    const accounts = (await res.json()).result?.value ?? [];
    return accounts.reduce((s, a) => s + Number(a.account.data.parsed.info.tokenAmount.uiAmountString ?? 0), 0);
  };
  const balanceOf = async (address) =>
    /^0x/.test(address)
      ? usdc(await chain.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [address] }))
      : solanaBalance(address);
  const upstream = opts.upstream.replace(/\/$/, "");
  /** @type {any[]} */
  const payments = [];
  const spent = () => payments.reduce((s, p) => s + p.usdc, 0);


  const reportBalance = (address) =>
    balanceOf(address).then((b) => emit("balance", { wallet: address, usdc: b }), () => {});

  // A call that reached the upstream and got an answer. With a receipt, the receipt's amount
  // replaces the reservation; without one, whether it settled is unknown, so the reservation stays.
  async function record(entry, call) {
    if (call) (entry.tx || entry.usdc > 0 ? release : hold)(call);
    payments.push(entry);
    const total = spent();
    emit(entry.usdc > 0 || entry.tx ? "settled" : "failed", {
      ...entry,
      ...(entry.tx ? {} : { uncertain: true, message: "Missing settlement receipt. 未收到结算回执，请核对钱包交易记录。" }),
      spentUsdc: total,
      calls: payments.length,
    });
    if (entry.payer) reportBalance(entry.payer);
    opts.log(
      `#${payments.length} ${entry.model}  ${entry.usdc.toFixed(6)} USDC  ` +
        `in ${entry.prompt_tokens ?? "?"} / out ${entry.completion_tokens ?? "?"} tok  ${(entry.ms / 1000).toFixed(1)}s  ` +
        `${entry.tx ? entry.explorer + entry.tx : "(no receipt)"}  total ${total.toFixed(6)} USDC` +
        (entry.charged != null ? `  (used ${usdc(entry.charged).toFixed(6)}, credit ${usdc(entry.credit).toFixed(6)})` : ""),
    );
    try {
      // Private to the user: it lists every payment and the wallet that made it.
      await mkdir(dirname(opts.ledgerPath), { recursive: true, mode: 0o700 });
      await appendFile(opts.ledgerPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
    } catch (e) {
      opts.log(`cannot write ledger ${opts.ledgerPath}: ${e.message}`);
    }
  }

  function fail(res, status, message, code = "x402_error") {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message, type: code, code } }));
  }

  async function chat(req, res) {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim() ?? "";
    // pi-ai treats 401 as a credential failure and does not retry it.
    if (!isEvmKey(bearer) && !isSolanaKey(bearer))
      return fail(
        res,
        401,
        "No payer wallet key. Enter the private key of a Base wallet (0x and 64 hex digits) or a Solana wallet " +
          "(base58, as Phantom exports it) holding USDC as the API key of " +
          "\"TokenJet x402\" or \"TokenJet x402 · Solana\" in Settings -> Models (or set TOKENJET_X402_PRIVATE_KEY or " +
          "TOKENJET_X402_SOLANA_PRIVATE_KEY). It stays on this computer.",
        "invalid_api_key",
      );
    const wallet = await walletFor(bearer);
    const { account, pay } = wallet;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    let body;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return fail(res, 400, "request body is not JSON", "invalid_request_error");
    }
    // pi-ai classifies `insufficient_quota` as a non-retryable QUOTA failure, so the agent stops.
    if (committed() >= budgetAtomic) {
      const message = `x402 budget exhausted: spent ${spent().toFixed(6)} of ${opts.budgetUsdc} USDC` +
        (sum(reserved) + sum(unconfirmed) ? `, ${usdc(sum(reserved) + sum(unconfirmed)).toFixed(6)} more in flight or unconfirmed` : "");
      emit("failed", { id: ++callSeq, time: new Date().toISOString(), model: body.model, message, ms: 0 });
      return fail(res, 402, message, "insufficient_quota");
    }

    const t0 = performance.now();
    const id = ++callSeq;
    emit("start", { id, time: new Date().toISOString(), model: body.model, bytes: raw.length, wallet: account.address, network: wallet.chainName });
    const failed = (message, uncertain = false) => emit("failed", { id, model: body.model, message, uncertain, ms: performance.now() - t0 });
    const call = { id, network: wallet.network, submitted: false };
    try {
      return await paidCall({ res, body, raw, wallet, id, t0, failed, call });
    } finally {
      // Any path that did not settle or release explicitly leaves the payment counted.
      hold(call);
    }
  }

  async function paidCall({ res, body, raw, wallet, id, t0, failed, call }) {
    const { account, pay } = wallet;
    // Use a non-retryable response. A lost reply does not establish whether payment settled.
    const paymentError = (code, message, uncertain = false) => {
      if (!uncertain) release(call);
      failed(message, uncertain);
      return fail(res, 422, message, code);
    };
    const unknownPayment = () => paymentError("x402_payment_unknown",
      "Payment status unknown. Check wallet activity before retrying. 支付结果待确认，请先核对钱包交易记录。", true);
    let up;
    try {
      up = await current.run(call, () => pay(`${upstream}/x402/v1/chat/completions`, {
        method: "POST",
        // Solana: name the wallet so the quote is the maximum less its TokenJet credit.
        headers: { "content-type": "application/json", ...(wallet.solana ? { "x402-payer": account.address } : {}) },
        body: raw,
      }));
    } catch (e) {
      if (call.submitted) return unknownPayment();
      // Nothing was sent with a signature: whatever was reserved is free again.
      release(call);
      if (call.overBudget != null) {
        const message =
          `x402 budget: this call may cost up to ${usdc(call.overBudget).toFixed(6)} USDC, more than the ` +
          `${usdc(Math.max(0, budgetAtomic - committed())).toFixed(6)} USDC left of ${opts.budgetUsdc} USDC; it was not signed, nothing was charged.`;
        opts.log(message);
        failed(message);
        return fail(res, 402, message, "insufficient_quota");
      }
      if (call.refusedPayTo != null) {
        const message =
          `x402 quote asks to pay ${call.refusedPayTo}, which is not an allowed recipient; it was not signed, nothing was charged. ` +
          `Check the upstream setting, or add the address to allowedPayTo if you trust it.`;
        opts.log(message);
        return paymentError("x402_payee_not_allowed", message);
      }
      // The quote is above maxPerRequestUsdc: say how far, from an unpaid request for the same body.
      if (/maxAmountPerPayment/.test(e.message)) {
        let quote = "";
        try {
          const probe = await fetch(`${upstream}/x402/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", ...(wallet.solana ? { "x402-payer": account.address } : {}) },
            body: raw,
          });
          const accepts = JSON.parse(Buffer.from(probe.headers.get("payment-required") ?? "", "base64").toString()).accepts ?? [];
          const amount = (accepts.find((a) => a.network === wallet.network) ?? accepts[0])?.amount;
          if (amount) quote = ` of ${usdc(amount).toFixed(6)} USDC`;
        } catch {}
        const message =
          `x402 quote${quote} for this call is above maxPerRequestUsdc (${opts.maxPerRequestUsdc} USDC), so it was not signed; nothing was charged. ` +
          `Raise maxPerRequestUsdc in the plugin settings, or start a new session to shrink the context.`;
        opts.log(message);
        failed(message);
        return fail(res, 402, message, "insufficient_quota");
      }
      if (/fetch failed|ECONNRESET|ETIMEDOUT|timeout/i.test(e.message))
        return paymentError("x402_network_error", "Network request failed before payment. Check gateway and RPC connectivity. 未提交付款，请检查网关和 RPC 连接。");
      return paymentError("x402_payment_error", `Payment preparation failed: ${e.message}`);
    }
    const entry = {
      id,
      time: new Date().toISOString(),
      network: wallet.chainName,
      explorer: wallet.explorer,
      model: body.model,
      stream: body.stream === true,
      bytes: raw.length,
      status: up.status,
    };
    if (up.status === 402) {
      let reason = "payment refused", quote;
      try {
        const j = JSON.parse(await up.text());
        reason = String(j.error?.message ?? j.error ?? reason).replace(/^Payment invalid: /, "");
        quote = (j.accepts?.find((a) => a.network === wallet.network) ?? j.accepts?.[0])?.amount;
      } catch {}
      if (/settlement_pending|facilitator_unavailable/i.test(reason) || (call.submitted && reason === "payment refused")) return unknownPayment();
      if (/solana_blockhash_not_found|BlockhashNotFound/i.test(reason))
        return paymentError("x402_blockhash_not_found", "Solana could not verify the blockhash. Request a fresh quote. 区块哈希验证失败，未扣款，请重新请求报价。");
      if (!/insufficient_funds|insufficient_balance/i.test(reason))
        return paymentError("x402_payment_refused", `Payment refused. 支付验证失败（${reason}）。`);
      let bal = "?";
      try {
        const b = await balanceOf(account.address);
        bal = b.toFixed(6);
        emit("balance", { wallet: account.address, usdc: b });
      } catch {}
      const message =
        `x402 payment refused (${reason}), nothing was charged. Wallet ${account.address} holds ${bal} USDC on ${wallet.chainName}` +
        (quote ? `; this call needs up to ${usdc(quote).toFixed(6)} USDC.` : ".");
      opts.log(message);
      release(call);
      failed(message);
      return fail(res, 422, message, "x402_insufficient_funds");
    }
    if (!up.ok) {
      if (call.submitted) {
        const message = await up.json().then((j) => j?.error?.message, () => null);
        if (typeof message === "string" && message.includes("kept as credit"))
          return paymentError("x402_wallet_credit", message, true);
        if (typeof message === "string" && message.includes("You were not charged"))
          return paymentError("x402_upstream_error", message);
        return unknownPayment();
      }
      release(call);
      const text = await up.text();
      opts.log(`${body.model} HTTP ${up.status}: ${text.slice(0, 300)}`);
      failed(`HTTP ${up.status}: ${text.slice(0, 200)}`);
      res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" });
      return res.end(text);
    }

    emit("paid", { id });
    const header = up.headers.get("payment-response");
    let receipt = null;
    if (header) {
      try { receipt = decodePaymentResponseHeader(header); } catch {}
    }
    if (!(up.headers.get("content-type") ?? "").includes("text/event-stream")) {
      let text;
      try { text = await up.text(); } catch { return unknownPayment(); }
      let usage;
      try {
        usage = JSON.parse(text).usage;
      } catch {}
      res.writeHead(up.status, { "content-type": "application/json" });
      res.end(text);
      return record({ ...entry, ...receiptFields(receipt), ...usageFields(usage), ms: performance.now() - t0 }, call);
    }

    // Stream through untouched; the receipt arrives as an SSE comment before `data: [DONE]`,
    // which SSE parsers ignore.
    res.writeHead(up.status, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const decoder = new TextDecoder();
    // A Solana prepayment is already in the headers if the final SSE comment never arrives.
    let pending = "", usage;
    const scan = (line) => {
      if (line.startsWith(": x402-payment-response "))
        receipt = JSON.parse(Buffer.from(line.slice(24).trim(), "base64").toString());
      else if (line.startsWith("data: {")) {
        try {
          const u = JSON.parse(line.slice(6)).usage;
          if (u) usage = u;
        } catch {}
      }
    };
    try {
      for await (const part of up.body) {
        res.write(part);
        pending += decoder.decode(part, { stream: true });
        let i;
        while ((i = pending.indexOf("\n")) >= 0) {
          scan(pending.slice(0, i).trim());
          pending = pending.slice(i + 1);
        }
      }
      scan(pending.trim());
    } catch (e) {
      opts.log(`${body.model} stream broke: ${e.message}`);
    }
    res.end();
    await record({ ...entry, ...receiptFields(receipt), ...usageFields(usage), ms: performance.now() - t0 }, call);
  }

  const hello = () => ({
    network: lastWallet?.chainName ?? "Base",
    explorer: lastWallet?.explorer ?? EXPLORER,
    budgetUsdc: opts.budgetUsdc,
    upstream,
    shownFrom,
  });

  const server = createServer(async (req, res) => {
    try {
      if (!LOOPBACK_HOST.test(req.headers.host ?? "")) return fail(res, 403, "the x402 proxy only answers on 127.0.0.1", "forbidden");
      const path = new URL(req.url ?? "/", "http://localhost").pathname.replace(/\/$/, "");
      if (req.method === "POST" && path === "/v1/chat/completions") return await chat(req, res);
      if (req.method === "GET" && path === "") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(await readFile(DASHBOARD));
      }
      if (req.method === "GET" && path === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(`event: hello\ndata: ${JSON.stringify(hello())}\n\n`);
        for (const { type, data } of events) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        viewers.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 15000);
        req.on("close", () => (clearInterval(ping), viewers.delete(res)));
        if (lastWallet) reportBalance(lastWallet.account.address);
        return;
      }
      if (req.method === "POST" && path === "/reset") {
        // Only the page itself may clear it: a form on another site posts with its own Origin.
        if (req.headers.origin !== `http://${req.headers.host}`) return fail(res, 403, "reset only from the payments page", "forbidden");
        shownFrom = { id: callSeq, calls: payments.length, spentUsdc: spent() };
        events.length = 0;
        for (const v of viewers) v.write(`event: hello\ndata: ${JSON.stringify(hello())}\n\n`);
        if (lastWallet) reportBalance(lastWallet.account.address);
        res.writeHead(204);
        return res.end();
      }
      if (req.method === "GET" && path === "/v1/models") {
        const r = await fetch(`${upstream}/x402/v1/models`);
        res.writeHead(r.status, { "content-type": "application/json" });
        return res.end(await r.text());
      }
      fail(res, 404, `not served by the x402 proxy: ${req.method} ${path}`, "not_found");
    } catch (e) {
      opts.log(`proxy error: ${e.stack ?? e}`);
      if (!res.headersSent) fail(res, 502, `x402 proxy error: ${e.message}`, "server_error");
      else res.end();
    }
  });

  return {
    server,
    balanceOf,
    summary: () => ({
      wallet: lastWallet?.account.address ?? null,
      calls: payments.length,
      spentUsdc: Number(spent().toFixed(6)),
      budgetUsdc: opts.budgetUsdc,
      // In flight: reserved for calls being paid. Unconfirmed: payments whose outcome is unknown,
      // still counted against the budget. Check the wallet's activity for those.
      ...(reserved.size ? { inFlightUsdc: usdc(sum(reserved)) } : {}),
      ...(unconfirmed.size ? { unconfirmedUsdc: usdc(sum(unconfirmed)) } : {}),
      remainingUsdc: usdc(Math.max(0, budgetAtomic - committed())),
      // Solana prepays each call's maximum: what the calls used, and what TokenJet holds as credit.
      ...(payments.some((p) => p.charged != null)
        ? {
            usedUsdc: Number(payments.reduce((s, p) => s + (p.charged != null ? usdc(p.charged) : p.usdc), 0).toFixed(6)),
            creditUsdc: usdc([...payments].reverse().find((p) => p.credit != null)?.credit ?? 0),
          }
        : {}),
      // Newest first.
      recent: payments.slice(-5).reverse().map((p) => ({ model: p.model, usdc: p.usdc, tx: p.tx ? p.explorer + p.tx : null })),
    }),
  };
}

// usdc is what left the wallet: on Base the amount settled for the call, on Solana the prepaid
// amount (charged is what the call used; credit is the wallet's TokenJet balance after it).
function receiptFields(r) {
  return {
    usdc: r?.success ? usdc(r.amount) : 0,
    amount: r?.amount ?? null,
    tx: r?.transaction ?? null,
    payer: r?.payer ?? null,
    ...(r?.charged != null ? { charged: r.charged, credit: r.credit ?? null } : {}),
  };
}

function usageFields(u) {
  return { prompt_tokens: u?.prompt_tokens, completion_tokens: u?.completion_tokens, cached_tokens: u?.prompt_tokens_details?.cached_tokens };
}
