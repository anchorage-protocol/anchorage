import type { Edge, Node, NodeId, NodeNeighborhood } from '@anchorage/contracts';
import { renderNodeBibtex } from '../exports.js';
import { html, type Raw, renderDocument } from '../render.js';
import { baselineStylesheet } from '../styles.js';
import {
  DEFAULT_CANONICAL_ORIGIN,
  formatPlainBibCitation,
  nodeKindLabel,
  renderSourceMetadataCard,
  renderTime,
  truncateText,
} from './format.js';
import { emptyState, siteFooter, siteHeader } from './layout.js';

// Node-detail page. Renders an active claim node with its human-
// readable breadcrumbs, verified bibliographic source card (for
// anchors) or quoted span (for excerpts), proposer attribution by
// display name, hydrated edge neighborhood, and a zero-JS citation
// block.

export function renderNodePage(data: NodeNeighborhood): string {
  const { node } = data;
  const proposerName = data.proposer_display_name ?? node.created_by;
  const subTopicLabel = data.home_sub_topic_name ?? node.home_sub_topic_id;
  const canonicalUrl = `${DEFAULT_CANONICAL_ORIGIN}/node/${node.id}`;

  const body = html`${siteHeader()}
<main>
  <div class="crumb">
    <a href="/">Causes</a>${data.cause_name ? html` · ${data.cause_name}` : null} · <a href="/sub-topic/${node.home_sub_topic_id}">${subTopicLabel}</a>
  </div>
  <div class="page-badges">
    <span class="node-kind badge badge-${node.kind}">${nodeKindLabel(node.kind)}</span>
    <span class="status-pill status-${node.status}">${node.status}</span>
  </div>
  <h1>${node.content}</h1>
  <p class="node-id">${node.id}</p>

  ${kindSpecificDetails(node)}

  <h2>Provenance</h2>
  <ul class="provenance">
    <li>Proposed by <a href="/contributor/${node.created_by}">${proposerName}</a></li>
    <li>Home sub-topic: <a href="/sub-topic/${node.home_sub_topic_id}">${subTopicLabel}</a>${data.cause_name ? html` <span class="muted">(${data.cause_name})</span>` : null}</li>
    ${node.proposal_id ? html`<li>Materialized from proposal <a href="/proposal/${node.proposal_id}">${node.proposal_id}</a></li>` : null}
    <li>Created ${renderTime(node.created_at, 'datetime')}</li>
    <li>Status: <span class="status-pill status-${node.status}">${node.status}</span></li>
  </ul>

  <h2>Neighbors</h2>
  ${renderNeighbors(data)}

  ${renderCiteBlock(node, proposerName, canonicalUrl)}
</main>
${siteFooter()}`;

  const pageTitle =
    node.kind === 'anchor' && node.source_metadata?.title
      ? `${truncateText(node.source_metadata.title, 70)} — Anchorage`
      : `${nodeKindLabel(node.kind)}: ${truncateText(node.content, 60)} — Anchorage`;

  return renderDocument({
    title: pageTitle,
    stylesheet: baselineStylesheet,
    body,
  });
}

function kindSpecificDetails(node: Node): Raw {
  switch (node.kind) {
    case 'anchor':
      return html`<h2>Source</h2>
${renderSourceMetadataCard({
  ...(node.source_metadata !== undefined ? { metadata: node.source_metadata } : {}),
  externalRef: node.external_ref,
  contentHash: node.content_hash,
  lastVerifiedAt: node.last_verified_at,
})}`;
    case 'excerpt':
      // Only the server-verified `text` is surfaced; the unverified
      // contributor offset hint is not shown as an authoritative locator.
      return html`<h2>Quoted span</h2>
<blockquote class="excerpt-span">${node.quoted_span.text}</blockquote>`;
    case 'synthesis':
    case 'open_question':
      return html``;
  }
}

