import type {
  Node,
  NodeId,
  ProposalDetail,
  ProposalPayload,
  ProposalVoteView,
} from '@anchorage/contracts';
import { html, type Raw, renderDocument } from '../render.js';
import { baselineStylesheet } from '../styles.js';
import {
  nodeKindLabel,
  proposalKindLabel,
  renderSourceMetadataCard,
  renderTime,
  truncateText,
} from './format.js';
import { emptyState, siteFooter, siteHeader } from './layout.js';

// Public proposal-detail page (`/proposal/:id`). Renders the proposal's
// status, kind, proposer, cause/sub-topic breadcrumbs, complete payload
// across all 8 proposal variants, hydrated parent nodes, and recorded
// peer-review votes with rationales. Calibration copies refuse upstream
// as `not_found` so ground truth never leaks to the public web.

export function renderProposalPage(detail: ProposalDetail): string {
  const { proposal } = detail;
  const payload = proposal.payload;
  const heading = proposalHeading(payload);
  const sourceMeta = detail.source_metadata ?? proposal.source_metadata;
  const parentById = new Map<NodeId, Node>();
  for (const n of detail.parent_nodes) {
    parentById.set(n.id, n);
  }

  const body = html`${siteHeader()}
<main>
  <div class="crumb">
    <a href="/">Causes</a> · ${detail.cause_name}${
      detail.sub_topic_id
        ? html` · <a href="/sub-topic/${detail.sub_topic_id}">${detail.sub_topic_name ?? detail.sub_topic_id}</a>`
        : null
    } · Proposal
  </div>

  <div class="page-badges">
    <span class="status-pill status-${proposal.status}">${proposal.status}</span>
    <span class="node-kind badge badge-${payload.kind}">${proposalKindLabel(payload.kind)}</span>
  </div>

  <h1>${heading}</h1>
  <p class="node-id">${proposal.id}</p>

  ${
    proposal.stratification_degraded === true
      ? html`<p class="notice-banner">Reviewer pool stratification is currently degraded for this proposal; convergence thresholds are tightened accordingly.</p>`
      : null
  }

  <h2>Proposal record</h2>
  <ul class="provenance">
    <li>Proposed by <a href="/contributor/${proposal.proposer_id}">${detail.proposer_display_name}</a></li>
    <li>Cause: ${detail.cause_name}</li>
    ${
      detail.sub_topic_id
        ? html`<li>Sub-topic: <a href="/sub-topic/${detail.sub_topic_id}">${detail.sub_topic_name ?? detail.sub_topic_id}</a></li>`
        : null
    }
    <li>Status: <span class="status-pill status-${proposal.status}">${proposal.status}</span></li>
    <li>Created ${renderTime(proposal.created_at, 'datetime')} · Updated ${renderTime(proposal.updated_at, 'datetime')}</li>
  </ul>

  <h2>Payload</h2>
  ${renderPayload(payload, sourceMeta, parentById)}

  ${
    detail.parent_nodes.length > 0
      ? html`<h2>Referenced parent nodes</h2>
  ${renderParentNodes(detail.parent_nodes)}`
      : null
  }

  <h2>Peer review votes</h2>
  ${renderVotes(detail.votes)}
</main>
${siteFooter()}`;

  return renderDocument({
    title: `Proposal ${proposalKindLabel(payload.kind)}: ${truncateText(heading, 55)} — Anchorage`,
    stylesheet: baselineStylesheet,
    body,
  });
}

function proposalHeading(payload: ProposalPayload): string {
  switch (payload.kind) {
    case 'anchor':
    case 'excerpt':
    case 'synthesis':
    case 'open_question':
      return payload.content;
    case 'supersedes':
      return `Supersedes: ${payload.rationale}`;
    case 'membership':
      return `Add node ${payload.node_id} to sub-topic ${payload.sub_topic_id}`;
    case 'change_of_home':
      return `Change home sub-topic: ${payload.rationale}`;
    case 'sub_topic':
      return `New sub-topic: ${payload.name}`;
  }
}

