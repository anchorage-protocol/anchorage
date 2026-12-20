import type { ActivityEntry, ActivityFeed } from '@anchorage/contracts';
import { html, type Raw, renderDocument } from '../render.js';
import { baselineStylesheet } from '../styles.js';
import { nodeKindLabel, proposalKindLabel, renderTime } from './format.js';
import { emptyState, siteFooter, siteHeader } from './layout.js';

// Public chronological research activity timeline (`/activity`).
// Renders accepted claims, staged proposals, and resolved proposals
// newest-first with human actor names, scope links, and Atom feed
// subscription.

export function renderActivityPage(feed: ActivityFeed): string {
  const body = html`${siteHeader()}
<main>
  <div class="crumb">
    <a href="/">Causes</a> · Activity
  </div>
  <div class="activity-head">
    <h1>Research activity</h1>
    <a class="export-btn export-feed" href="/feed.xml">Subscribe (Atom)</a>
  </div>
  <p class="lede">Chronological ledger of accepted claims, newly staged proposals awaiting peer review, and resolved governance actions across this instance.</p>
  ${renderTimeline(feed.entries)}
</main>
${siteFooter()}`;

  return renderDocument({
    title: 'Activity — Anchorage',
    stylesheet: baselineStylesheet,
    body,
  });
}

function renderTimeline(entries: readonly ActivityEntry[]): Raw {
  if (entries.length === 0) {
    return emptyState(
      'No activity recorded yet. Accepted claims and staged proposals appear here as contributors work on the graph.',
    );
  }
  return html`<ol class="activity-timeline">
${entries.map(renderEntry)}
</ol>`;
}

function renderEntry(entry: ActivityEntry): Raw {
  const targetHref = entry.kind === 'node_accepted' ? `/node/${entry.id}` : `/proposal/${entry.id}`;
  const statusPill = activityKindPill(entry);
  const subtypeBadge = activitySubtypeBadge(entry);

  return html`<li class="activity-item activity-${entry.kind}">
  <div class="activity-row-top">
    ${statusPill}
    ${subtypeBadge}
    <span class="activity-time">${renderTime(entry.timestamp, 'datetime')}</span>
  </div>
  <div class="activity-summary">
    <a href="${targetHref}">${entry.summary}</a>
  </div>
  <div class="activity-meta">
    by <a href="/contributor/${entry.actor_id}">${entry.actor_display_name}</a>
    · ${entry.cause_name}${
      entry.sub_topic_id
        ? html` · <a href="/sub-topic/${entry.sub_topic_id}">${entry.sub_topic_name ?? entry.sub_topic_id}</a>`
        : null
    }
  </div>
</li>`;
}

function activityKindPill(entry: ActivityEntry): Raw {
  switch (entry.kind) {
    case 'node_accepted':
      return html`<span class="status-pill status-active">accepted</span>`;
    case 'proposal_staged':
      return html`<span class="status-pill status-staged">staged</span>`;
    case 'proposal_resolved':
      return html`<span class="status-pill status-unresolved-archived">resolved</span>`;
  }
}

function activitySubtypeBadge(entry: ActivityEntry): Raw {
  if (entry.node_kind) {
    return html`<span class="node-kind badge badge-${entry.node_kind}">${nodeKindLabel(entry.node_kind)}</span>`;
  }
  if (entry.proposal_kind) {
    return html`<span class="node-kind badge badge-${entry.proposal_kind}">${proposalKindLabel(entry.proposal_kind)}</span>`;
  }
  return html``;
}