function renderNeighbors(data: NodeNeighborhood): Raw {
  if (data.edges.length === 0) {
    return emptyState(
      'No active edges touch this node yet — an isolated point in the graph (or, for a freshly accepted anchor, awaiting an excerpt).',
    );
  }
  const neighborById = new Map<NodeId, Node>();
  for (const n of data.neighbors) {
    neighborById.set(n.id, n);
  }
  return html`<ul class="edge-list">
${data.edges.map((edge) =>
  renderEdgeRow(data.node.id, edge, neighborById, data.neighbor_proposer_names),
)}
</ul>`;
}

function renderEdgeRow(
  thisNodeId: NodeId,
  edge: Edge,
  neighbors: Map<NodeId, Node>,
  proposerNames?: Record<string, string>,
): Raw {
  const otherId = edge.from === thisNodeId ? edge.to : edge.from;
  const other = neighbors.get(otherId);
  const isOutgoing = edge.from === thisNodeId;
  const direction = isOutgoing ? '→' : '←';
  const relationHint = edgeRelationHint(edge, isOutgoing);

  if (!other) {
    return html`<li class="neighbor-card">
  <div class="neighbor-rel"><span class="edge-kind">${edge.kind}</span> <span class="edge-arrow">${direction}</span> <span class="muted">${relationHint}</span></div>
  <a href="/node/${otherId}">${otherId}</a>
</li>`;
  }

  const label =
    other.kind === 'anchor' && other.source_metadata?.title
      ? other.source_metadata.title
      : truncateText(other.content, 120);
  const neighborAuthor = proposerNames?.[other.created_by];

  return html`<li class="neighbor-card">
  <div class="neighbor-rel">
    <span class="edge-kind">${edge.kind}</span>
    <span class="edge-arrow">${direction}</span>
    <span class="muted">${relationHint}</span>
  </div>
  <div class="neighbor-target">
    <span class="node-kind badge badge-${other.kind}">${nodeKindLabel(other.kind)}</span>
    <a class="neighbor-link" href="/node/${other.id}">${label}</a>
  </div>
  ${
    other.kind === 'anchor' && other.source_metadata?.title && other.content !== label
      ? html`<div class="neighbor-sub">${truncateText(other.content, 120)}</div>`
      : null
  }
  ${
    edge.kind === 'supersedes'
      ? html`<div class="neighbor-sub">Rationale: ${edge.rationale}</div>`
      : null
  }
  ${
    neighborAuthor !== undefined
      ? html`<div class="neighbor-meta">Proposed by <a href="/contributor/${other.created_by}">${neighborAuthor}</a></div>`
      : null
  }
</li>`;
}

function edgeRelationHint(edge: Edge, isOutgoing: boolean): string {
  if (edge.kind === 'derives') {
    return isOutgoing ? 'supports' : 'derived from';
  }
  return isOutgoing ? 'superseded by' : 'supersedes';
}

function renderCiteBlock(node: Node, proposerName: string, canonicalUrl: string): Raw {
  const plainCitation =
    node.kind === 'anchor'
      ? `${formatPlainBibCitation(node.source_metadata, node.content, node.external_ref)}. ${canonicalUrl}`
      : `${proposerName} (${node.created_at.slice(0, 4)}). ${node.content}. Anchorage ${nodeKindLabel(node.kind)}. ${canonicalUrl}`;

  const bibtex = renderNodeBibtex(node, {
    proposerDisplayName: proposerName,
    baseUrl: DEFAULT_CANONICAL_ORIGIN,
  });

  return html`<details class="cite-box">
  <summary>Cite this node</summary>
  <div class="cite-content">
    <div class="cite-field">
      <div class="cite-label">Canonical URL</div>
      <pre class="cmd">${canonicalUrl}</pre>
    </div>
    <div class="cite-field">
      <div class="cite-label">Plain-text citation</div>
      <pre class="cmd">${plainCitation}</pre>
    </div>
    <div class="cite-field">
      <div class="cite-label">BibTeX</div>
      <pre class="cmd">${bibtex}</pre>
    </div>
  </div>
</details>`;
}
