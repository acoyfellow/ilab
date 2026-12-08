const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

const escapeHtml = (text) =>
  text.replace(/<[^>\n]*>|[&<>"']/g, (m) =>
    m.length > 1
      ? m.replace(/[&<>"']/g, (c) => ESC[c]).replace(/=/g, "&#61;")
      : ESC[m]
  );

const SAFE_URL = /^(?:https?:\/\/|mailto:)/i;

const formatInline = (text) =>
  text
    .replace(/\[([^\]\n]*)\]\(([^)\s]*)\)/g, (m, label, url) =>
      SAFE_URL.test(url)
        ? `<a href="${url}" rel="noopener noreferrer" target="_blank">${label}</a>`
        : label
    )
    .replace(new RegExp("\\*\\*([^*\\n]+)\\*\\*", "g"), "<strong>$1</strong>")
    .replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
    .replace(new RegExp("\\*([^*\\n]+)\\*", "g"), "<em>$1</em>")
    .replace(/_([^_\n]+)_/g, "<em>$1</em>");

const inline = (text) =>
  text
    .split(/(`[^`\n]*`)/g)
    .map((part, i) => (i % 2 ? `<code>${part.slice(1, -1)}</code>` : formatInline(part)))
    .join("");

const isFence = (line) => /^\s*```/.test(line);

const isSeparator = (line) =>
  typeof line === "string" &&
  /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(line);

const startsBlock = (lines, i) => {
  const line = lines[i];
  if (isFence(line)) return true;
  if (/^#{1,6}\s+/.test(line)) return true;
  if (/^\s*[-*+]\s+/.test(line)) return true;
  if (/^\s*\d+[.)]\s+/.test(line)) return true;
  if (line.includes("|") && isSeparator(lines[i + 1])) return true;
  return false;
};

const cells = (row) =>
  row
    .replace(/^\s*\|/, "")
    .replace(/\|\s*$/, "")
    .split("|")
    .map((cell) => cell.trim());

export function renderMarkdown(text) {
  const lines = escapeHtml(String(text).replace(/\r\n?/g, "\n")).split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = line.match(/^\s*```(\S*)\s*$/);
    if (fence) {
      const lang = fence[1].replace(/[^\w+#.-]/g, "");
      const body = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push(
        `<div class="code"><button type="button" data-copy aria-label="Copy code">Copy</button><pre tabindex="0"><code${
          lang ? ` class="language-${lang}"` : ""
        }>${body.join("\n")}</code></pre></div>`
      );
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2].trim())}</h${level}>`);
      i++;
      continue;
    }

    if (line.includes("|") && isSeparator(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const body = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        body.push(cells(lines[i++]));
      }
      out.push(
        `<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${body
          .map((row) => `<tr>${row.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
          .join("")}</tbody></table>`
      );
      continue;
    }

    const ordered = /^\s*\d+[.)]\s+/.test(line);
    const bulleted = /^\s*[-*+]\s+/.test(line);
    if (ordered || bulleted) {
      const re = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
      const items = [];
      let match;
      while (i < lines.length && (match = lines[i].match(re))) {
        items.push(`<li>${inline(match[1])}</li>`);
        i++;
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }

    const para = [];
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) {
      para.push(lines[i++]);
    }
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }

  return out.join("\n");
}
