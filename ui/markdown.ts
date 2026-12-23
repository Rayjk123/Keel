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

export function inlineMd(raw: string): string {
  // Extract inline code spans before escaping.
  const codes: string[] = [];
  raw = raw.replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(esc(c));
    return "\x02C" + (codes.length - 1) + "\x02";
  });
  let s = esc(raw);
  // Bold (**text** or __text__)
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  // Safe links: [label](https?://...)
  s = s.replace(
    /\[([^\]\n]+)\]\((https?:\/\/[^)\s"<>]+)\)/g,
    (_, lbl, url) =>
      `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${lbl}</a>`,
  );
  // Restore inline code
  s = s.replace(/\x02C(\d+)\x02/g, (_, i) => `<code>${codes[i]}</code>`);
  return s;
}

export function renderMarkdown(raw: string): string {
  // 1. Extract fenced code blocks first.
  const blocks: { lang: string; code: string }[] = [];
  raw = raw.replace(/```([^\n]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    blocks.push({ lang: lang.trim(), code });
    return "\x02B" + (blocks.length - 1) + "\x02";
  });

  const lines = raw.split("\n");
  const out: string[] = [];
  let inList = false;

  for (const line of lines) {
    const bm = line.match(/^\x02B(\d+)\x02$/);
    if (bm) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      const { code } = blocks[+bm[1]];
      const safe = esc(code.replace(/\n$/, ""));
      out.push(
        `<div class="code-block"><button type="button" class="copy-btn" data-code="${esc(code)}" onclick="this.textContent='Copied!';navigator.clipboard.writeText(this.dataset.code).then(()=>setTimeout(()=>this.textContent='Copy',1500))">Copy</button><pre>${safe}</pre></div>`,
      );
      continue;
    }
    if (/^[ \t]*[-*] /.test(line)) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push("<li>" + inlineMd(line.replace(/^[ \t]*[-*] /, "")) + "</li>");
      continue;
    }
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
    if (line.trim() === "") {
      out.push("<br>");
      continue;
    }
    out.push("<p>" + inlineMd(line) + "</p>");
  }
  if (inList) out.push("</ul>");

  return out
    .join("")
    .replace(/(<br>)+/g, "<br>")
    .replace(/^<br>|<br>$/g, "");
}