function renderPayload(
  payload: ProposalPayload,
  sourceMeta: ProposalDetail['source_metadata'],
  parentById: Map<NodeId, Node>,
): Raw {
  switch (payload.kind) {
    case 'anchor':
      return html`<div class="payload-card">
  <p class="payload-content">${payload.content}</p>
  ${renderSourceMetadataCard({
    ...(sourceMeta !== undefined ? { metadata: sourceMeta } : {}),
    externalRef: payload.external_ref,
  })}
  ${renderRequestedMemberships(payload.memberships)}
</div>`;

    case 'excerpt':
      return html`<div class="payload-card">
  <p class="payload-content">${payload.content}</p>
  <blockquote class="excerpt-span">${payload.quoted_span.text}</blockquote>
  <p class="payload-meta">Parent anchor: ${renderNodeRef(payload.parent_anchor_id, parentById)}</p>
  ${renderRequestedMemberships(payload.memberships)}
</div>`;

    case 'synthesis':
    case 'open_question':
      return html`<div class="payload-card">
  <p class="payload-content">${payload.content}</p>
  <p class="payload-meta">Derives from: ${payload.parent_ids.map(
    (id, i) => html`${i > 0 ? '; ' : ''}${renderNodeRef(id, parentById)}`,
  )}</p>
  ${renderRequestedMemberships(payload.memberships)}
</div>`;

    case 'supersedes':
      return html`<div class="payload-card">
  <ul class="provenance">
    <li>Replaces node: ${renderNodeRef(payload.from_node_id, parentById)}</li>
    <li>Replacement node: ${renderNodeRef(payload.to_node_id, parentById)}</li>
    <li>Rationale: ${payload.rationale}</li>
  </ul>
</div>`;

    case 'membership':
      return html`<div class="payload-card">
  <ul class="provenance">
    <li>Node: ${renderNodeRef(payload.node_id, parentById)}</li>
    <li>Target sub-topic: <a href="/sub-topic/${payload.sub_topic_id}">${payload.sub_topic_id}</a></li>
  </ul>
</div>`;

    case 'change_of_home':
      return html`<div class="payload-card">
  <ul class="provenance">
    <li>Node: ${renderNodeRef(payload.node_id, parentById)}</li>
    <li>New home sub-topic: <a href="/sub-topic/${payload.new_home_sub_topic_id}">${payload.new_home_sub_topic_id}</a></li>
    <li>Rationale: ${payload.rationale}</li>
  </ul>
</div>`;

    case 'sub_topic':
      return html`<div class="payload-card">
  <ul class="provenance">
    <li>Proposed name: <strong>${payload.name}</strong></li>
    <li>Description: ${payload.description}</li>
    <li>Scope query: <span class="scope-query">${payload.scope_query}</span></li>
  </ul>
</div>`;
  }
}

function renderRequestedMemberships(memberships?: readonly string[]): Raw {
  if (!memberships || memberships.length === 0) return html``;
  return html`<p class="payload-meta">Additional sub-topic memberships requested: ${memberships.map(
    (id, i) => html`${i > 0 ? ', ' : ''}<a href="/sub-topic/${id}">${id}</a>`,
  )}</p>`;
}

function renderNodeRef(id: NodeId, parentById: Map<NodeId, Node>): Raw {
  const n = parentById.get(id);
  if (!n) {
    return html`<a href="/node/${id}">${id}</a>`;
  }
  const label =
    n.kind === 'anchor' && n.source_metadata?.title
      ? n.source_metadata.title
      : truncateText(n.content, 100);
  return html`<a href="/node/${n.id}">${label}</a>`;
}

function renderParentNodes(nodes: readonly Node[]): Raw {
  return html`<ul class="edge-list">
${nodes.map((n) => {
  const label =
    n.kind === 'anchor' && n.source_metadata?.title ? n.source_metadata.title : n.content;
  return html`<li class="neighbor-card">
  <div class="neighbor-target">
    <span class="node-kind badge badge-${n.kind}">${nodeKindLabel(n.kind)}</span>
    <a class="neighbor-link" href="/node/${n.id}">${label}</a>
  </div>
  ${
    n.kind === 'excerpt'
      ? html`<blockquote class="lineage-quote">${n.quoted_span.text}</blockquote>`
      : null
  }
</li>`;
})}
</ul>`;
}

function renderVotes(votes: readonly ProposalVoteView[]): Raw {
  if (votes.length === 0) {
    return emptyState('No peer review votes recorded for this proposal yet.');
  }
  return html`<ul class="vote-list">
${votes.map(
  (v) => html`<li class="vote-card">
  <div class="vote-head">
    <span class="decision-pill decision-${v.decision}">${v.decision}</span>
    <a class="vote-reviewer" href="/contributor/${v.reviewer_id}">${v.reviewer_display_name}</a>
    <span class="vote-time">${renderTime(v.created_at, 'datetime')}</span>
  </div>
  <p class="vote-rationale">${v.rationale}</p>
</li>`,
)}
</ul>`;
}
