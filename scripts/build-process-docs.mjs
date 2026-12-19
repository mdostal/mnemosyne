#!/usr/bin/env node
// build-process-docs.mjs — render the curated design/process story into docs/process/.
//
//   node scripts/build-process-docs.mjs           # (re)write docs/process/
//   node scripts/build-process-docs.mjs --check   # exit 1 if docs/process/ is stale
//
// What gets published is listed in scripts/process-docs.config.mjs. Markdown
// is rendered into the same chrome as docs/reference/*.html (tokens.css,
// mnemosyne.css, theme button, motion); HTML mockups are copied verbatim.
// GitHub Pages serves docs/ from main, so the output is committed and every
// push to main redeploys it. Zero dependencies on purpose: the docs site has
// no build step besides this one.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..");
export const OUT_DIR = path.join(ROOT, "docs", "process");
const REPO_URL = "https://github.com/mdostal/mnemosyne";
const BLOB = `${REPO_URL}/blob/main/`;
const RAW = "https://raw.githubusercontent.com/mdostal/mnemosyne/main/";

// ---------------------------------------------------------------- markdown

export function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Inline spans: code, images, links, bold, italic. `link` maps a raw href to
// the href to emit (relative .md links become site pages or GitHub links).
function inline(text, link) {
  const slots = [];
  const keep = (html) => `\u0000${slots.push(html) - 1}\u0000`;
  let s = text.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, _t, code) => keep(`<code>${escapeHtml(code.trim())}</code>`));
  s = s.replace(/<(https?:\/\/[^\s>]+)>/g, (_, u) => keep(`<a href="${escapeHtml(u)}">${escapeHtml(u)}</a>`));
  s = escapeHtml(s);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, alt, u) =>
    keep(`<img src="${escapeHtml(link(unescapeHtml(u), true))}" alt="${alt}" loading="lazy">`));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, label, u) =>
    `<a href="${escapeHtml(link(unescapeHtml(u), false))}">${label}</a>`);
  s = s.replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+?)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?!\w)/g, "$1<em>$2</em>").replace(/(^|[^_\w])_(?!\s)([^_]+?)_(?!\w)/g, "$1<em>$2</em>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[Number(i)]);
}

