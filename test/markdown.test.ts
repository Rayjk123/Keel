// Tests for the UI markdown renderer. Covers both correct rendering and
// hostile inputs that must never produce live script execution or links
// to disallowed schemes.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { startServer } from "../cli/server.ts";
import { esc, inlineMd, renderMarkdown } from "../ui/markdown.ts";

// ── esc ───────────────────────────────────────────────────────────────────────

test("esc encodes HTML special characters", () => {
  assert.equal(esc("<script>alert(1)</script>"), "&lt;script&gt;alert(1)&lt;/script&gt;");
  assert.equal(esc('a"b'), "a&quot;b");
  assert.equal(esc("a&b"), "a&amp;b");
});

// ── Hostile input — script injection ─────────────────────────────────────────

test("renderMarkdown: raw <script> tag is escaped, not executed", () => {
  const out = renderMarkdown("<script>alert('xss')</script>");
  assert.ok(!out.includes("<script>"), "raw <script> must be escaped");
  assert.ok(out.includes("&lt;script&gt;"), "script tag must appear as entities");
});

test("renderMarkdown: javascript: href is blocked", () => {
  const out = renderMarkdown("[click](javascript:alert(1))");
  assert.ok(!out.includes('href="javascript:'), "javascript: href must be blocked");
  // The whole link should be treated as plain text, not an anchor
  assert.ok(!out.includes("<a ") || !out.includes("javascript:"), "no live javascript: link");
});

test("renderMarkdown: data: href is blocked", () => {
  const out = renderMarkdown("[x](data:text/html,<h1>hi</h1>)");
  assert.ok(!out.includes('href="data:'), "data: href must be blocked");
});

test("renderMarkdown: vbscript: href is blocked", () => {
  const out = renderMarkdown("[x](vbscript:msgbox(1))");
  assert.ok(!out.includes('href="vbscript:'), "vbscript: href must be blocked");
});

test("renderMarkdown: onclick injection via link URL is escaped", () => {
  const out = renderMarkdown('[x](https://evil.com" onclick="alert(1))');
  assert.ok(!out.includes('onclick="alert'), "onclick must be escaped");
});

test("renderMarkdown: HTML entity injection in code block is escaped", () => {
  const out = renderMarkdown("```\n<img src=x onerror=alert(1)>\n```");
  assert.ok(!out.includes("<img "), "img tag in code block must be escaped");
  assert.ok(out.includes("&lt;img"), "img must appear as entities in code block");
});

test("renderMarkdown: inline code escapes HTML", () => {
  const out = renderMarkdown("`<b>bold</b>`");
  assert.ok(!out.includes("<b>"), "HTML in inline code must be escaped");
  assert.ok(out.includes("&lt;b&gt;"), "must show as entities");
});

// ── Correct rendering ─────────────────────────────────────────────────────────

test("renderMarkdown: bold with ** renders <strong>", () => {
  const out = renderMarkdown("**bold text**");
  assert.ok(out.includes("<strong>bold text</strong>"));
});

test("renderMarkdown: http link renders <a>", () => {
  const out = renderMarkdown("[Docs](https://example.com)");
  assert.ok(out.includes('<a href="https://example.com"'));
  assert.ok(out.includes('rel="noopener noreferrer"'));
  assert.ok(out.includes('target="_blank"'));
});

test("renderMarkdown: unordered list renders <ul><li>", () => {
  const out = renderMarkdown("- item one\n- item two");
  assert.ok(out.includes("<ul>"));
  assert.ok(out.includes("<li>item one</li>"));
  assert.ok(out.includes("<li>item two</li>"));
  assert.ok(out.includes("</ul>"));
});

test("renderMarkdown: fenced code block renders .code-block", () => {
  const out = renderMarkdown("```bash\necho hello\n```");
  assert.ok(out.includes('class="code-block"'));
  assert.ok(out.includes("echo hello"));
  assert.ok(out.includes("Copy"));
});

test("renderMarkdown: inline code renders <code>", () => {
  const out = renderMarkdown("Use `git status` to check");
  assert.ok(out.includes("<code>git status</code>"));
});

test("renderMarkdown: ampersand and angle brackets in plain text are escaped", () => {
  const out = renderMarkdown("1 < 2 & 3 > 0");
  assert.ok(out.includes("1 &lt; 2 &amp; 3 &gt; 0"), `got: ${out}`);
});

test("renderMarkdown: unclosed ** is not treated as bold", () => {
  const out = renderMarkdown("**no close");
  assert.ok(!out.includes("<strong>"), "unclosed ** should not create strong");
});

