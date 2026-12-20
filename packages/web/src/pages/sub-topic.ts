import type {
  Edge,
  FrontierItem,
  Node,
  NodeId,
  QueryFrontierOutput,
  Subgraph,
  SubTopicDetail,
} from '@anchorage/contracts';
import { html, type Raw, renderDocument } from '../render.js';
import { baselineStylesheet } from '../styles.js';
import { formatAuthors, nodeKindLabel, truncateText } from './format.js';
import { emptyState, siteFooter, siteHeader } from './layout.js';
import { renderExternalRef } from './refs.js';

// Sub-topic page: synthesizes `sub-topic://{id}`, `subgraph://{id}`,
// and `query_frontier`. Surfaces metadata, activity counters, the
// visual Claim Lineage tree (anchors -> excerpts -> syntheses / open
// questions), the active node list, and clickable frontier work items.

export interface SubTopicPageData {
  detail: SubTopicDetail;
  subgraph: Subgraph;
  frontier: QueryFrontierOutput;
}

export function renderSubTopicPage(data: SubTopicPageData): string {
  const { detail, subgraph, frontier } = data;
  const subTopicId = detail.sub_topic.id;
  const nodeById = new Map<NodeId, Node>();
  for (const n of subgraph.nodes) {
    nodeById.set(n.id, n);
  }

  const body = html`${siteHeader()}
<main>
  <div class="crumb">
    <a href="/">Causes</a> · ${detail.cause.name}
  </div>
  <h1>${detail.sub_topic.name}</h1>
  <p>${detail.sub_topic.description}</p>
  <p><span class="scope-query">${detail.sub_topic.scope_query}</span></p>

  <div class="counters">
    <div>
      <span class="num">${detail.activity.active_nodes}</span>
      <span class="label">Active nodes</span>
    </div>
    <div>
      <span class="num">${detail.activity.staged_proposals}</span>
      <span class="label">Staged proposals</span>
    </div>
    <div>
      <span class="num">${detail.activity.frontier_items}</span>
      <span class="label">Frontier items</span>
    </div>
  </div>

  <p class="manuscript-link">
    <a class="action-link" href="/manuscript/${subTopicId}">Read the manuscript projection &rarr;</a>
    <a class="action-link action-secondary" href="/sub-topic/${subTopicId}/feed.xml">Atom feed</a>
  </p>

  <h2>Claim lineage</h2>
  ${renderClaimLineage(subgraph.nodes, subgraph.edges)}

  <h2>Active nodes</h2>
  ${renderNodeList(subgraph.nodes)}

  <h2>Frontier — work to be done</h2>
  ${renderFrontier(frontier, nodeById)}
</main>
${siteFooter()}`;

  return renderDocument({
    title: `${detail.sub_topic.name} — Anchorage`,
    stylesheet: baselineStylesheet,
    extraHead: html`<link rel="alternate" type="application/atom+xml" title="${detail.sub_topic.name} Activity Feed" href="/sub-topic/${subTopicId}/feed.xml">`,
    body,
  });
}

// Visual Claim Lineage tree built directly from `subgraph.nodes` +
// `subgraph.edges` with zero extra queries and zero JavaScript.
// Anchors sit at the root with nested `<details open>` / `<ul class="lineage-branch">`
// trees showing derived excerpts and syntheses / open questions.
function renderClaimLineage(nodes: readonly Node[], edges: readonly Edge[]): Raw {
  if (nodes.length === 0) {
    return emptyState(
      'No active claims in this sub-topic yet. Once an anchor is accepted, its lineage tree appears here.',
    );
  }

  const nodeById = new Map<NodeId, Node>();
  for (const n of nodes) {
    nodeById.set(n.id, n);
  }

  const childrenByParent = new Map<NodeId, Node[]>();
  const hasParentInSubgraph = new Set<NodeId>();
  for (const edge of edges) {
    if (edge.kind !== 'derives' || edge.status !== 'active') continue;
    const parent = nodeById.get(edge.from);
    const child = nodeById.get(edge.to);
    if (!parent || !child) continue;
    hasParentInSubgraph.add(child.id);
    const list = childrenByParent.get(parent.id);
    if (list) {
      list.push(child);
    } else {
      childrenByParent.set(parent.id, [child]);
    }
  }

  const anchors = nodes.filter((n) => n.kind === 'anchor');
  const unrootedDerived = nodes.filter(
    (n) => n.kind !== 'anchor' && !hasParentInSubgraph.has(n.id),
  );

  if (anchors.length === 0 && unrootedDerived.length === 0) {
    return emptyState('No root anchors in this sub-topic view.');
  }

  return html`<ul class="lineage-tree subtopic-lineage">
${anchors.map((anchor) => renderAnchorLineageRoot(anchor, childrenByParent))}
${unrootedDerived.map((n) => renderDerivedLineageNode(n, childrenByParent, new Set([n.id])))}
</ul>`;
}

