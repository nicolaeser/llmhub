import assert from "node:assert/strict";
import { test } from "bun:test";
import { protectMath, repairStreamingMarkdown, webHref } from "@/app/(app)/chat/_components/markdown-stream";
import { modelGroups, modelHints, modelSearchText, needsId, sharedLabels } from "@/app/(app)/chat/_components/model-view";
import {
  imageOutcome,
  maskSecrets,
  matchingServers,
  orderedServers,
  searchHits,
  searchPreview,
  searchQueries,
  serverInstances,
  toolArguments,
  toolKind,
  toolOutput,
} from "@/app/(app)/chat/_components/tool-view";
import type { ChatModel } from "@/types/chat";

function model(id: string, label: string, provider: string | null, over: Partial<ChatModel> = {}): ChatModel {
  return { id, route: "api", label, provider, vision: null, tools: null, reasoning: null, contextTokens: null, ...over };
}

function server(
  name: string,
  over: Partial<{ description: string | null; needsSignIn: boolean; instance: string | null; instances: string[] }> = {},
) {
  return { name, description: null, needsSignIn: false, instance: null, instances: [], ...over };
}

test("modelGroups sorts vendors, keeps models without a vendor last, and orders labels naturally", () => {
  const groups = modelGroups([
    model("z", "Zeta", null),
    model("gpt-10", "GPT 10", "OpenAI"),
    model("gpt-9", "GPT 9", "OpenAI"),
    model("claude", "Claude", "Anthropic"),
    model("gpt-2", "gpt 2", " openai "),
    model("a", "Alpha", ""),
  ]);
  assert.deepEqual(
    groups.map((group) => [group.vendor, group.models.map((item) => item.id)]),
    [
      ["Anthropic", ["claude"]],
      ["OpenAI", ["gpt-2", "gpt-9", "gpt-10"]],
      [null, ["a", "z"]],
    ],
  );
  assert.equal(new Set(groups.map((group) => group.id)).size, groups.length);
  assert.deepEqual(modelGroups([]), []);
});

test("needsId shows the alias only when two models share a label", () => {
  const models = [
    model("gpt-5-eu", "GPT-5", "OpenAI"),
    model("gpt-5-us", "gpt-5", "OpenAI"),
    model("claude", "Claude", "Anthropic"),
    model("raw", "raw", null),
  ];
  const shared = sharedLabels(models);
  assert.equal(needsId(models[0], shared), true);
  assert.equal(needsId(models[1], shared), true);
  assert.equal(needsId(models[2], shared), false);
  assert.equal(needsId(models[3], shared), false);
  assert.equal(needsId(model("same", "same", null), sharedLabels([model("same", "same", null), model("other", "Same", null)])), false);
});

test("modelHints tells a known lack from an unknown capability", () => {
  assert.deepEqual(modelHints(model("a", "A", null)), []);
  assert.deepEqual(modelHints(model("a", "A", null, { vision: true, tools: true, reasoning: true })), [
    { capability: "vision", has: true },
    { capability: "tools", has: true },
    { capability: "reasoning", has: true },
  ]);
  assert.deepEqual(modelHints(model("a", "A", null, { vision: false, tools: false, reasoning: false })), [
    { capability: "vision", has: false },
    { capability: "tools", has: false },
  ]);
});

test("the route filter keeps matching models together and only disambiguates duplicates within one route and vendor", () => {
  const api = model("test", "Model 1", "Example");
  const subscription = model("Subscription/test", "Model 1", "Example", { route: "subscription" });
  const other = model("other", "Model 1", "Other");
  const models = [subscription, other, api];
  assert.deepEqual(modelGroups(models)[0]!.models, [api, subscription]);
  assert.deepEqual(
    modelGroups(models, "subscription").flatMap((group) => group.models),
    [subscription],
  );
  assert.deepEqual(
    modelGroups(models, "api").flatMap((group) => group.models),
    [api, other],
  );
  assert.equal(sharedLabels(models).size, 0);
  const shared = sharedLabels([...models, model("test-2", "Model 1", "example")]);
  assert.equal(needsId(api, shared), true);
  assert.equal(needsId(subscription, shared), false);
  assert.equal(needsId(other, shared), false);
});

test("modelSearchText finds a model by label, alias, vendor, and localized route", () => {
  const item = model("Subscription/sonnet", "Claude Sonnet", "Anthropic", { route: "subscription" });
  assert.equal(modelSearchText(item, "Abo"), "Claude Sonnet Subscription/sonnet Anthropic Abo");
  assert.equal(modelSearchText(model("raw", "raw", null), "API"), "raw API");
});