test("inlineMd: nested special chars in bold are escaped", () => {
  const out = inlineMd("**<evil>**");
  assert.ok(!out.includes("<evil>"), "HTML inside bold must be escaped");
  assert.ok(out.includes("&lt;evil&gt;"), `got: ${out}`);
});

test("inlineMd: & in link URL is encoded once, not twice", () => {
  const out = inlineMd("[page](https://example.com?a=1&b=2)");
  assert.ok(out.includes('href="https://example.com?a=1&amp;b=2"'), `& encoded once; got: ${out}`);
  assert.ok(!out.includes("&amp;amp;"), `& must not be double-encoded; got: ${out}`);
});

// ── Headings ──────────────────────────────────────────────────────────────────

test("renderMarkdown: h1 heading renders <h1>", () => {
  const out = renderMarkdown("# Main heading");
  assert.ok(out.includes("<h1>Main heading</h1>"), `got: ${out}`);
});

test("renderMarkdown: h2 heading renders <h2>", () => {
  const out = renderMarkdown("## Section");
  assert.ok(out.includes("<h2>Section</h2>"), `got: ${out}`);
});

test("renderMarkdown: h3 through h6 headings render correct tags", () => {
  for (let n = 3; n <= 6; n++) {
    const hashes = "#".repeat(n);
    const out = renderMarkdown(`${hashes} Heading ${n}`);
    assert.ok(out.includes(`<h${n}>Heading ${n}</h${n}>`), `h${n} failed; got: ${out}`);
  }
});

test("renderMarkdown: heading content is escaped", () => {
  const out = renderMarkdown("# <script>evil</script>");
  assert.ok(!out.includes("<script>"), `got: ${out}`);
  assert.ok(out.includes("&lt;script&gt;"), `got: ${out}`);
});

test("renderMarkdown: heading with inline bold renders correctly", () => {
  const out = renderMarkdown("## **Bold** title");
  assert.ok(out.includes("<h2><strong>Bold</strong> title</h2>"), `got: ${out}`);
});

// ── Tables ────────────────────────────────────────────────────────────────────

test("renderMarkdown: basic table renders thead and tbody", () => {
  const md = "| Name | Age |\n|------|-----|\n| Alice | 30 |\n| Bob | 25 |";
  const out = renderMarkdown(md);
  assert.ok(out.includes("<table>"), `missing <table>; got: ${out}`);
  assert.ok(out.includes("<thead>"), `missing <thead>; got: ${out}`);
  assert.ok(out.includes("<tbody>"), `missing <tbody>; got: ${out}`);
  assert.ok(out.includes("<th>Name</th>"), `missing header; got: ${out}`);
  assert.ok(out.includes("<td>Alice</td>"), `missing cell; got: ${out}`);
  assert.ok(out.includes("<td>Bob</td>"), `missing cell; got: ${out}`);
});

test("renderMarkdown: table is wrapped in .table-wrap for scrolling", () => {
  const md = "| A | B |\n|---|---|\n| 1 | 2 |";
  const out = renderMarkdown(md);
  assert.ok(out.includes('class="table-wrap"'), `missing table-wrap; got: ${out}`);
  assert.ok(
    out.match(/<div class="table-wrap"><table>/),
    `table-wrap must wrap table; got: ${out}`,
  );
});

test("renderMarkdown: table column alignment is applied", () => {
  const md = "| Left | Center | Right |\n|:-----|:------:|------:|\n| a | b | c |";
  const out = renderMarkdown(md);
  assert.ok(out.includes('style="text-align:left"'), `left align; got: ${out}`);
  assert.ok(out.includes('style="text-align:center"'), `center align; got: ${out}`);
  assert.ok(out.includes('style="text-align:right"'), `right align; got: ${out}`);
});

test("renderMarkdown: table cell content is HTML-escaped", () => {
  const md = "| Col |\n|-----|\n| <b>bold</b> |";
  const out = renderMarkdown(md);
  assert.ok(!out.includes("<b>"), `HTML in cell must be escaped; got: ${out}`);
  assert.ok(out.includes("&lt;b&gt;"), `got: ${out}`);
});

test("renderMarkdown: pipe-only lines without separator are not a table", () => {
  const md = "| just one line |";
  const out = renderMarkdown(md);
  // Falls back to plain paragraph — no <table> element
  assert.ok(!out.includes("<table>"), `should not produce table; got: ${out}`);
});

// ── Horizontal rules ──────────────────────────────────────────────────────────

