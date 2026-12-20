import type {
  CreditAttribution,
  Manuscript,
  ManuscriptCitation,
  ManuscriptSection,
} from '@anchorage/contracts';
import { html, type Raw, renderDocument } from '../render.js';
import { baselineStylesheet } from '../styles.js';
import {
  formatAuthors,
  nodeKindLabel,
  renderInlineBibCitation,
  renderTime,
  truncateText,
} from './format.js';
import { emptyState, siteFooter, siteHeader } from './layout.js';
import { renderExternalRef } from './refs.js';

// Manuscript-projection page. Renders the v0 implicit-default
// projection: export toolbar (Markdown, BibTeX, JSON, Atom),
// four fixed-order sections (sources, quotations, synthesis, open
// questions) with structured bibliographic citations and human
// proposer attribution, a semantic Evidence Lineage overview, and
// the computed contributor credit ledger.

interface CitationIndex {
  byId: Map<string, ManuscriptCitation>;
  keyById: Map<string, string>;
}

const SECTION_PREFIX: Record<ManuscriptSection['kind'], string> = {
  sources: 'S',
  quotations: 'Q',
  synthesis: 'C',
  open_questions: 'O',
};

function buildCitationIndex(sections: readonly ManuscriptSection[]): CitationIndex {
  const byId = new Map<string, ManuscriptCitation>();
  const keyById = new Map<string, string>();
  for (const section of sections) {
    const prefix = SECTION_PREFIX[section.kind];
    section.items.forEach((item, idx) => {
      byId.set(item.node_id, item);
      keyById.set(item.node_id, `${prefix}${idx + 1}`);
    });
  }
  return { byId, keyById };
}

export function renderManuscriptPage(data: Manuscript): string {
  const index = buildCitationIndex(data.sections);
  const subTopicId = data.sub_topic.id;

  const body = html`${siteHeader()}
<main class="manuscript-page">
  <div class="crumb">
    <a href="/">Causes</a> · ${data.cause.name} · <a href="/sub-topic/${subTopicId}">${data.sub_topic.name}</a>
  </div>
  <h1>${data.sub_topic.name}</h1>
  <p class="manuscript-lede">A projection of the active sub-graph as a manuscript outline. The graph is canonical; this view follows from it.</p>
  <p>${data.sub_topic.description}</p>

  <nav class="export-toolbar" aria-label="Export manuscript">
    <span class="export-label">Export</span>
    <a class="export-btn" href="/manuscript/${subTopicId}.md">Markdown</a>
    <a class="export-btn" href="/manuscript/${subTopicId}.bib">BibTeX</a>
    <a class="export-btn" href="/manuscript/${subTopicId}.json">JSON</a>
    <a class="export-btn export-feed" href="/sub-topic/${subTopicId}/feed.xml">Atom feed</a>
  </nav>

  ${data.sections.map((section) => renderSection(section, index))}

  <h2>Evidence lineage</h2>
  ${renderEvidenceLineage(data.sections, index)}

  <h2>Contributors</h2>
  ${renderContributors(data.contributors)}
</main>
${siteFooter()}`;

  return renderDocument({
    title: `${data.sub_topic.name} — manuscript — Anchorage`,
    stylesheet: baselineStylesheet,
    extraHead: html`<link rel="alternate" type="application/atom+xml" title="${data.sub_topic.name} Activity Feed" href="/sub-topic/${subTopicId}/feed.xml">`,
    body,
  });
}

function renderSection(section: ManuscriptSection, index: CitationIndex): Raw {
  if (section.items.length === 0) {
    return html`<h2>${section.title}</h2>
${emptyState(emptyStateMessage(section.kind))}`;
  }
  return html`<h2>${section.title}</h2>
<ol class="manuscript-section manuscript-${section.kind}">
${section.items.map((item) => renderCitation(item, index))}
</ol>`;
}