function renderAnchorLineageRoot(anchor: Node, childrenByParent: Map<NodeId, Node[]>): Raw {
  if (anchor.kind !== 'anchor') return html``;
  const children = childrenByParent.get(anchor.id) ?? [];
  const title = anchor.source_metadata?.title ?? anchor.content;
  const metaParts: string[] = [];
  if (anchor.source_metadata && anchor.source_metadata.authors.length > 0) {
    metaParts.push(formatAuthors(anchor.source_metadata.authors, 3));
  }
  if (anchor.source_metadata?.container_title) {
    metaParts.push(anchor.source_metadata.container_title);
  }
  if (anchor.source_metadata?.year !== undefined) {
    metaParts.push(String(anchor.source_metadata.year));
  }

  const summary = html`<summary class="lineage-card lineage-anchor">
    <div class="lineage-line">
      <span class="node-kind badge badge-anchor">anchor</span>
      <a class="lineage-title" href="/node/${anchor.id}">${title}</a>
      <span class="lineage-ref">${renderExternalRef(anchor.external_ref)}</span>
      ${
        children.length === 0
          ? html`<span class="status-pill status-orphan">orphan — awaiting excerpt</span>`
          : html`<span class="lineage-count">${children.length} derived</span>`
      }
    </div>
    ${metaParts.length > 0 ? html`<div class="lineage-meta">${metaParts.join(' · ')}</div>` : null}
    ${
      anchor.source_metadata?.title && anchor.content !== anchor.source_metadata.title
        ? html`<div class="lineage-sub">${anchor.content}</div>`
        : null
    }
  </summary>`;

  if (children.length === 0) {
    return html`<li class="lineage-node lineage-root lineage-orphan">
  <div class="lineage-card lineage-anchor">
    <div class="lineage-line">
      <span class="node-kind badge badge-anchor">anchor</span>
      <a class="lineage-title" href="/node/${anchor.id}">${title}</a>
      <span class="lineage-ref">${renderExternalRef(anchor.external_ref)}</span>
      <span class="status-pill status-orphan">orphan — awaiting excerpt</span>
    </div>
    ${metaParts.length > 0 ? html`<div class="lineage-meta">${metaParts.join(' · ')}</div>` : null}
    ${
      anchor.source_metadata?.title && anchor.content !== anchor.source_metadata.title
        ? html`<div class="lineage-sub">${anchor.content}</div>`
        : null
    }
  </div>
</li>`;
  }

  const visited = new Set<NodeId>([anchor.id]);
  return html`<li class="lineage-node lineage-root">
  <details class="lineage-details" open>
    ${summary}
    <ul class="lineage-branch">
${children.map((child) => {
  const nextVisited = new Set(visited);
  nextVisited.add(child.id);
  return renderDerivedLineageNode(child, childrenByParent, nextVisited);
})}
    </ul>
  </details>
</li>`;
}

function renderDerivedLineageNode(
  node: Node,
  childrenByParent: Map<NodeId, Node[]>,
  visited: Set<NodeId>,
): Raw {
  const children = (childrenByParent.get(node.id) ?? []).filter((c) => !visited.has(c.id));

  const cardBody = html`<div class="lineage-line">
    <span class="node-kind badge badge-${node.kind}">${nodeKindLabel(node.kind)}</span>
    <a class="lineage-title" href="/node/${node.id}">${node.content}</a>
  </div>${
    node.kind === 'excerpt'
      ? html`<blockquote class="lineage-quote">${node.quoted_span.text}</blockquote>`
      : null
  }`;

  if (children.length === 0) {
    return html`<li class="lineage-node lineage-kind-${node.kind}">
  <div class="lineage-card">${cardBody}</div>
</li>`;
  }

  return html`<li class="lineage-node lineage-kind-${node.kind}">
  <details class="lineage-details" open>
    <summary class="lineage-card">${cardBody}</summary>
    <ul class="lineage-branch">
${children.map((child) => {
  const nextVisited = new Set(visited);
  nextVisited.add(child.id);
  return renderDerivedLineageNode(child, childrenByParent, nextVisited);
})}
    </ul>
  </details>
</li>`;
}