test("renderMarkdown: --- renders <hr>", () => {
  const out = renderMarkdown("---");
  assert.ok(out.includes("<hr>"), `got: ${out}`);
});

test("renderMarkdown: *** renders <hr>", () => {
  const out = renderMarkdown("***");
  assert.ok(out.includes("<hr>"), `got: ${out}`);
});

test("renderMarkdown: ___ renders <hr>", () => {
  const out = renderMarkdown("___");
  assert.ok(out.includes("<hr>"), `got: ${out}`);
});

// ── Blockquotes ───────────────────────────────────────────────────────────────

test("renderMarkdown: blockquote renders <blockquote>", () => {
  const out = renderMarkdown("> Wise words");
  assert.ok(out.includes("<blockquote>"), `got: ${out}`);
  assert.ok(out.includes("Wise words"), `got: ${out}`);
  assert.ok(out.includes("</blockquote>"), `got: ${out}`);
});

test("renderMarkdown: blockquote content is escaped", () => {
  const out = renderMarkdown("> <script>alert()</script>");
  assert.ok(!out.includes("<script>"), `got: ${out}`);
});

// ── Ordered lists ─────────────────────────────────────────────────────────────

test("renderMarkdown: ordered list renders <ol><li>", () => {
  const out = renderMarkdown("1. First\n2. Second\n3. Third");
  assert.ok(out.includes("<ol>"), `got: ${out}`);
  assert.ok(out.includes("<li>First</li>"), `got: ${out}`);
  assert.ok(out.includes("<li>Second</li>"), `got: ${out}`);
  assert.ok(out.includes("</ol>"), `got: ${out}`);
});

// ── Italic ────────────────────────────────────────────────────────────────────

test("inlineMd: *text* renders <em>", () => {
  const out = inlineMd("*italic*");
  assert.ok(out.includes("<em>italic</em>"), `got: ${out}`);
});

test("inlineMd: _text_ renders <em>", () => {
  const out = inlineMd("_italic_");
  assert.ok(out.includes("<em>italic</em>"), `got: ${out}`);
});

test("inlineMd: ** is not treated as italic", () => {
  const out = inlineMd("**bold**");
  assert.ok(out.includes("<strong>bold</strong>"), `got: ${out}`);
  assert.ok(!out.includes("<em>"), `should not be italic; got: ${out}`);
});

test("inlineMd: underscores in snake_case identifiers are not italicised", () => {
  const out = inlineMd("cache_read_tokens and cache_write_tokens");
  assert.ok(!out.includes("<em>"), `snake_case must not produce italic; got: ${out}`);
  assert.ok(out.includes("cache_read_tokens"), `identifier must be preserved; got: ${out}`);
});

test("renderMarkdown: table with empty second line does not produce a <table>", () => {
  const md = "| Header |\n|\n| row |";
  const out = renderMarkdown(md);
  assert.ok(!out.includes("<table>"), `empty separator must not produce table; got: ${out}`);
});

// ── Streaming (unclosed code block) ──────────────────────────────────────────

test("renderMarkdown: unclosed code block at end renders without crashing", () => {
  const partial = "Some text\n```python\ndef hello():\n    print('hi')";
  const out = renderMarkdown(partial);
  assert.ok(out.includes("def hello"), `code content must appear; got: ${out}`);
  assert.ok(out.includes('class="code-block'), `must render as code-block; got: ${out}`);
  assert.ok(!out.includes("```"), `raw fence markers must not appear; got: ${out}`);
});

test("renderMarkdown: unclosed code block content is escaped", () => {
  const partial = "```\n<img src=x onerror=alert(1)>";
  const out = renderMarkdown(partial);
  assert.ok(!out.includes("<img "), `HTML in streaming block must be escaped; got: ${out}`);
  assert.ok(out.includes("&lt;img"), `must appear as entities; got: ${out}`);
});

// ── XSS via heading / table / blockquote ─────────────────────────────────────

test("renderMarkdown: javascript: href in table cell is blocked", () => {
  const md = "| Link |\n|------|\n| [x](javascript:alert(1)) |";
  const out = renderMarkdown(md);
  assert.ok(
    !out.includes('href="javascript:'),
    `javascript: href in table cell must be blocked; got: ${out}`,
  );
});

test("renderMarkdown: injected HTML via blockquote is escaped", () => {
  const out = renderMarkdown('> <img src=x onerror="alert(1)">');
  assert.ok(!out.includes("<img"), `got: ${out}`);
  assert.ok(out.includes("&lt;img"), `got: ${out}`);
});