function emptyStateMessage(kind: ManuscriptSection['kind']): string {
  switch (kind) {
    case 'sources':
      return 'No anchors yet — the sub-graph has no sources to cite.';
    case 'quotations':
      return 'No excerpts yet — sources are in but no quoted spans have been proposed.';
    case 'synthesis':
      return 'No synthesis claims yet — excerpts are in but no cross-source claims have converged.';
    case 'open_questions':
      return 'No open questions yet — no gaps have been called out as such.';
  }
}

function renderCitation(item: ManuscriptCitation, index: CitationIndex): Raw {
  const key = index.keyById.get(item.node_id) ?? item.node_id;
  const proposerName = item.proposer_display_name ?? item.proposer_id;

  if (item.kind === 'anchor') {
    const hasMeta =
      item.source_metadata !== undefined &&
      (item.source_metadata.title !== undefined ||
        item.source_metadata.authors.length > 0 ||
        item.source_metadata.container_title !== undefined ||
        item.source_metadata.year !== undefined);
    const showContentNote =
      !hasMeta ||
      (item.source_metadata?.title !== undefined && item.content !== item.source_metadata.title);

    return html`<li class="citation-item">
  <div class="citation-head">
    <a class="citation-key" href="/node/${item.node_id}">[${key}]</a>
    ${
      hasMeta && item.source_metadata
        ? renderInlineBibCitation(item.source_metadata)
        : html`<a class="citation-title" href="/node/${item.node_id}">${item.content}</a>`
    }
  </div>
  ${
    hasMeta && showContentNote
      ? html`<div class="citation-note"><a href="/node/${item.node_id}">${item.content}</a></div>`
      : null
  }
  ${
    item.external_ref
      ? html`<p class="anchor-source">Reference: ${renderExternalRef(item.external_ref)}${
          item.content_hash
            ? html` · content hash <span class="node-id">${item.content_hash}</span>`
            : null
        }</p>`
      : null
  }
  <p class="manuscript-attribution">Proposed by <a href="/contributor/${item.proposer_id}">${proposerName}</a>${
    item.created_at ? html` · ${renderTime(item.created_at, 'date')}` : null
  }</p>
</li>`;
  }

  return html`<li class="citation-item">
  <div class="citation-head">
    <a class="citation-key" href="/node/${item.node_id}">[${key}]</a>
    <a class="node-content-link" href="/node/${item.node_id}">${item.content}</a>
  </div>
  ${
    item.kind === 'excerpt' && item.quoted_span
      ? html`<blockquote class="excerpt-span">${item.quoted_span.text}</blockquote>`
      : null
  }
  ${renderParents(item.parent_node_ids, index)}
  <p class="manuscript-attribution">Proposed by <a href="/contributor/${item.proposer_id}">${proposerName}</a>${
    item.created_at ? html` · ${renderTime(item.created_at, 'date')}` : null
  }</p>
</li>`;
}

function renderParents(parentIds: readonly string[], index: CitationIndex): Raw {
  if (parentIds.length === 0) return html``;
  return html`<p class="manuscript-parents">Derives from ${parentIds.map((id, i) => {
    const key = index.keyById.get(id);
    const parent = index.byId.get(id);
    const title =
      parent?.kind === 'anchor' && parent.source_metadata?.title
        ? truncateText(parent.source_metadata.title, 56)
        : parent
          ? truncateText(parent.content, 56)
          : undefined;
    const label = key ? (title ? `[${key}] ${title}` : `[${key}]`) : id;
    return html`${i > 0 ? '; ' : ''}<a href="/node/${id}">${label}</a>`;
  })}</p>`;
}

// Semantic nested hierarchy showing how each Synthesis / Open Question
// traces back through verified Excerpts to primary Anchor sources.
// Falls back to Excerpts -> Anchors when synthesis claims have not
// yet converged so readers can always inspect primary grounding.
function renderEvidenceLineage(sections: readonly ManuscriptSection[], index: CitationIndex): Raw {
  const topClaims: ManuscriptCitation[] = [];
  for (const s of sections) {
    if (s.kind === 'synthesis' || s.kind === 'open_questions') {
      topClaims.push(...s.items);
    }
  }
  const roots =
    topClaims.length > 0 ? topClaims : (sections.find((s) => s.kind === 'quotations')?.items ?? []);

  if (roots.length === 0) {
    return emptyState(
      'No derived claims yet — evidence lineage appears as excerpts and syntheses connect back to anchored sources.',
    );
  }

  return html`<ul class="lineage-tree manuscript-lineage">
${roots.map((root) => renderLineageBranch(root, index, new Set([root.node_id])))}
</ul>`;
}

