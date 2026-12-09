import { parseDocsHtml } from "@/lib/mcp/docs-content";

export const DOCS_ORIGIN = "https://docs.acme.test";

function page(title: string, body: string): string {
  return `<!doctype html><html><head><title>${title} | Acme Inventory</title></head><body>
<header><nav><a href="/reference/">Reference</a><a href="/reference/warehouses.html">Warehouses</a><a href="/reference/items.html">Items</a></nav></header>
<main><article><h1 id="top">${title}</h1>${body}</article></main>
<footer><p>Acme Inventory 2026</p></footer></body></html>`;
}

export const HTML_PAGES: Record<string, string> = {
  "/reference/": page(
    "Acme Inventory API reference",
    `<p>All requests go to <code>https://api.acme.test/v2</code> with a bearer token.</p>
<ul><li><a href="warehouses.html">Warehouses</a></li><li><a href="items.html">Items</a></li><li><a href="orders.html">Orders</a></li>
<li><a href="webhooks.html">Webhooks</a></li><li><a href="auth.html">Authentication</a></li><li><a href="reports.html">Reports</a></li></ul>`,
  ),
  "/reference/warehouses.html": page(
    "Warehouses",
    `<section id="list-warehouses"><h2 id="list-warehouses">List warehouses</h2>
<p><code>GET /v2/warehouses</code></p><p>Returns every warehouse the token can see.</p>
<table><thead><tr><th>Name</th><th>Type</th><th>Required</th><th>Description</th></tr></thead>
<tbody><tr><td>region</td><td>string</td><td>no</td><td>Only warehouses in this region.</td></tr></tbody></table></section>
<section id="create-warehouse"><h2 id="create-warehouse">Create a warehouse</h2>
<p><code>POST /v2/warehouses</code></p>
<table><thead><tr><th>Field</th><th>Type</th><th>Required</th><th>Description</th></tr></thead>
<tbody><tr><td>name</td><td>string</td><td>yes</td><td>Display name.</td></tr><tr><td>region</td><td>string</td><td>yes</td><td>Region code.</td></tr></tbody></table></section>
<section id="get-warehouse"><h2 id="get-warehouse">Get a warehouse</h2>
<pre><code class="language-http">GET /v2/warehouses/{warehouseId} HTTP/1.1
Host: api.acme.test</code></pre></section>`,
  ),
  "/reference/items.html": page(
    "Items",
    `<h2 id="update-item">Update an item</h2>
<p>Changes the stock level of an item.</p>
<pre><code class="language-bash">curl -X PATCH https://api.acme.test/v2/items/sku-123 \\
  -H "Authorization: Bearer $TOKEN" \\
  -d '{"stock": 4}'</code></pre>
<h2 id="item-paths">Item paths</h2>
<p>Each item is reached at <code>/v2/items/{itemId}</code>.</p>
<h2 id="delete-item">Delete an item</h2>
<p>DELETE /v2/items/{itemId} removes the item for good.</p>
<h2 id="list-items">List items</h2>
<pre><code class="language-bash">curl "https://api.acme.test/v2/items?limit=50" -H "Authorization: Bearer $TOKEN"</code></pre>`,
  ),
  "/reference/orders.html": page(
    "Orders",
    `<h2 id="get-order">Get an order</h2>
<pre><code>GET /v2/orders/:orderId HTTP/1.1</code></pre>
<p>Path parameters: <strong>orderId</strong> the order number.</p>
<h2 id="cancel-order">Cancel an order</h2>
<p>Send <code>POST /v2/orders/{orderId}/cancel</code> with an optional <code>reason</code>.</p>`,
  ),
  "/reference/webhooks.html": page(
    "Webhooks",
    `<h2 id="stock-webhook">Stock changed</h2>
<p>Acme calls your endpoint: <code>POST /your-callback</code> with the new stock level. Respond with 200.</p>`,
  ),
  "/reference/auth.html": page(
    "Authentication",
    `<h2 id="tokens">Tokens</h2><p>Create a token in the Acme console and send it as a bearer token in the Authorization header.</p>
<h2 id="errors">Errors</h2><p>Errors return a JSON body with code and message.</p>`,
  ),
  "/reference/reports.html": page(
    "Reports",
    `<h2 id="stock-report">Stock report</h2>
<p>The stock report endpoint returns the stock of every warehouse as JSON. Send a get request to the reports collection path with the
parameter warehouse, which is required. The response returns status code 200 with a list.</p>`,
  ),
};

export const EXPECTED_OPERATIONS = [
  "GET /warehouses",
  "POST /warehouses",
  "GET /warehouses/{warehouseId}",
  "PATCH /items/{itemId}",
  "DELETE /items/{itemId}",
  "GET /items",
  "GET /orders/{orderId}",
  "POST /orders/{orderId}/cancel",
  "POST /your-callback",
];

export function fixturePages(): { url: string; title: string; text: string; kind: string }[] {
  return Object.entries(HTML_PAGES).map(([path, html]) => {
    const url = new URL(path, DOCS_ORIGIN);
    const parsed = parseDocsHtml(html, url);
    return { url: url.href, title: parsed.title, text: parsed.markdown, kind: "page" };
  });
}