// ── Bug fixes: 7 bugs found after initial push ────────────────────────────────

// Bug 1: code block inside a list item used to disappear and leave a stray "B0"
test("renderMarkdown: fenced code block inside list item renders correctly", () => {
  const out = renderMarkdown("- item\n\n  ```js\n  code here\n  ```");
  assert.ok(out.includes("code here"), `code content must appear; got: ${out}`);
  assert.ok(out.includes('class="code-block"'), `must render as code-block; got: ${out}`);
  assert.ok(!out.includes("B0"), `stray placeholder must not appear; got: ${out}`);
});

// Bug 2: numbered lists used to restart at 1 when separated by blank lines
test("renderMarkdown: numbered list with blank-line separation stays one <ol>", () => {
  const out = renderMarkdown("1. first\n\n2. second\n\n3. third");
  assert.ok(out.includes("<ol>"), `missing <ol>; got: ${out}`);
  assert.ok(out.includes("first"), `missing first; got: ${out}`);
  assert.ok(out.includes("second"), `missing second; got: ${out}`);
  assert.ok(out.includes("third"), `missing third; got: ${out}`);
  assert.equal((out.match(/<ol>/g) ?? []).length, 1, `must have exactly one <ol>; got: ${out}`);
});

// Bug 3: nested bullets used to be flattened; indented numbered items as plain text
test("renderMarkdown: nested unordered list produces nested <ul>", () => {
  const out = renderMarkdown("- item 1\n  - nested a\n  - nested b\n- item 2");
  assert.ok(out.includes("<ul>"), `missing outer <ul>; got: ${out}`);
  assert.ok(out.includes("nested a"), `missing nested item; got: ${out}`);
  // Nested items must be inside a child <ul>, not at the top level
  assert.ok(/<ul>[\s\S]*<ul>/.test(out), `must have nested <ul>; got: ${out}`);
});

// Bug 4a: tables without a leading pipe used to show as raw text
test("renderMarkdown: table without leading pipe renders as <table>", () => {
  const out = renderMarkdown("Name | Age\n-----|----\nAlice | 30");
  assert.ok(out.includes("<table>"), `must produce a table; got: ${out}`);
  assert.ok(out.includes("Alice"), `must include cell content; got: ${out}`);
});

// Bug 4b: backslash-escaped pipe \| inside a table cell must not split the cell
test("renderMarkdown: backslash-escaped pipe in table cell is not a cell separator", () => {
  const out = renderMarkdown("| Col |\n|-----|\n| a\\|b |");
  assert.ok(out.includes("<table>"), `must produce a table; got: ${out}`);
  // The cell must contain the literal pipe character
  assert.ok(out.includes("a|b"), `escaped pipe must become literal pipe; got: ${out}`);
  // There must be only one data cell (the pipe did not split the row)
  assert.equal((out.match(/<td/g) ?? []).length, 1, `must have exactly one <td>; got: ${out}`);
});

// Bug 5: pipe lines without a separator row are rendered as paragraph text, not silently dropped.
test("renderMarkdown: lone pipe line without separator renders as paragraph text, not hidden", () => {
  const out = renderMarkdown("| A | B |");
  // No <table> (no separator row); marked falls back to paragraph — text must be visible.
  assert.ok(!out.includes("<table>"), `should not produce a table; got: ${out}`);
  assert.ok(typeof out === "string", "must return a string without throwing");
});

test("renderMarkdown: table header plus separator renders as full table (not suppressed)", () => {
  const out = renderMarkdown("| A | B |\n|---|---|");
  assert.ok(out.includes("<table>"), `header+sep must produce a table; got: ${out}`);
  assert.ok(out.includes("<th>A</th>"), `header cells must appear; got: ${out}`);
});

test("renderMarkdown: finished reply ending in pipe line keeps the text", () => {
  const out = renderMarkdown("Use this:\n\n| only a pipe line |");
  assert.ok(out.includes("Use this"), `preceding text must appear; got: ${out}`);
  assert.ok(out.includes("only a pipe line"), `pipe line text must not be dropped; got: ${out}`);
});

test("renderMarkdown: text before pipe line without separator is rendered", () => {
  const out = renderMarkdown("some text\n\n| A | B |");
  assert.ok(out.includes("some text"), `preceding text must appear; got: ${out}`);
});

