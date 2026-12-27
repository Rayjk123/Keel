// Safe markdown-to-HTML renderer for model output displayed in the UI.
// Security contract: all literal text from the model goes through esc();
// only fixed tags produced by this code appear in innerHTML.
// Links are allowed only with http/https schemes.
export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Split a table row into trimmed cell strings, handling leading/trailing pipes.
function parseRow(row: string): string[] {
  const cells = row.split("|");
  if (cells[0].trim() === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

// Derive per-column alignment from a separator row (e.g. |:---|:---:|---:|).
function parseAlign(row: string): string[] {
  return parseRow(row).map((c) => {
    const t = c.trim();
    const left = t.startsWith(":");
    const right = t.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return "";
  });
}

// True when every cell of a row is a valid separator cell (--- / :--- / ---: / :---:).
// Requires at least one cell so an empty row never vacuously passes.
function isSepRow(row: string): boolean {
  const cells = parseRow(row);
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c.trim()));
}

// Render a buffered set of table lines to HTML.
// Falls back to plain paragraphs if the lines don't form a valid GFM table.
function renderTable(tableLines: string[]): string {
  if (tableLines.length < 2 || !isSepRow(tableLines[1])) {
    return tableLines.map((l) => "<p>" + inlineMd(l) + "</p>").join("");
  }
  const headers = parseRow(tableLines[0]);
  const aligns = parseAlign(tableLines[1]);
  const html: string[] = ['<div class="table-wrap"><table><thead><tr>'];
  for (let i = 0; i < headers.length; i++) {
    const a = aligns[i] || "";
    html.push(`<th${a ? ` style="text-align:${a}"` : ""}>${inlineMd(headers[i])}</th>`);
  }
  html.push("</tr></thead><tbody>");
  for (let r = 2; r < tableLines.length; r++) {
    const rowStr = tableLines[r];
    if (!rowStr.trim()) continue;
    const cells = parseRow(rowStr);
    html.push("<tr>");
    for (let i = 0; i < headers.length; i++) {
      const a = aligns[i] || "";
      const cell = cells[i] ?? "";
      html.push(`<td${a ? ` style="text-align:${a}"` : ""}>${inlineMd(cell)}</td>`);
    }
    html.push("</tr>");
  }
  html.push("</tbody></table></div>");
  return html.join("");
}