test("toolKind recognizes knowledge search and image generation", () => {
  assert.equal(toolKind({ server: "knowledge", tool: "file_search" }), "search");
  assert.equal(toolKind({ server: "srv1", tool: "generate_image" }), "image");
  assert.equal(toolKind({ server: "srv1", tool: "search_tickets" }), "tool");
});

test("maskSecrets hides credential values in parsed and in cut-off arguments", () => {
  assert.equal(
    maskSecrets(
      '{"format":"csv","token":"eyJhbGciOiJIUzI1NiJ9","nested":{"api_key":"sk-live-123456","max_tokens":4000,"note":"keep"},"list":[{"Authorization":"Bearer abcdef"}]}',
    ),
    '{"format":"csv","token":"••••••","nested":{"api_key":"••••••","max_tokens":4000,"note":"keep"},"list":[{"Authorization":"••••••"}]}',
  );
  assert.equal(maskSecrets('{"token":"abc","passenger":"Kim Example"}'), '{"token":"abc","passenger":"Kim Example"}');
  assert.equal(
    maskSecrets('{"password":"hunter2-secret","query":"long text that was cut off…'),
    '{"password":"••••••","query":"long text that was cut off…',
  );
  assert.equal(maskSecrets("plain text token here"), "plain text token here");
});

test("toolArguments formats JSON, masks secrets, and treats empty input as none", () => {
  assert.equal(toolArguments(""), null);
  assert.equal(toolArguments(" {} "), null);
  assert.deepEqual(toolArguments('{"query":"offen","secret":"topsecret-value"}'), {
    text: '{\n  "query": "offen",\n  "secret": "••••••"\n}',
    json: true,
  });
  assert.deepEqual(toolArguments("not json"), { text: "not json", json: false });
});

test("toolOutput drops internal ids from search markup and formats JSON", () => {
  assert.equal(toolOutput(null), null);
  assert.equal(toolOutput("  "), null);
  assert.deepEqual(toolOutput('{"a":1}'), { text: '{\n  "a": 1\n}', json: true });
  assert.deepEqual(toolOutput('<result index="1" file_id="abc123" filename="a.md" score="0.5">\nText\n</result>'), {
    text: '<result index="1" filename="a.md" score="0.5">\nText\n</result>',
    json: false,
  });
});

test("searchQueries and searchPreview read the queries of a knowledge search", () => {
  assert.deepEqual(searchQueries('{"queries":["Reisekosten Bahn"," Flug Freigabe ",3,""]}'), ["Reisekosten Bahn", "Flug Freigabe"]);
  assert.deepEqual(searchQueries('{"query":"one"}'), ["one"]);
  assert.deepEqual(searchQueries("not json"), []);
  assert.equal(searchPreview('{"queries":["a","b"]}'), "a · b");
  assert.equal(searchPreview('{"queries":["a","b","c","d","e","f"]}'), "a · b · c · d · +2");
  assert.equal(searchPreview("{}"), "");
});

test("searchHits lists file names and passages without file ids", () => {
  const output =
    '<result index="1" file_id="zae6nzez2sq6b56vtjzdpiiy" filename="reisekosten.md" score="0.610">\nFlüge brauchen die Freigabe.\n</result>\n\n<result index="2" file_id="q1w2" filename="a &amp; b.pdf" score="0.2">\nZeile 1\nZeile 2\n</result>';
  assert.deepEqual(searchHits(output), [
    { index: 1, filename: "reisekosten.md", text: "Flüge brauchen die Freigabe." },
    { index: 2, filename: "a &amp; b.pdf", text: "Zeile 1\nZeile 2" },
  ]);
  assert.equal(JSON.stringify(searchHits(output)).includes("zae6nzez"), false);
  assert.equal(searchHits("No results found."), null);
  assert.equal(searchHits(null), null);
});

test("imageOutcome counts images and keeps revised prompts, never the note for the model", () => {
  const output =
    '{"images":[{"image":1,"revised_prompt":"A calm logo"},{"image":2,"revised_prompt":"A calm logo"},{"image":3}],"note":"The images were created and are already shown to the user in the chat."}';
  assert.deepEqual(imageOutcome(output), { count: 3, prompts: ["A calm logo"] });
  assert.equal(imageOutcome("The image model refused this prompt."), null);
  assert.equal(imageOutcome('{"ok":true}'), null);
  assert.equal(imageOutcome(null), null);
});

test("orderedServers keeps the given order and moves servers that need a sign-in to the end", () => {
  const list = [server("A", { needsSignIn: true }), server("B"), server("C", { needsSignIn: true }), server("D")];
  assert.deepEqual(
    orderedServers(list).map((item) => item.name),
    ["B", "D", "A", "C"],
  );
});