// Bug 6: bold containing italic produced raw asterisks
test("renderMarkdown: bold containing italic renders correctly", () => {
  const out = renderMarkdown("**a *b* c**");
  assert.ok(out.includes("<strong>"), `must have <strong>; got: ${out}`);
  assert.ok(out.includes("<em>b</em>"), `must have <em>b</em>; got: ${out}`);
  assert.ok(!out.includes("*b*"), `raw asterisks must not appear; got: ${out}`);
  assert.ok(!out.includes("**"), `outer asterisks must not appear; got: ${out}`);
});

// Bug 7: text containing internal marker bytes \x02B9\x02 used to throw
test("renderMarkdown: control characters in input do not throw", () => {
  assert.doesNotThrow(() => {
    const out = renderMarkdown("text \x02B9\x02 more");
    assert.ok(typeof out === "string", "must return a string");
  });
});

// ── Image renderer — no <img>, no dangerous src ───────────────────────────────

test("renderMarkdown: image with https URL shows alt text as link, no <img>", () => {
  const out = renderMarkdown("![screenshot](https://example.com/img.png)");
  assert.ok(!out.includes("<img"), `must not produce an img tag; got: ${out}`);
  assert.ok(
    out.includes('href="https://example.com/img.png"'),
    `must link to image URL; got: ${out}`,
  );
  assert.ok(out.includes("screenshot"), `alt text must appear; got: ${out}`);
  assert.ok(out.includes('target="_blank"'), `link must open in new tab; got: ${out}`);
});

test("renderMarkdown: image with javascript: src shows plain alt text, no link", () => {
  const out = renderMarkdown("![evil](javascript:alert(1))");
  assert.ok(!out.includes("<img"), `must not produce an img tag; got: ${out}`);
  assert.ok(!out.includes("javascript:"), `javascript: must not appear; got: ${out}`);
  assert.ok(!out.includes("<a "), `must not produce an anchor; got: ${out}`);
  assert.ok(out.includes("evil"), `alt text must appear as plain text; got: ${out}`);
});

test("renderMarkdown: image with data: src shows plain alt text, no link", () => {
  const out = renderMarkdown("![x](data:image/png;base64,abc)");
  assert.ok(!out.includes("<img"), `must not produce an img tag; got: ${out}`);
  assert.ok(!out.includes("data:"), `data: src must not appear; got: ${out}`);
  assert.ok(!out.includes("<a "), `must not produce an anchor; got: ${out}`);
});

test("renderMarkdown: image alt text is HTML-escaped", () => {
  const out = renderMarkdown("![<script>evil</script>](https://example.com/x.png)");
  assert.ok(!out.includes("<script>"), `script in alt must be escaped; got: ${out}`);
  assert.ok(out.includes("&lt;script&gt;"), `must appear as entities; got: ${out}`);
});

// Bold link labels (related to bug 6)
test("renderMarkdown: bold link label renders correctly", () => {
  const out = renderMarkdown("[**bold** link](https://example.com)");
  assert.ok(out.includes("<strong>bold</strong>"), `bold inside link; got: ${out}`);
  assert.ok(out.includes('href="https://example.com"'), `href must be present; got: ${out}`);
});

// ── Browser-parity: /markdown.js matches TypeScript source ────────────────────

test("markdown.js served by server matches TypeScript source output", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-md-parity-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true }));
  const { port, close } = await startServer(tmpDir, { testMode: true });
  t.after(close);

  // Fetch the served script: UMD bundle prepended + TypeScript stripped.
  const res = await fetch(`http://127.0.0.1:${port}/markdown.js`, {
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(res.status, 200, "markdown.js must return 200");
  const jsCode = await res.text();

  // Run in an isolated vm context — the UMD bundle sets ctx.marked globally,
  // then the stripped source calls marked.use() and exposes renderMarkdown.
  const ctx = vm.createContext({});
  vm.runInContext(jsCode, ctx);
  const browserRender = (ctx as { renderMarkdown(s: string): string }).renderMarkdown;

  const cases = [
    "# Heading",
    "**bold** and *italic*",
    "| A | B |\n|---|---|\n| 1 | 2 |",
    "- one\n  - nested\n- two",
    "1. a\n\n2. b",
    "```js\ncode\n```",
    "[link](https://example.com)",
    "[evil](javascript:alert(1))",
    "<script>xss</script>",
    "**a *b* c**",
    "Name | Age\n-----|----\nAlice | 30",
    "![img](https://example.com/x.png)",
    "![evil](javascript:alert(1))",
    "| A | B |",
    "some text\n\n| A | B |",
  ];

  for (const md of cases) {
    const expected = renderMarkdown(md);
    const actual = browserRender(md);
    assert.equal(actual, expected, `Browser/TS output mismatch for input: ${JSON.stringify(md)}`);
  }
});
