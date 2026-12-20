import { type Raw, raw } from './render.js';

// Scholarly-journal baseline stylesheet for the zero-JS read-only web.
// Editorial serif headings + readable humanist sans body + monospace
// metadata/code on a subtle warm-archival-paper palette, with hairline
// lineage-tree connectors, semantic status badges, responsive tables,
// and clean print styling for manuscripts.
const CSS = `
:root {
  --fg: #1b222c;
  --fg-muted: #525d6b;
  --bg: #f8f7f3;
  --bg-card: #ffffff;
  --bg-subtle: #f1efe8;
  --rule: #dedad0;
  --rule-strong: #c4beb0;
  --link: #1d4b82;
  --link-hover: #123158;
  --accent: #7a4c1d;
  --ok: #1f6b48;
  --ok-bg: #eef7f2;
  --ok-border: #bddcc9;
  --warn: #8a5614;
  --warn-bg: #fdf6e9;
  --warn-border: #ebd1a7;
  --danger: #9c2b2b;
  --danger-bg: #fcf0f0;
  --danger-border: #e8bcbc;
  --neutral-bg: #f0eee9;
  --mono: ui-monospace, "SF Mono", "Menlo", "Consolas", monospace;
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --serif: ui-serif, "Iowan Old Style", "Palatino Linotype", "Book Antiqua", "Charter", Georgia, serif;
  --max-w: 50rem;
}

* { box-sizing: border-box; }

html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: var(--sans);
  font-size: 16px;
  line-height: 1.62;
  -webkit-font-smoothing: antialiased;
}

a {
  color: var(--link);
  text-decoration: underline;
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
}
a:hover { color: var(--link-hover); }
a:focus-visible, summary:focus-visible {
  outline: 2px solid var(--link);
  outline-offset: 2px;
  border-radius: 3px;
}

/* Masthead & footer */
header.site {
  border-bottom: 1px solid var(--rule);
  background: var(--bg-card);
}
.site-head-inner {
  max-width: var(--max-w);
  margin: 0 auto;
  padding: 1.1rem 1.25rem;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.75rem 1.5rem;
}
.site-brand-block {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}
header.site .brand {
  font-family: var(--serif);
  font-size: 1.35rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--fg);
  text-decoration: none;
  line-height: 1.15;
}
header.site .tagline {
  color: var(--fg-muted);
  font-size: 0.82rem;
}
nav.site-nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 1.15rem;
  font-size: 0.9rem;
}
nav.site-nav a {
  color: var(--fg);
  text-decoration: none;
  font-weight: 500;
  padding-bottom: 2px;
  border-bottom: 1px solid transparent;
}
nav.site-nav a:hover {
  color: var(--link);
  border-bottom-color: var(--link);
}

main {
  max-width: var(--max-w);
  margin: 0 auto;
  padding: 2.25rem 1.25rem 5rem;
}

footer.site {
  border-top: 1px solid var(--rule);
  background: var(--bg-card);
  font-size: 0.82rem;
  color: var(--fg-muted);
}
.site-foot-inner {
  max-width: var(--max-w);
  margin: 0 auto;
  padding: 1.25rem;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.5rem 1.25rem;
}
footer.site a { color: var(--fg-muted); }
footer.site a:hover { color: var(--fg); }

/* Typography */
h1, h2, h3 {
  font-family: var(--serif);
  color: var(--fg);
  font-weight: 600;
  letter-spacing: -0.01em;
}
h1 {
  font-size: 1.95rem;
  line-height: 1.22;
  margin: 0.75rem 0 0.5rem;
}
h2 {
  font-size: 1.25rem;
  line-height: 1.3;
  margin: 2.35rem 0 0.75rem;
  padding-bottom: 0.35rem;
  border-bottom: 1px solid var(--rule);
}
h3 {
  font-family: var(--sans);
  font-size: 0.95rem;
  font-weight: 600;
  margin: 0 0 0.4rem;
}

p {
  margin: 0.5rem 0 1rem;
  max-width: 68ch;
}
.lede {
  font-size: 1.08rem;
  line-height: 1.6;
  color: var(--fg-muted);
  margin: 0.4rem 0 1.25rem;
}
.muted { color: var(--fg-muted); }
.empty {
  color: var(--fg-muted);
  font-style: italic;
}

code {
  font-family: var(--mono);
  font-size: 0.86em;
  background: var(--bg-subtle);
  padding: 0.1rem 0.32rem;
  border-radius: 3px;
}

/* Breadcrumbs & badges */
.crumb {
  font-size: 0.85rem;
  color: var(--fg-muted);
  margin-bottom: 0.5rem;
}
.crumb a { color: var(--fg-muted); text-decoration: none; }
.crumb a:hover { color: var(--link); text-decoration: underline; }

.page-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  margin-top: 0.4rem;
}

.node-kind, .frontier-kind, .badge {
  display: inline-block;
  font-family: var(--mono);
  font-size: 0.73rem;
  font-weight: 500;
  letter-spacing: 0.02em;
  padding: 0.12rem 0.48rem;
  border-radius: 4px;
  border: 1px solid var(--rule);
  background: var(--bg-subtle);
  color: var(--accent);
  vertical-align: middle;
}
.badge-anchor { color: #6c4316; background: #faf4ea; border-color: #e6d2b3; }
.badge-excerpt { color: #1d4b82; background: #eef4fb; border-color: #c5d9ef; }
.badge-synthesis { color: #1f6b48; background: var(--ok-bg); border-color: var(--ok-border); }
.badge-open_question { color: #5b3d82; background: #f4effb; border-color: #d8c8ec; }
.badge-supersedes, .badge-change_of_home { color: var(--warn); background: var(--warn-bg); border-color: var(--warn-border); }
.badge-membership, .badge-sub_topic { color: var(--link); background: #eef4fb; border-color: #c5d9ef; }
.badge-warn, .badge-staged { color: var(--warn); background: var(--warn-bg); border-color: var(--warn-border); }
.badge-danger { color: var(--danger); background: var(--danger-bg); border-color: var(--danger-border); }

.status-pill, .decision-pill, .tier-pill {
  display: inline-block;
  font-family: var(--sans);
  font-size: 0.76rem;
  font-weight: 600;
  letter-spacing: 0.01em;
  padding: 0.12rem 0.55rem;
  border-radius: 999px;
  border: 1px solid var(--rule);
  background: var(--neutral-bg);
  color: var(--fg-muted);
  vertical-align: middle;
}
.status-active, .status-accepted, .decision-accept, .tier-contributing {
  color: var(--ok);
  background: var(--ok-bg);
  border-color: var(--ok-border);
}
.status-staged, .status-orphan, .decision-revise, .tier-quiet {
  color: var(--warn);
  background: var(--warn-bg);
  border-color: var(--warn-border);
}
.status-rejected, .status-unresolvable, .decision-reject {
  color: var(--danger);
  background: var(--danger-bg);
  border-color: var(--danger-border);
}
.status-superseded, .status-unresolved-archived, .tier-none {
  color: var(--fg-muted);
  background: var(--neutral-bg);
  border-color: var(--rule);
}

.node-id, .frontier-id {
  font-family: var(--mono);
  font-size: 0.8rem;
  color: var(--fg-muted);
  overflow-wrap: anywhere;
}

/* Counters & instance summary */
.counters {
  display: flex;
  flex-wrap: wrap;
  gap: 1.25rem 2rem;
  margin: 1.15rem 0 1.5rem;
  padding: 0.9rem 1.15rem;
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-radius: 6px;
}
.counters > div {
  display: flex;
  flex-direction: column;
  min-width: 6.5rem;
}
.counters .num {
  font-family: var(--serif);
  font-size: 1.55rem;
  font-weight: 700;
  line-height: 1.1;
  color: var(--fg);
}
.counters .num-date {
  font-family: var(--mono);
  font-size: 1.05rem;
  padding-top: 0.28rem;
}
.counters .label {
  font-size: 0.78rem;
  color: var(--fg-muted);
  margin-top: 0.22rem;
}

/* 4-step Claim Graph strip */
.steps-strip {
  list-style: none;
  padding: 0;
  margin: 0.9rem 0 0;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0.85rem;
}
.steps-strip > li {
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-radius: 6px;
  padding: 0.9rem 0.95rem;
}
.step-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.55rem;
  height: 1.55rem;
  border-radius: 999px;
  background: var(--bg-subtle);
  border: 1px solid var(--rule-strong);
  font-family: var(--mono);
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--fg);
  margin-bottom: 0.45rem;
}
.step-title {
  font-family: var(--serif);
  font-size: 1rem;
  font-weight: 600;
  line-height: 1.25;
  margin-bottom: 0.3rem;
}
.step-desc {
  font-size: 0.84rem;
  line-height: 1.5;
  color: var(--fg-muted);
  margin: 0;
}

/* Causes & sub-topics on home page */
.cause-list, .sub-topic-list, .frontier-list, .node-list {
  list-style: none;
  padding: 0;
  margin: 0;
}
.cause-card {
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-radius: 6px;
  padding: 1.15rem 1.25rem;
  margin-bottom: 1rem;
}
.cause-name {
  font-family: var(--serif);
  font-size: 1.3rem;
  font-weight: 600;
  color: var(--fg);
}
.cause-desc {
  color: var(--fg-muted);
  margin: 0.25rem 0 0.75rem;
  font-size: 0.95rem;
}
.cause-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem 1.1rem;
  font-size: 0.83rem;
  color: var(--fg-muted);
  padding: 0.55rem 0;
  border-top: 1px solid var(--rule);
  border-bottom: 1px solid var(--rule);
  margin-bottom: 0.7rem;
}
.cause-stats strong { color: var(--fg); font-weight: 600; }

.sub-topic-list.compact > li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.38rem 0;
  border-bottom: 1px dashed var(--rule);
}
.sub-topic-list.compact > li:last-child { border-bottom: none; padding-bottom: 0; }
.sub-topic-name { font-weight: 600; }
.subtle-link {
  font-size: 0.84rem;
  color: var(--fg-muted);
  text-decoration: none;
}
.subtle-link:hover { color: var(--link); text-decoration: underline; }

/* Multi-client onboarding */
.client-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.9rem;
  margin: 1rem 0;
}
.client-card {
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-radius: 6px;
  padding: 0.95rem 1.05rem;
  min-width: 0;
}
.client-note {
  font-size: 0.86rem;
  color: var(--fg-muted);
  margin: 0.35rem 0 0;
}
pre.cmd {
  font-family: var(--mono);
  font-size: 0.8rem;
  line-height: 1.48;
  background: var(--bg-subtle);
  border: 1px solid var(--rule);
  border-radius: 4px;
  padding: 0.6rem 0.75rem;
  margin: 0.5rem 0;
  overflow-x: auto;
  color: var(--fg);
}
.connect .mcp-note {
  font-size: 0.88rem;
  color: var(--fg-muted);
  margin-top: 0.9rem;
}

/* Scope query & action links */
.scope-query {
  font-family: var(--mono);
  font-size: 0.85rem;
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-radius: 4px;
  padding: 0.32rem 0.6rem;
  display: inline-block;
  overflow-wrap: anywhere;
}
.manuscript-link {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
  margin: 0.75rem 0 1.25rem;
}
.action-link {
  display: inline-block;
  font-weight: 600;
  font-size: 0.92rem;
  padding: 0.42rem 0.85rem;
  border-radius: 5px;
  border: 1px solid var(--link);
  background: var(--link);
  color: #ffffff;
  text-decoration: none;
}
.action-link:hover {
  background: var(--link-hover);
  border-color: var(--link-hover);
  color: #ffffff;
}
.action-secondary {
  background: var(--bg-card);
  color: var(--link);
  border-color: var(--rule-strong);
  font-weight: 500;
}
.action-secondary:hover {
  background: var(--bg-subtle);
  color: var(--link-hover);
  border-color: var(--link);
}

/* Export toolbar */
.export-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  margin: 1rem 0 1.5rem;
  padding: 0.65rem 0.85rem;
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-radius: 6px;
}
.export-label {
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--fg-muted);
  margin-right: 0.25rem;
}
.export-btn {
  display: inline-block;
  font-family: var(--mono);
  font-size: 0.8rem;
  padding: 0.26rem 0.62rem;
  border-radius: 4px;
  border: 1px solid var(--rule-strong);
  background: var(--bg-subtle);
  color: var(--fg);
  text-decoration: none;
}
.export-btn:hover {
  border-color: var(--link);
  color: var(--link);
  background: var(--bg-card);
}
.export-feed {
  margin-left: auto;
}

/* Bibliographic cards & external refs */
.bib-card, .payload-card {
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-left: 3px solid var(--accent);
  border-radius: 6px;
  padding: 0.95rem 1.1rem;
  margin: 0.75rem 0 1rem;
}
.payload-card { border-left-color: var(--link); }
.payload-content {
  font-family: var(--serif);
  font-size: 1.05rem;
  margin-top: 0;
}
.payload-meta {
  font-size: 0.88rem;
  color: var(--fg-muted);
  margin: 0.5rem 0 0;
}
.bib-title {
  font-family: var(--serif);
  font-size: 1.12rem;
  font-weight: 600;
  line-height: 1.35;
  color: var(--fg);
}
.bib-authors {
  font-size: 0.92rem;
  color: var(--fg);
  margin-top: 0.3rem;
}
.bib-venue {
  font-size: 0.9rem;
  color: var(--fg-muted);
  margin-top: 0.15rem;
}
.bib-meta {
  font-size: 0.84rem;
  color: var(--fg-muted);
  margin-top: 0.55rem;
  padding-top: 0.5rem;
  border-top: 1px dashed var(--rule);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem 0.5rem;
}
.ext-ref {
  font-family: var(--mono);
  font-size: 0.82rem;
  padding: 0.08rem 0.42rem;
  border-radius: 4px;
  border: 1px solid var(--rule-strong);
  background: var(--bg-subtle);
  text-decoration: none;
}
.ext-ref:hover {
  border-color: var(--link);
  background: var(--bg-card);
}

/* Quoted spans */
.excerpt-span {
  font-family: var(--serif);
  font-style: italic;
  font-size: 1.04rem;
  border-left: 3px solid var(--accent);
  background: var(--bg-card);
  padding: 0.55rem 0.95rem;
  margin: 0.65rem 0;
  color: var(--fg);
  border-radius: 0 4px 4px 0;
}

/* Visual Claim & Evidence Lineage Trees (zero-JS semantic HTML) */
.lineage-tree, .lineage-branch {
  list-style: none;
  margin: 0;
  padding: 0;
}
.lineage-tree > li {
  margin-bottom: 0.85rem;
}
.lineage-branch {
  margin-left: 1.05rem;
  padding-left: 1.1rem;
  border-left: 1px solid var(--rule-strong);
  margin-top: 0.45rem;
}
.lineage-branch > li {
  position: relative;
  margin: 0.45rem 0;
}
.lineage-branch > li::before {
  content: "";
  position: absolute;
  left: -1.1rem;
  top: 0.95rem;
  width: 0.9rem;
  border-top: 1px solid var(--rule-strong);
}
.lineage-card {
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-radius: 6px;
  padding: 0.65rem 0.85rem;
}
.lineage-anchor {
  border-left: 3px solid var(--accent);
}
.lineage-details > summary {
  cursor: pointer;
  list-style: none;
}
.lineage-details > summary::-webkit-details-marker { display: none; }
.lineage-details > summary::after {
  content: "−";
  float: right;
  font-family: var(--mono);
  font-size: 0.85rem;
  color: var(--fg-muted);
  margin-left: 0.5rem;
}
.lineage-details:not([open]) > summary::after {
  content: "+";
}
.lineage-line {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.4rem 0.55rem;
}
.lineage-title {
  font-weight: 600;
  text-decoration: none;
  color: var(--fg);
}
.lineage-title:hover { color: var(--link); text-decoration: underline; }
.lineage-key {
  font-family: var(--mono);
  font-size: 0.8rem;
  color: var(--fg-muted);
}
.lineage-meta, .lineage-sub {
  font-size: 0.84rem;
  color: var(--fg-muted);
  margin-top: 0.25rem;
}
.lineage-count {
  font-family: var(--mono);
  font-size: 0.75rem;
  color: var(--fg-muted);
}
.lineage-quote {
  font-family: var(--serif);
  font-style: italic;
  font-size: 0.93rem;
  margin: 0.4rem 0 0.1rem;
  padding: 0.25rem 0 0.25rem 0.65rem;
  border-left: 2px solid var(--rule-strong);
  color: var(--fg);
}

/* Lists: nodes, frontier, provenance, neighbors, tiers, votes */
.node-list > li, .frontier-list > li, .provenance > li, .tier-list > li {
  padding: 0.6rem 0;
  border-bottom: 1px dashed var(--rule);
}
.node-list > li:last-child, .frontier-list > li:last-child,
.provenance > li:last-child, .tier-list > li:last-child {
  border-bottom: none;
}
.provenance, .tier-list, .edge-list, .vote-list {
  list-style: none;
  padding: 0;
  margin: 0;
}
.node-row-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
}
.node-bib-title {
  font-family: var(--serif);
  font-weight: 600;
  margin-top: 0.2rem;
}
.node-content {
  display: block;
  margin-top: 0.2rem;
  color: var(--fg);
}

.neighbor-card, .vote-card {
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-radius: 6px;
  padding: 0.75rem 0.95rem;
  margin-bottom: 0.6rem;
}
.neighbor-rel {
  font-size: 0.82rem;
  margin-bottom: 0.25rem;
}
.edge-kind {
  font-family: var(--mono);
  font-size: 0.78rem;
  color: var(--accent);
  font-weight: 600;
}
.edge-arrow {
  color: var(--fg-muted);
  margin: 0 0.2rem;
  font-family: var(--mono);
}
.neighbor-target {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.45rem;
}
.neighbor-link { font-weight: 600; }
.neighbor-sub, .neighbor-meta {
  font-size: 0.85rem;
  color: var(--fg-muted);
  margin-top: 0.25rem;
}

/* Cite this node disclosure */
.cite-box {
  margin-top: 2rem;
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-radius: 6px;
  padding: 0.75rem 1rem;
}
.cite-box > summary {
  cursor: pointer;
  font-weight: 600;
  font-size: 0.92rem;
  color: var(--link);
}
.cite-content {
  margin-top: 0.75rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--rule);
}
.cite-field { margin-bottom: 0.75rem; }
.cite-field:last-child { margin-bottom: 0; }
.cite-label {
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--fg-muted);
}

/* Peer review votes */
.vote-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.4rem;
}
.vote-reviewer { font-weight: 600; }
.vote-time {
  font-size: 0.82rem;
  color: var(--fg-muted);
  margin-left: auto;
}
.vote-rationale {
  margin: 0;
  font-size: 0.94rem;
}

/* Notices */
.revoked-notice, .notice-banner {
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
  border-left: 3px solid var(--warn);
  border-radius: 4px;
  padding: 0.65rem 0.9rem;
  font-size: 0.9rem;
  color: var(--fg);
  margin: 0.85rem 0;
}
.revoked-notice {
  background: var(--danger-bg);
  border-color: var(--danger-border);
  border-left-color: var(--danger);
}

/* Manuscript sections & credit ledger */
.manuscript-lede {
  font-family: var(--serif);
  font-style: italic;
  color: var(--fg-muted);
  font-size: 1.04rem;
}
.manuscript-section {
  list-style: none;
  margin: 0.5rem 0 1.5rem;
  padding: 0;
}
.citation-item {
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-radius: 6px;
  padding: 0.85rem 1.05rem;
  margin-bottom: 0.75rem;
}
.citation-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.4rem;
}
.citation-key {
  font-family: var(--mono);
  font-size: 0.82rem;
  font-weight: 600;
  text-decoration: none;
}
.citation-note {
  font-size: 0.92rem;
  margin-top: 0.3rem;
}
.node-content-link {
  font-family: var(--serif);
  font-size: 1.04rem;
  color: var(--fg);
  text-decoration: none;
}
.node-content-link:hover { color: var(--link); text-decoration: underline; }
.anchor-source {
  font-size: 0.85rem;
  color: var(--fg-muted);
  margin: 0.4rem 0 0;
}
.manuscript-parents, .manuscript-attribution {
  font-size: 0.84rem;
  color: var(--fg-muted);
  margin: 0.35rem 0 0;
}
.bib-inline-authors { font-weight: 500; }

.credit-list {
  list-style: decimal;
  margin: 0.6rem 0 0.85rem 1.5rem;
  padding: 0;
}
.credit-list li {
  padding: 0.35rem 0;
}
.credit-name { font-weight: 600; }
.credit-units {
  font-family: var(--mono);
  font-size: 0.86rem;
  color: var(--fg);
  margin-left: 0.5rem;
}
.credit-breakdown {
  font-size: 0.85rem;
  color: var(--fg-muted);
  margin-left: 0.5rem;
}
.revoked-flag {
  font-size: 0.8rem;
  color: var(--danger);
  font-weight: 500;
  margin-left: 0.4rem;
}

/* Contributor tier rows */
.tier-scope { margin-left: 0.35rem; }
.tier-cause { color: var(--fg-muted); font-size: 0.88rem; }

/* Activity timeline */
.activity-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}
.activity-head h1 { margin-bottom: 0.25rem; }
.activity-timeline {
  list-style: none;
  padding: 0;
  margin: 1rem 0 0;
  border-left: 2px solid var(--rule);
  padding-left: 1.15rem;
}
.activity-item {
  position: relative;
  background: var(--bg-card);
  border: 1px solid var(--rule);
  border-radius: 6px;
  padding: 0.8rem 1rem;
  margin-bottom: 0.75rem;
}
.activity-item::before {
  content: "";
  position: absolute;
  left: -1.52rem;
  top: 1.05rem;
  width: 0.6rem;
  height: 0.6rem;
  border-radius: 999px;
  background: var(--bg-card);
  border: 2px solid var(--rule-strong);
}
.activity-node_accepted::before { border-color: var(--ok); background: var(--ok-bg); }
.activity-proposal_staged::before { border-color: var(--warn); background: var(--warn-bg); }
.activity-row-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  margin-bottom: 0.35rem;
}
.activity-time {
  font-family: var(--mono);
  font-size: 0.78rem;
  color: var(--fg-muted);
  margin-left: auto;
}
.activity-summary {
  font-family: var(--serif);
  font-size: 1.05rem;
  line-height: 1.4;
}
.activity-summary a {
  color: var(--fg);
  text-decoration: none;
  font-weight: 500;
}
.activity-summary a:hover { color: var(--link); text-decoration: underline; }
.activity-meta {
  font-size: 0.84rem;
  color: var(--fg-muted);
  margin-top: 0.3rem;
}

/* Tables (curator console) */
.table-wrap {
  overflow-x: auto;
  margin: 0.75rem 0 1.25rem;
  border: 1px solid var(--rule);
  border-radius: 6px;
  background: var(--bg-card);
}
.queue-table, .cluster-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.88rem;
}
.queue-table th, .cluster-table th {
  text-align: left;
  padding: 0.6rem 0.75rem;
  background: var(--bg-subtle);
  border-bottom: 1px solid var(--rule);
  font-weight: 600;
  color: var(--fg-muted);
  white-space: nowrap;
}
.queue-table td, .cluster-table td {
  padding: 0.55rem 0.75rem;
  border-bottom: 1px dashed var(--rule);
  vertical-align: top;
}
.queue-table tr:last-child td, .cluster-table tr:last-child td {
  border-bottom: none;
}

/* Mobile responsiveness */
@media (max-width: 720px) {
  h1 { font-size: 1.55rem; }
  main { padding: 1.5rem 1rem 3.5rem; }
  .steps-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .client-grid { grid-template-columns: 1fr; }
  .export-feed { margin-left: 0; }
  .vote-time, .activity-time { margin-left: 0; width: 100%; }
}
@media (max-width: 480px) {
  .steps-strip { grid-template-columns: 1fr; }
  .lineage-branch { margin-left: 0.55rem; padding-left: 0.75rem; }
  .lineage-branch > li::before { left: -0.75rem; width: 0.6rem; }
}

/* Clean print layout for manuscripts and claims */
@media print {
  header.site, footer.site, .export-toolbar, .manuscript-link, .cite-box {
    display: none !important;
  }
  html, body {
    background: #ffffff;
    color: #000000;
    font-size: 11pt;
    line-height: 1.45;
  }
  main {
    max-width: none;
    padding: 0;
    margin: 0;
  }
  .citation-item, .bib-card, .lineage-card, .vote-card {
    break-inside: avoid;
    border-color: #cccccc;
    background: #ffffff;
  }
  a { color: #000000; text-decoration: none; }
  .ext-ref { border-color: #999999; background: none; }
}
`;

export const baselineStylesheet: Raw = raw(CSS);