function unescapeHtml(s) {
  return s.replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
}

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
const splitRow = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
const startsBlock = (l, next) =>
  /^\s*(```|~~~)/.test(l) || /^#{1,6}\s/.test(l) || /^\s*>/.test(l) || LIST_RE.test(l) ||
  /^\s*([-*_])(\s*\1){2,}\s*$/.test(l) || (l.trim().startsWith("|") && next !== undefined && isTableSep(next));

export function renderMarkdown(md, link = (u) => u) {
  const lines = md.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = line.match(/^\s*(```|~~~)\s*([\w+-]*)/);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++;
      const cls = fence[2] ? ` class="language-${fence[2]}"` : "";
      out.push(`<pre><code${cls}>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }

    const h = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) {
      const level = h[1].length;
      const id = h[2].toLowerCase().replace(/`|\*|_/g, "").replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-");
      out.push(`<h${level} id="${id}">${inline(h[2], link)}</h${level}>`);
      i++;
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push("<hr>"); i++; continue; }

    if (/^\s*>/.test(line)) {
      const body = [];
      while (i < lines.length && lines[i].trim() && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push(`<blockquote>\n${renderMarkdown(body.join("\n"), link)}\n</blockquote>`);
      continue;
    }

    if (line.trim().startsWith("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : ""));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) rows.push(splitRow(lines[i++]));
      const cell = (tag, c, j) => `<${tag}${aligns[j] ? ` style="text-align:${aligns[j]}"` : ""}>${inline(c, link)}</${tag}>`;
      out.push(
        `<table>\n<thead><tr>${head.map((c, j) => cell("th", c, j)).join("")}</tr></thead>\n<tbody>\n` +
          rows.map((r) => `<tr>${head.map((_, j) => cell("td", r[j] ?? "", j)).join("")}</tr>`).join("\n") +
          `\n</tbody>\n</table>`,
      );
      continue;
    }

    const li = line.match(LIST_RE);
    if (li) {
      const indent = li[1].length;
      const ordered = /\d/.test(li[2]);
      const items = [];
      let loose = false;
      while (i < lines.length) {
        const m = lines[i].match(LIST_RE);
        if (m && m[1].length === indent && /\d/.test(m[2]) === ordered) {
          items.push([m[3]]);
          i++;
          continue;
        }
        if (!items.length) break;
        if (!lines[i].trim()) {
          // A blank line continues the list only if more of it follows.
          let j = i;
          while (j < lines.length && !lines[j].trim()) j++;
          const nm = j < lines.length && lines[j].match(LIST_RE);
          const contIndent = j < lines.length ? lines[j].match(/^\s*/)[0].length : 0;
          if (j < lines.length && ((nm && nm[1].length === indent && /\d/.test(nm[2]) === ordered) || contIndent > indent)) {
            if (!nm || nm[1].length === indent) loose = true;
            items[items.length - 1].push("");
            i = j;
            continue;
          }
          break;
        }
        const lead = lines[i].match(/^\s*/)[0].length;
        const m2 = lines[i].match(LIST_RE);
        if (lead > indent || (!m2 && !startsBlock(lines[i], lines[i + 1]))) {
          items[items.length - 1].push(lines[i].slice(Math.min(lead, indent + 2)));
          i++;
          continue;
        }
        break;
      }
      const tag = ordered ? "ol" : "ul";
      const start = ordered && parseInt(li[2], 10) !== 1 ? ` start="${parseInt(li[2], 10)}"` : "";
      const body = items.map((it) => {
        const minLead = Math.min(...it.slice(1).filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length), Infinity);
        const text = [it[0], ...it.slice(1).map((l) => (minLead === Infinity ? l : l.slice(minLead)))].join("\n");
        let html = renderMarkdown(text, link);
        if (!loose) html = html.replace(/^<p>([\s\S]*?)<\/p>/, "$1");
        return `<li>${html}</li>`;
      });
      out.push(`<${tag}${start}>\n${body.join("\n")}\n</${tag}>`);
      continue;
    }

    const para = [];
    while (i < lines.length && lines[i].trim() && (para.length === 0 || !startsBlock(lines[i], lines[i + 1]))) para.push(lines[i++].trim());
    out.push(`<p>${inline(para.join("\n"), link)}</p>`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------- site chrome

const BRAND_MARK =
  '<svg class="brand-mark" viewBox="0 0 64 64" aria-hidden="true"><g fill="currentColor"><rect x="21.5" y="7" width="21" height="4" rx="1.2"/><path d="M25.2 10.5h13.6l-.9 7.3c4.9 1.5 8.3 4 8.3 8.2V32c-.4 6.1-4.2 12.4-7.4 19.2H25.2C22 44.4 18.2 38.1 17.8 32v-6c0-4.2 3.4-6.7 8.3-8.2Z"/><rect x="24.2" y="50.6" width="15.6" height="5.6" rx="1.2"/></g><g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M25.8 14.2c-5.8-1-10.2 1.2-9.6 5.4.4 3 2.2 4.8 3.6 6"/><path d="M38.2 14.2c5.8-1 10.2 1.2 9.6 5.4-.4 3-2.2 4.8-3.6 6"/></g></svg>';

function page({ root, title, description, crumbs, body }) {
  const crumb = crumbs.map(([label, href]) => (href ? `<a href="${href}">${escapeHtml(label)}</a>` : escapeHtml(label))).join(" / ");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Mnemosyne Process</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="icon" href="${root}assets/favicon.svg" type="image/svg+xml">
<link rel="icon" href="${root}assets/favicon-32.png" sizes="32x32" type="image/png">
<link rel="stylesheet" href="${root}assets/tokens.css">
<link rel="stylesheet" href="${root}assets/mnemosyne.css">
<link rel="stylesheet" href="${root}assets/motion-kit.css">
<script>try{var t=localStorage.getItem('mnemosyne-theme');if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t)}catch(e){}</script>
<style>
.process-steps { display: flex; flex-wrap: wrap; gap: 0.4rem; list-style: none; padding: 0; margin: var(--space-3) 0; }
.process-steps li { font-size: 0.85rem; padding: 0.2rem 0.65rem; border: 1px solid var(--border); border-radius: 999px; background: var(--sunk); }
.process-steps li + li::before { content: "→ "; color: var(--accent); }
.process-status { font-weight: 600; color: var(--accent); }
.process-shots { display: grid; gap: var(--space-3); grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); margin: var(--space-4) 0; }
.process-shots figure { margin: 0; }
.process-shots img { width: 100%; height: auto; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--sunk); }
.process-shots figcaption { font-size: 0.85rem; color: var(--muted); margin-top: 0.3rem; }
.doc-content img { max-width: 100%; height: auto; }
.source-note { font-size: 0.9rem; color: var(--muted); }
</style>
</head>
<body>

