// Tests for the UI markdown renderer. Covers both correct rendering and
// hostile inputs that must never produce live script execution or links
// to disallowed schemes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown, inlineMd, esc } from "../ui/markdown.ts";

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
