// The payments page renders data from the proxy's event feed. These tests load its link helper
// from dashboard.html and check that the feed's values never reach markup unescaped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../dashboard.html", import.meta.url), "utf8");
const block = html.slice(html.indexOf("// safe-link"), html.indexOf("// end safe-link"));
const txHref = new Function(`${block}; return txHref;`)();

test("links a transaction only through an https explorer", () => {
  assert.equal(txHref("https://basescan.org/tx/", "0xabc"), "https://basescan.org/tx/0xabc");
  assert.equal(txHref("https://solscan.io/tx/", "5abc"), "https://solscan.io/tx/5abc");
  for (const explorer of ["javascript:alert(1)//", "http://basescan.org/tx/", "data:text/html,", "//evil.example/", "", null])
    assert.equal(txHref(explorer, "0xabc"), null, String(explorer));
});

test("a transaction hash cannot change where the link goes", () => {
  const href = txHref("https://basescan.org/tx/", '"><img src=x onerror=alert(1)>');
  assert.ok(href.startsWith("https://basescan.org/tx/"));
  assert.doesNotMatch(href, /[<>"]/);
  assert.equal(new URL(txHref("https://basescan.org/tx/", "../../../evil")).pathname.startsWith("/tx/"), true);
  assert.equal(new URL(txHref("https://basescan.org/tx/", "@evil.example/x")).host, "basescan.org");
});

test("the transaction link is built from DOM nodes, not markup", () => {
  assert.doesNotMatch(html, /\$\{c\.tx\}|\$\{c\.explorer/, "no tx or explorer interpolated into a template");
  assert.match(html, /code\.textContent = short\(tx\)/);
  assert.match(html, /<span class="wallet">\$\{esc\(short\(a\)\)\}<\/span>/);
});