<nav>
  <div class="wrap">
    <a class="brand" href="${root}index.html">${BRAND_MARK} Mnemosyne</a>
    <div class="links">
      <a href="${root}reference/index.html">Docs</a>
      <a href="${root}process/index.html" aria-current="page">Process</a>
      <a href="${root}quickstart.html">Quickstart</a>
      <a class="gh-cta" href="${REPO_URL}">GitHub</a>
      <button class="theme-btn" type="button" data-theme-btn aria-label="Colour theme: auto. Change theme">
        <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><circle cx="10" cy="10" r="7.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10 2.75a7.25 7.25 0 0 1 0 14.5z" fill="currentColor"/></svg>
        <span class="lbl">Theme: auto</span>
      </button>
    </div>
  </div>
</nav>

<div class="page-header">
  <div class="wrap">
    <div>
      <div class="breadcrumb">${crumb}</div>
      <h1>${escapeHtml(title)}</h1>
    </div>
  </div>
</div>

<div class="doc-content">

${body}

</div>

<footer>
  <div class="wrap">
    <p>Mnemosyne · MIT License</p>
    <div class="foot-links">
      <a href="${REPO_URL}">GitHub</a>
      <a href="${BLOB}CHANGELOG.md">Changelog</a>
      <a href="https://tools.mdostal.com">More tools</a>
    </div>
  </div>
</footer>

