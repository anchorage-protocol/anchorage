import type {
  ContributorProfile,
  PublicReputationEntry,
  PublicReputationTier,
} from '@anchorage/contracts';
import { html, type Raw, renderDocument } from '../render.js';
import { baselineStylesheet } from '../styles.js';
import { renderTime } from './format.js';
import { emptyState, siteFooter, siteHeader } from './layout.js';

// Contributor profile page. Surfaces public display fields and
// per-(cause, sub-topic) eligibility tiers using human sub-topic
// and cause names whenever present. Numeric reputation stays private
// by construction (PRD §Reputation).

export function renderContributorPage(data: ContributorProfile): string {
  const body = html`${siteHeader()}
<main>
  <div class="crumb">
    <a href="/">Causes</a> · Contributor
  </div>
  <h1>${data.contributor.display_name}</h1>
  <p class="node-id">${data.contributor.id}</p>
  ${data.contributor.status === 'revoked' ? revokedNotice() : null}
  <p class="muted">Joined ${renderTime(data.contributor.created_at, 'date')}.</p>

  <h2>Eligibility tiers</h2>
  ${renderTierTable(data.reputation.entries)}
</main>
${siteFooter()}`;
  return renderDocument({
    title: `${data.contributor.display_name} — Anchorage`,
    stylesheet: baselineStylesheet,
    body,
  });
}

function revokedNotice(): Raw {
  return html`<p class="revoked-notice">This contributor's identity has been revoked. Past contributions remain in the graph; future participation is not authorized.</p>`;
}

function renderTierTable(entries: readonly PublicReputationEntry[]): Raw {
  if (entries.length === 0) {
    return emptyState(
      'No contribution history yet — this contributor has not earned reputation in any (cause, sub-topic) the system has routed them through.',
    );
  }
  return html`<ul class="tier-list">
${entries.map(
  (e) => html`<li>
  <span class="tier-pill tier-${e.tier}">${tierLabel(e.tier)}</span>
  <span class="tier-scope">in <a href="/sub-topic/${e.sub_topic_id}">${e.sub_topic_name ?? e.sub_topic_id}</a> <span class="tier-cause">(${e.cause_name ?? e.cause_id})</span></span>
</li>`,
)}
</ul>
<p class="empty">Tiers are derived from per-(cause, sub-topic) reputation against the deployment's eligibility thresholds. The public projection carries the tier only; raw competence numbers stay private to the contributor.</p>`;
}

function tierLabel(tier: PublicReputationTier): string {
  switch (tier) {
    case 'none':
      return 'not in pool';
    case 'quiet':
      return 'proven, currently dormant';
    case 'contributing':
      return 'actively contributing';
  }
}