// Render cap for the flat active-node list so large graphs stay fast.
const NODE_LIST_CAP = 500;

function renderNodeList(nodes: readonly Node[]): Raw {
  if (nodes.length === 0) {
    return emptyState(
      'No active nodes in this sub-topic yet. The graph fills in as proposals are reviewed and accepted.',
    );
  }
  const shown = nodes.slice(0, NODE_LIST_CAP);
  return html`<ul class="node-list">
${shown.map((n) => renderNodeRow(n))}
</ul>${
    nodes.length > shown.length
      ? html`<p class="empty">Showing the first ${String(shown.length)} of ${String(nodes.length)} active nodes.</p>`
      : html``
  }`;
}

function renderNodeRow(n: Node): Raw {
  if (n.kind === 'anchor') {
    const title = n.source_metadata?.title;
    const metaBits: string[] = [];
    if (n.source_metadata && n.source_metadata.authors.length > 0) {
      metaBits.push(formatAuthors(n.source_metadata.authors, 3));
    }
    if (n.source_metadata?.year !== undefined) {
      metaBits.push(String(n.source_metadata.year));
    }
    return html`<li>
  <div class="node-row-head">
    <span class="node-kind badge badge-anchor">anchor</span>
    <a class="node-id" href="/node/${n.id}">${n.id}</a>
    <span class="node-row-ref">${renderExternalRef(n.external_ref)}</span>
  </div>
  ${title ? html`<div class="node-bib-title"><a href="/node/${n.id}">${title}</a>${metaBits.length > 0 ? html` <span class="muted">(${metaBits.join(', ')})</span>` : null}</div>` : null}
  <span class="node-content">${n.content}</span>
</li>`;
  }
  return html`<li>
  <div class="node-row-head">
    <span class="node-kind badge badge-${n.kind}">${nodeKindLabel(n.kind)}</span>
    <a class="node-id" href="/node/${n.id}">${n.id}</a>
  </div>
  <span class="node-content">${n.content}</span>
</li>`;
}

function renderFrontier(frontier: QueryFrontierOutput, nodeById: Map<NodeId, Node>): Raw {
  if (frontier.items.length === 0) {
    return emptyState(
      'No open frontier items in this sub-topic. Either nothing is staged, or the active graph has no visible gaps yet.',
    );
  }
  return html`<ul class="frontier-list">
${frontier.items.map((item) => renderFrontierItem(item, nodeById))}
</ul>`;
}

function formatNodeHint(id: NodeId, nodeById: Map<NodeId, Node>): string {
  const n = nodeById.get(id);
  if (!n) return id;
  if (n.kind === 'anchor' && n.source_metadata?.title) {
    return truncateText(n.source_metadata.title, 72);
  }
  return truncateText(n.content, 72);
}

function renderFrontierItem(item: FrontierItem, nodeById: Map<NodeId, Node>): Raw {
  switch (item.kind) {
    case 'orphan_anchor':
      return html`<li>
  <span class="frontier-kind badge badge-warn">orphan anchor</span>
  <a class="frontier-id" href="/node/${item.anchor_id}">${formatNodeHint(item.anchor_id, nodeById)}</a>
</li>`;
    case 'needs_synthesis':
      return html`<li>
  <span class="frontier-kind badge badge-synthesis">needs synthesis</span>
  <span class="frontier-id">${item.parent_ids.map(
    (id, i) => html`${i > 0 ? '; ' : ''}<a href="/node/${id}">${formatNodeHint(id, nodeById)}</a>`,
  )}</span>
</li>`;
    case 'needs_review':
      return html`<li>
  <span class="frontier-kind badge badge-staged">needs review</span>
  <a class="frontier-id" href="/proposal/${item.proposal_id}">${item.proposal_id}</a>
</li>`;
    case 'unresolvable_anchor':
      return html`<li>
  <span class="frontier-kind badge badge-danger">unresolvable anchor</span>
  <a class="frontier-id" href="/node/${item.anchor_id}">${formatNodeHint(item.anchor_id, nodeById)}</a>
</li>`;
  }
}