export function inlineMd(raw: string): string {
  const codes: string[] = [];
  const links: string[] = [];
  // Extract inline code spans before escaping.
  raw = raw.replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(esc(c));
    return "\x02C" + (codes.length - 1) + "\x02";
  });
  // Extract links before HTML-escaping so & in URLs is never double-encoded.
  raw = raw.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s"<>]+)\)/g, (_, lbl, url) => {
    links.push(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(lbl)}</a>`);
    return "\x02L" + (links.length - 1) + "\x02";
  });
  let s = esc(raw);
  // Bold (**text** or __text__)
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  // Italic (*text* or _text_). For underscores, require a non-word boundary so
  // that identifiers like cache_read_tokens are not accidentally italicised.
  s = s.replace(/(?<!\*)\*(?!\*)([^*\n]+?)(?<!\*)\*(?!\*)/g, "<em>$1</em>");
  s = s.replace(/(?<!\w)_(?!_)([^_\n]+?)_(?!\w)/g, "<em>$1</em>");
  // Restore links and inline code.
  s = s.replace(/\x02L(\d+)\x02/g, (_, i) => links[+i]);
  s = s.replace(/\x02C(\d+)\x02/g, (_, i) => `<code>${codes[+i]}</code>`);
  return s;
}

export function renderMarkdown(raw: string): string {
  // 1. Extract closed fenced code blocks first.
  const blocks: { lang: string; code: string }[] = [];
  raw = raw.replace(/```([^\n]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    blocks.push({ lang: lang.trim(), code });
    return "\x02B" + (blocks.length - 1) + "\x02";
  });

  // 2. Detect a streaming (unclosed) fenced code block at the end.
  //    After closed blocks are extracted, any remaining line starting with ```
  //    is an unclosed fence.
  let streamingLang = "";
  let streamingCode = "";
  const rawLines = raw.split("\n");
  const fenceIdx = rawLines.findIndex((l) => l.startsWith("```"));
  if (fenceIdx !== -1) {
    streamingLang = rawLines[fenceIdx].slice(3).trim();
    streamingCode = rawLines.slice(fenceIdx + 1).join("\n");
    raw = rawLines.slice(0, fenceIdx).join("\n");
  }

  // 3. Process lines into HTML blocks.
  const lines = raw.split("\n");
  const out: string[] = [];
  let inUl = false;
  let inOl = false;
  let inBlockquote = false;
  const tableLines: string[] = [];

  const flushLists = () => {
    if (inUl) {
      out.push("</ul>");
      inUl = false;
    }
    if (inOl) {
      out.push("</ol>");
      inOl = false;
    }
  };
  const flushBlockquote = () => {
    if (inBlockquote) {
      out.push("</blockquote>");
      inBlockquote = false;
    }
  };
  const flushTable = () => {
    if (tableLines.length > 0) {
      out.push(renderTable(tableLines.slice()));
      tableLines.length = 0;
    }
  };

  for (const line of lines) {
    // Code block placeholder.
    const bm = line.match(/^\x02B(\d+)\x02$/);
    if (bm) {
      flushLists();
      flushBlockquote();
      flushTable();
      const { code } = blocks[+bm[1]];
      const safe = esc(code.replace(/\n$/, ""));
      out.push(
        `<div class="code-block"><button type="button" class="copy-btn" data-code="${esc(code)}">Copy</button><pre>${safe}</pre></div>`,
      );
      continue;
    }

    // Table line: a row of cells separated by pipes.
    if (/^\s*\|/.test(line)) {
      flushLists();
      flushBlockquote();
      tableLines.push(line);
      continue;
    }
    // Non-table line flushes any buffered table rows.
    flushTable();

    // Horizontal rule (3+ dashes, stars, or underscores, nothing else on line).
    if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(line)) {
      flushLists();
      flushBlockquote();
      out.push("<hr>");
      continue;
    }

    // ATX heading (1–6 # characters followed by a space and content).
    const hm = line.match(/^(#{1,6}) (.*)/);
    if (hm) {
      flushLists();
      flushBlockquote();
      const level = hm[1].length;
      out.push(`<h${level}>${inlineMd(hm[2])}</h${level}>`);
      continue;
    }

    // Blockquote.
    if (/^> ?/.test(line)) {
      flushLists();
      if (!inBlockquote) {
        out.push("<blockquote>");
        inBlockquote = true;
      }
      const content = line.replace(/^> ?/, "");
      if (content.trim()) out.push("<p>" + inlineMd(content) + "</p>");
      continue;
    }
    flushBlockquote();

    // Ordered list item.
    const olm = line.match(/^(\d+)\. (.*)/);
    if (olm) {
      if (inUl) {
        out.push("</ul>");
        inUl = false;
      }
      if (!inOl) {
        out.push("<ol>");
        inOl = true;
      }
      out.push("<li>" + inlineMd(olm[2]) + "</li>");
      continue;
    }

    // Unordered list item (-, *, or + with a space).
    if (/^[ \t]*[-*+] /.test(line)) {
      if (inOl) {
        out.push("</ol>");
        inOl = false;
      }
      if (!inUl) {
        out.push("<ul>");
        inUl = true;
      }
      out.push("<li>" + inlineMd(line.replace(/^[ \t]*[-*+] /, "")) + "</li>");
      continue;
    }

    // Blank line is a paragraph separator; end any open list.
    flushLists();
    if (line.trim() === "") continue;

    out.push("<p>" + inlineMd(line) + "</p>");
  }

  // Flush any still-open blocks.
  flushLists();
  flushBlockquote();
  flushTable();

  // 4. Render a streaming in-progress code block (no closing fence yet).
  if (streamingCode || streamingLang) {
    const safe = esc(streamingCode.replace(/\n$/, ""));
    out.push(
      `<div class="code-block code-block--streaming"><button type="button" class="copy-btn" data-code="${esc(streamingCode)}">Copy</button><pre>${safe}</pre></div>`,
    );
  }

  return out
    .join("")
    .replace(/(<br>)+/g, "<br>")
    .replace(/^<br>|<br>$/g, "");
}
