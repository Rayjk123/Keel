// Safe markdown-to-HTML renderer for model output displayed in the UI.
// Security contract: raw HTML from model output is escaped via the html renderer
// override; links are allowed only with http/https schemes.
// Served as /markdown.js by cli/server.ts (types stripped, marked UMD prepended).
import { marked } from "marked";

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Configure marked once: custom renderers for security + Keel styling.
marked.use({
  gfm: true,
  renderer: {
    // Block and inline HTML from model output must be escaped, not passed through.
    html(token) {
      return esc(token.text);
    },
    // Render code blocks with a Copy button inside a .code-block div.
    code(token) {
      return `<div class="code-block"><button type="button" class="copy-btn" data-code="${esc(token.text)}">Copy</button><pre>${esc(token.text)}</pre></div>`;
    },
    // Wrap tables in a scrollable div; apply column alignment.
    table(token) {
      const align = token.align;
      const hcells = token.header
        .map((cell, i) => {
          const a = align[i];
          const style = a ? ` style="text-align:${a}"` : "";
          return `<th${style}>${this.parser.parseInline(cell.tokens)}</th>`;
        })
        .join("");
      const rows = token.rows
        .map(
          (row) =>
            "<tr>" +
            row
              .map((cell, i) => {
                const a = align[i];
                const style = a ? ` style="text-align:${a}"` : "";
                return `<td${style}>${this.parser.parseInline(cell.tokens)}</td>`;
              })
              .join("") +
            "</tr>",
        )
        .join("");
      return `<div class="table-wrap"><table><thead><tr>${hcells}</tr></thead><tbody>${rows}</tbody></table></div>`;
    },
    // Allow only http/https links; block javascript:, data:, vbscript:, etc.
    link(token) {
      const href = token.href;
      const inner = this.parser.parseInline(token.tokens);
      if (!href.startsWith("http://") && !href.startsWith("https://")) {
        return inner;
      }
      return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
    },
    // Never emit <img>: show alt text as a link for http/https, plain text otherwise.
    // Blocks javascript:, data: and other dangerous src schemes; avoids loading
    // images from arbitrary URLs.
    image(token) {
      const alt = esc(token.text);
      const href = token.href;
      if (href.startsWith("http://") || href.startsWith("https://")) {
        return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${alt}</a>`;
      }
      return alt;
    },
  },
});

// Wrapper for inline Markdown processing (exposed for tests).
export function inlineMd(raw: string): string {
  return String(marked.parseInline(raw));
}

// Find the character offset of an unclosed fenced code block in raw.
// Returns -1 when every fence is closed.
function findUnclosedFence(raw: string): number {
  let inFence = false;
  let fenceStart = -1;
  let pos = 0;
  for (const line of raw.split("\n")) {
    if (!inFence && line.startsWith("```")) {
      inFence = true;
      fenceStart = pos;
    } else if (inFence && line.startsWith("```")) {
      inFence = false;
      fenceStart = -1;
    }
    pos += line.length + 1;
  }
  return inFence ? fenceStart : -1;
}

// Return the char offset of trailing table-header rows at the end of raw that
// have no separator row following them (i.e. a streaming/partial table). Returns
// -1 when the last pipe-line block already has a separator (marked handles it),
// or when there are no trailing pipe lines.
function findStreamingTableHeader(raw: string): number {
  const lines = raw.split("\n");
  let last = lines.length - 1;
  while (last >= 0 && lines[last].trim() === "") last--;
  if (last < 0) return -1;
  const lastLine = lines[last].trim();
  if (!lastLine.startsWith("|")) return -1;
  // A separator row looks like |---|---| — if the last line is one, the table is
  // complete and marked will handle it correctly.
  if (/^\|[\s:]*-/.test(lastLine)) return -1;
  // Walk backward over consecutive pipe lines (not separators).
  let first = last;
  while (first > 0) {
    const prev = lines[first - 1].trim();
    if (!prev.startsWith("|")) break;
    if (/^\|[\s:]*-/.test(prev)) return -1; // separator in block → complete table
    first--;
  }
  return lines.slice(0, first).join("\n").length + (first > 0 ? 1 : 0);
}

export function renderMarkdown(raw: string): string {
  // Handle streaming: when a fenced code block has opened but not yet closed,
  // render the partial block ourselves rather than passing it to marked.
  const fenceStart = findUnclosedFence(raw);
  let mainRaw = raw;
  let streamingHtml = "";
  if (fenceStart !== -1) {
    mainRaw = raw.slice(0, fenceStart);
    const fenceContent = raw.slice(fenceStart);
    const firstNewline = fenceContent.indexOf("\n");
    const streamCode = firstNewline === -1 ? "" : fenceContent.slice(firstNewline + 1);
    streamingHtml = `<div class="code-block code-block--streaming"><button type="button" class="copy-btn" data-code="${esc(streamCode)}">Copy</button><pre>${esc(streamCode.replace(/\n$/, ""))}</pre></div>`;
  }
  // Hide a trailing partial table header (no separator row yet) so the user
  // doesn't see a brief flash of raw `| col | col |` text before the separator
  // arrives on the next streaming frame.
  const tableHeaderStart = findStreamingTableHeader(mainRaw);
  if (tableHeaderStart !== -1) {
    mainRaw = mainRaw.slice(0, tableHeaderStart);
  }
  return String(marked.parse(mainRaw)) + streamingHtml;
}