<script type="module" src="${root}assets/motion.js"></script>
</body>
</html>
`;
}

// ---------------------------------------------------------------- build

const slug = (p) => path.basename(p).replace(/\.[^.]+$/, "");

// Builds every output file in memory: Map<repo-relative docs/process path, contents>.
export async function buildProcessDocs(config) {
  if (!config) config = (await import(pathToFileURL(path.join(__dirname, "process-docs.config.mjs")).href)).default;
  const files = new Map();
  const published = new Map(); // repo-relative source -> path relative to docs/process/

  for (const t of config.topics) {
    for (const d of t.docs ?? []) published.set(d.src, `${t.id}/${slug(d.src)}.html`);
    for (const m of t.mockups ?? []) published.set(m.src, `${t.id}/mockups/${slug(m.src)}.html`);
  }

  // Rewrites a link found in `src` so it works from `outRel` on the site.
  const linker = (src, outRel) => (href, isImage) => {
    if (/^([a-z]+:|#|\/\/)/i.test(href)) return href;
    const [p, hash = ""] = href.split("#");
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(src), p));
    const frag = hash ? `#${hash}` : "";
    if (published.has(target)) return path.posix.relative(path.posix.dirname(outRel), published.get(target)) + frag;
    if (target.startsWith("..")) return href;
    return (isImage ? RAW : BLOB) + target + frag;
  };

  for (const t of config.topics) {
    for (const d of t.docs ?? []) {
      const abs = path.join(ROOT, d.src);
      if (!existsSync(abs)) throw new Error(`process-docs: missing source ${d.src}`);
      const outRel = published.get(d.src);
      // Drop the source's own H1: the page header already carries the title.
      const md = readFileSync(abs, "utf8").replace(/^\s*#\s+.*\n/, "");
      const body =
        `<p class="source-note">Source: <a href="${BLOB}${d.src}"><code>${escapeHtml(d.src)}</code></a> · part of the <a href="../index.html#${t.id}">${escapeHtml(t.title)}</a> design pass.</p>\n\n` +
        renderMarkdown(md, linker(d.src, outRel));
      files.set(outRel, page({
        root: "../../",
        title: d.title,
        description: `${t.title} design pass: ${d.title}.`,
        crumbs: [["Home", "../../index.html"], ["Process", "../index.html"], [t.title, `../index.html#${t.id}`], [d.title]],
        body,
      }));
    }
    for (const m of t.mockups ?? []) {
      const abs = path.join(ROOT, m.src);
      if (!existsSync(abs)) throw new Error(`process-docs: missing source ${m.src}`);
      files.set(published.get(m.src), readFileSync(abs, "utf8"));
    }
    for (const img of t.images ?? []) {
      if (!existsSync(path.join(ROOT, img.src))) throw new Error(`process-docs: missing image ${img.src}`);
    }
  }

  const sections = config.topics.map((t) => {
    const steps = t.process.map((s) => `<li>${escapeHtml(s)}</li>`).join("");
    const shots = (t.images ?? []).length
      ? `<div class="process-shots">\n${t.images.map((im) => `  <figure><a href="${RAW}${im.src}"><img src="${RAW}${im.src}" alt="${escapeHtml(im.alt)}" loading="lazy"></a><figcaption>${escapeHtml(im.alt)}</figcaption></figure>`).join("\n")}\n</div>`
      : "";
    const card = (href, tag, title, desc) =>
      `  <a class="doc-card" href="${href}">\n    <div class="doc-tag">${tag}</div>\n    <div class="doc-title">${escapeHtml(title)}</div>${desc ? `\n    <p class="doc-desc">${escapeHtml(desc)}</p>` : ""}\n  </a>`;
    const cards = [
      ...(t.mockups ?? []).map((m) => card(published.get(m.src), "live mockup", m.title, m.note)),
      ...(t.docs ?? []).map((d) => card(published.get(d.src), "write-up", d.title)),
    ];
    return `<h2 id="${t.id}">${escapeHtml(t.title)}</h2>

<p><span class="process-status">${escapeHtml(t.status)}</span> · ${escapeHtml(t.date)}</p>

<ol class="process-steps">${steps}</ol>

<p>${escapeHtml(t.summary)}</p>

${shots}

<div class="doc-index">
${cards.join("\n")}
</div>`;
  });

  files.set("index.html", page({
    root: "../",
    title: "Process / Design",
    description: "How Mnemosyne's design decisions were made: options, lens-panel reviews, finalists and picks.",
    crumbs: [["Home", "../index.html"], ["Process"]],
    body: `<p>${escapeHtml(config.intro)}</p>

<p>Raw trail: <a href="${REPO_URL}/tree/main/.pHive/design"><code>.pHive/design/</code></a> (index: <a href="${BLOB}.pHive/design/index.yaml"><code>index.yaml</code></a>). Usage docs live under <a href="../reference/index.html">Docs</a>.</p>

${sections.join("\n\n")}`,
  }));

  return files;
}

function listFiles(dir, base = dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const abs = path.join(dir, name);
    return statSync(abs).isDirectory() ? listFiles(abs, base) : [path.relative(base, abs).split(path.sep).join("/")];
  });
}

// Returns the list of problems (stale, missing or extra files); empty = in sync.
export function diffProcessDocs(files, outDir = OUT_DIR) {
  const problems = [];
  for (const [rel, content] of files) {
    const abs = path.join(outDir, rel);
    if (!existsSync(abs)) problems.push(`missing: docs/process/${rel}`);
    else if (readFileSync(abs, "utf8") !== content) problems.push(`stale: docs/process/${rel}`);
  }
  for (const rel of listFiles(outDir)) if (!files.has(rel)) problems.push(`extra: docs/process/${rel}`);
  return problems;
}

export function writeProcessDocs(files, outDir = OUT_DIR) {
  rmSync(outDir, { recursive: true, force: true });
  for (const [rel, content] of files) {
    const abs = path.join(outDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = await buildProcessDocs();
  if (process.argv.includes("--check")) {
    const problems = diffProcessDocs(files);
    if (problems.length) {
      console.error(`docs/process/ is out of date (run \`npm run docs:process\`):\n  ${problems.join("\n  ")}`);
      process.exit(1);
    }
    console.log(`docs/process/ is up to date (${files.size} files).`);
  } else {
    writeProcessDocs(files);
    console.log(`wrote ${files.size} files to docs/process/`);
  }
}
