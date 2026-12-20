import type { CauseId, Proposal } from '@anchorage/contracts';
import { html, type Raw, renderDocument } from '../render.js';
import { baselineStylesheet } from '../styles.js';
import { proposalKindLabel } from './format.js';
import { emptyState, siteFooter, siteHeader } from './layout.js';

// Curator moderation queue (slice 7b). Lists every staged proposal,
// oldest first, linking each proposal to `/proposal/:id` and each
// proposer to `/contributor/:id`. Actions run through the curator's
// MCP agent (`curator_*` tools).

export interface CuratorQueuePageData {
  proposals: Proposal[];
  cause_id?: CauseId;
}

export function renderCuratorQueuePage(data: CuratorQueuePageData): string {
  const body = html`${siteHeader()}
<main>
  <div class="crumb">
    <a href="/">Causes</a> · <a href="/curator">Curator</a> · Moderation queue${
      data.cause_id ? html` · cause ${data.cause_id}` : null
    }
  </div>
  <h1>Moderation queue</h1>
  <p>${data.proposals.length} staged proposal${data.proposals.length === 1 ? '' : 's'}${
    data.cause_id ? html` in ${data.cause_id}` : ' across all causes'
  }, oldest first. Click a proposal id to view the staged record (resolve via your curator agent).</p>
  ${renderQueueTable(data.proposals)}
</main>
${siteFooter()}`;
  return renderDocument({
    title: 'Moderation queue — Anchorage',
    stylesheet: baselineStylesheet,
    body,
  });
}

function renderQueueTable(proposals: readonly Proposal[]): Raw {
  if (proposals.length === 0) {
    return emptyState(
      'No staged proposals — the queue is empty, or every staged item has been routed past the filter applied.',
    );
  }
  return html`<div class="table-wrap"><table class="queue-table">
<thead><tr><th>Proposal</th><th>Kind</th><th>Proposer</th><th>Created</th></tr></thead>
<tbody>
${proposals.map(
  (p) => html`<tr>
  <td><a href="/proposal/${p.id}"><code>${p.id}</code></a></td>
  <td><span class="node-kind badge badge-${p.payload.kind}">${proposalKindLabel(p.payload.kind)}</span></td>
  <td><a href="/contributor/${p.proposer_id}">${p.proposer_id}</a></td>
  <td>${p.created_at}</td>
</tr>`,
)}
</tbody>
</table></div>`;
}