test("matchingServers searches names, descriptions, and instance names", () => {
  const list = [
    server("Helpdesk", { description: "Tickets and notes" }),
    server("GitHub", { instances: ["prod-eu", "Staging"] }),
    server("Wiki"),
  ];
  assert.deepEqual(
    matchingServers(list, "  ").map((item) => item.name),
    ["Helpdesk", "GitHub", "Wiki"],
  );
  assert.deepEqual(
    matchingServers(list, "TICKET").map((item) => item.name),
    ["Helpdesk"],
  );
  assert.deepEqual(
    matchingServers(list, "staging").map((item) => item.name),
    ["GitHub"],
  );
  assert.deepEqual(matchingServers(list, "nothing"), []);
});

test("serverInstances names a pinned instance or the first few of several", () => {
  assert.deepEqual(serverInstances(server("A")), { names: [], more: 0 });
  assert.deepEqual(serverInstances(server("A", { instances: ["default"] })), { names: [], more: 0 });
  assert.deepEqual(serverInstances(server("A", { instance: "prod-eu", instances: ["prod-eu"] })), { names: ["prod-eu"], more: 0 });
  assert.deepEqual(serverInstances(server("A", { instances: ["a", "b", "c", "d", "e"] })), { names: ["a", "b", "c"], more: 2 });
});

test("webHref allows only absolute http and https links", () => {
  assert.equal(webHref("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
  assert.equal(webHref(" http://example.com "), "http://example.com/");
  for (const href of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,x",
    "mailto:kim@example.com",
    "/settings",
    "//evil.example.com/x",
    "#fn-1",
    "www.example.org",
    "",
    null,
    undefined,
  ]) {
    assert.equal(webHref(href), null, String(href));
  }
});

test("protectMath keeps LaTeX source intact as code instead of letting Markdown eat it", () => {
  assert.equal(protectMath("Energy: \\(E = mc^2\\) and \\[ \\sum_{i=1}^{n} i \\]"), "Energy: `E = mc^2` and `\\sum_{i=1}^{n} i`");
  assert.equal(
    protectMath("Inline $a_i + b_i$ and $$\\int_0^\\infty e^{-x^2}\\,dx$$."),
    "Inline `a_i + b_i` and `\\int_0^\\infty e^{-x^2}\\,dx`.",
  );
  assert.equal(protectMath("\\[\n  a = b \\\\\n  c = d\n\\]"), "`a = b \\\\ c = d`");
  assert.equal(protectMath("Ticks $a`b$ stay"), "Ticks $a`b$ stay");
  assert.equal(protectMath("\\(a `b` c\\)"), "``a `b` c``");
});

test("repairStreamingMarkdown closes a formula that is still being written", () => {
  assert.equal(repairStreamingMarkdown("Formula:\n\n\\[\n  a = b"), "Formula:\n\n\\[\n  a = b\\]");
  assert.equal(repairStreamingMarkdown("Formula:\n\n\\[\n  a = b\n"), "Formula:\n\n\\[\n  a = b\n\\]");
  assert.equal(repairStreamingMarkdown("Inline \\(x + y"), "Inline \\(x + y\\)");
  assert.equal(repairStreamingMarkdown("Sum $$a + b"), "Sum $$a + b$$");
  assert.equal(repairStreamingMarkdown("Done \\(x\\) and \\[y\\] and $$z$$ here"), "Done \\(x\\) and \\[y\\] and $$z$$ here");
  assert.equal(repairStreamingMarkdown("Earlier \\[ open\n\nNew paragraph"), "Earlier \\[ open\n\nNew paragraph");
  assert.equal(repairStreamingMarkdown("Code `\\[` stays"), "Code `\\[` stays");
  assert.equal(protectMath(repairStreamingMarkdown("Formula: \\[ \\frac{a}{b")), "Formula: `\\frac{a}{b`");
});

test("protectMath leaves prices, shell variables, code, and unfinished math alone", () => {
  for (const text of [
    "It costs $5 and $10 per seat.",
    "Between US$100 and US$200.",
    "Set $PATH and $HOME first.",
    "Use `$x$` in LaTeX.",
    "```sh\necho $a$b \\(not math\\)\n```",
    "~~~\n$$x$$\n~~~",
    "Unfinished \\[ a = b",
    "Unfinished $$ a = b",
    "An escaped \\$5$ price and a path C:\\\\(x\\\\)",
    "First $a\n\nsecond$ paragraph",
    "No math here.",
  ]) {
    assert.equal(protectMath(text), text, text);
  }
  assert.equal(protectMath("```\n$a$\n```\n\nThen $x^2$.\n\n```\n\\(y\\)\n```"), "```\n$a$\n```\n\nThen `x^2`.\n\n```\n\\(y\\)\n```");
});