function renderLineageBranch(
  item: ManuscriptCitation,
  index: CitationIndex,
  visited: Set<string>,
): Raw {
  const key = index.keyById.get(item.node_id);
  const parents = item.parent_node_ids
    .map((pid) => index.byId.get(pid))
    .filter((p): p is ManuscriptCitation => p !== undefined && !visited.has(p.node_id));

  const head = renderLineageItemContent(item, key);
  if (parents.length === 0) {
    return html`<li class="lineage-node lineage-kind-${item.kind}">
  <div class="lineage-card">${head}</div>
</li>`;
  }

  return html`<li class="lineage-node lineage-kind-${item.kind}">
  <div class="lineage-card">${head}</div>
  <ul class="lineage-branch">
${parents.map((parent) => {
  const nextVisited = new Set(visited);
  nextVisited.add(parent.node_id);
  return renderLineageBranch(parent, index, nextVisited);
})}
  </ul>
</li>`;
}

function renderLineageItemContent(item: ManuscriptCitation, key?: string): Raw {
  const badge = html`<span class="node-kind badge badge-${item.kind}">${nodeKindLabel(item.kind)}</span>`;
  const keyTag = key ? html`<span class="lineage-key">[${key}]</span> ` : null;

  if (item.kind === 'anchor') {
    const title = item.source_metadata?.title ?? item.content;
    const metaBits: string[] = [];
    if (item.source_metadata && item.source_metadata.authors.length > 0) {
      metaBits.push(formatAuthors(item.source_metadata.authors, 3));
    }
    if (item.source_metadata?.year !== undefined) {
      metaBits.push(String(item.source_metadata.year));
    }
    return html`<div class="lineage-line">
    ${badge} ${keyTag}<a href="/node/${item.node_id}">${title}</a>
    ${item.external_ref ? html`<span class="lineage-ref">${renderExternalRef(item.external_ref)}</span>` : null}
  </div>${metaBits.length > 0 ? html`<div class="lineage-meta">${metaBits.join(' · ')}</div>` : null}`;
  }

  if (item.kind === 'excerpt') {
    return html`<div class="lineage-line">
    ${badge} ${keyTag}<a href="/node/${item.node_id}">${item.content}</a>
  </div>${
    item.quoted_span
      ? html`<blockquote class="lineage-quote">${item.quoted_span.text}</blockquote>`
      : null
  }`;
  }

  return html`<div class="lineage-line">
  ${badge} ${keyTag}<a href="/node/${item.node_id}">${item.content}</a>
</div>`;
}

function renderContributors(contributors: readonly CreditAttribution[]): Raw {
  if (contributors.length === 0) {
    return emptyState(
      'No credited contributors yet — the sub-graph is empty or holds only superseded work.',
    );
  }
  return html`<ol class="credit-list">
${contributors.map(renderCredit)}
</ol>
<p class="empty">Credit is computed from graph state: proposer + accepted-aligned reviewer credit per included node, scaled by survivor and load-bearing factors. Specific weights are testbed-tunable.</p>`;
}

function renderCredit(c: CreditAttribution): Raw {
  return html`<li>
  <a class="credit-name" href="/contributor/${c.contributor_id}">${c.display_name}</a>
  ${c.status === 'revoked' ? html`<span class="revoked-flag">(revoked)</span>` : null}
  <span class="credit-units">${formatUnits(c.units)}</span>
  <span class="credit-breakdown">${c.proposed_node_count} proposed · ${c.reviewed_node_count} reviewed</span>
</li>`;
}

function formatUnits(units: number): string {
  return `${units.toFixed(2)} units`;
}
