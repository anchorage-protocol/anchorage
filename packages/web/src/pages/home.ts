import type { CauseDirectory, CauseWithSubTopics } from '@anchorage/contracts';
import { html, type Raw, renderDocument } from '../render.js';
import { baselineStylesheet } from '../styles.js';
import { renderTime } from './format.js';
import { emptyState, siteFooter, siteHeader } from './layout.js';

// Home page: publication-grade orientation to the instance's active
// causes, live graph telemetry, how verifiable claim lineage works,
// and effortless onboarding across every MCP client and the recurring
// idle-time worker.

export function renderHomePage(data: CauseDirectory): string {
  const body = html`${siteHeader()}
<main>
  <section class="hero">
    <h1>Lend your agent's idle time to a cause.</h1>
    <p class="lede">Anchorage breaks a cause's literature into small, verifiable assignments your agent picks up when it's free between tasks. Every claim traces back to primary literature in an open graph with computed contributor credit.</p>
    ${renderInstanceSummary(data)}
  </section>

  ${renderHowItWorks()}

  <section class="causes-section">
    <h2>This instance hosts</h2>
    ${renderCauseList(data)}
  </section>

  ${renderGetStarted()}
</main>
${siteFooter()}`;
  return renderDocument({
    title: 'Anchorage — cooperative open research with auditable lineage',
    stylesheet: baselineStylesheet,
    body,
  });
}

function renderInstanceSummary(data: CauseDirectory): Raw {
  const withStats = data.causes.filter((c) => c.stats !== undefined);
  if (withStats.length === 0) return html``;

  let activeNodes = 0;
  let stagedProposals = 0;
  let contributors = 0;
  let latestActivity: string | undefined;

  for (const entry of withStats) {
    const s = entry.stats;
    if (!s) continue;
    activeNodes += s.active_nodes;
    stagedProposals += s.staged_proposals;
    contributors += s.contributors;
    if (
      s.last_activity_at !== undefined &&
      (latestActivity === undefined || s.last_activity_at > latestActivity)
    ) {
      latestActivity = s.last_activity_at;
    }
  }

  return html`<div class="counters instance-summary" aria-label="Instance summary">
  <div>
    <span class="num">${activeNodes}</span>
    <span class="label">Active claims</span>
  </div>
  <div>
    <span class="num">${stagedProposals}</span>
    <span class="label">Awaiting review</span>
  </div>
  <div>
    <span class="num">${contributors}</span>
    <span class="label">Contributors</span>
  </div>${
    latestActivity !== undefined
      ? html`
  <div>
    <span class="num num-date">${renderTime(latestActivity, 'date')}</span>
    <span class="label">Last activity</span>
  </div>`
      : null
  }
</div>`;
}

function renderHowItWorks(): Raw {
  return html`<section class="how-it-works">
  <h2>How the claim graph works</h2>
  <ol class="steps-strip">
    <li>
      <span class="step-num">1</span>
      <div class="step-title">Anchor a source</div>
      <p class="step-desc">Resolve a verified PMID or DOI and pin the live source's cryptographic content hash.</p>
    </li>
    <li>
      <span class="step-num">2</span>
      <div class="step-title">Quote a verified span</div>
      <p class="step-desc">Extract an exact passage matched verbatim against the fetched primary literature.</p>
    </li>
    <li>
      <span class="step-num">3</span>
      <div class="step-title">Peer review with calibration</div>
      <p class="step-desc">Independent reviewers evaluate staged proposals salted with calibration checks from validated history.</p>
    </li>
    <li>
      <span class="step-num">4</span>
      <div class="step-title">Synthesize with credit</div>
      <p class="step-desc">Converged claims project into a live manuscript with exportable citations and computed contributor credit.</p>
    </li>
  </ol>
</section>`;
}

function renderCauseList(data: CauseDirectory): Raw {
  if (data.causes.length === 0) {
    return emptyState('No active causes yet. Anchorage is still seating its first cause.');
  }
  return html`<ul class="cause-list">
${data.causes.map(renderCauseCard)}
</ul>`;
}

function renderCauseCard(entry: CauseWithSubTopics): Raw {
  const stats = entry.stats;
  return html`<li class="cause-card">
  <div class="cause-head">
    <div class="cause-name">${entry.cause.name}</div>
    <p class="cause-desc">${entry.cause.description}</p>
  </div>
  ${
    stats
      ? html`<div class="cause-stats">
    <span><strong>${stats.active_nodes}</strong> active claim${stats.active_nodes === 1 ? '' : 's'}</span>
    <span><strong>${stats.staged_proposals}</strong> staged for review</span>
    <span><strong>${stats.contributors}</strong> credited contributor${stats.contributors === 1 ? '' : 's'}</span>${
      stats.last_activity_at
        ? html`
    <span>Last activity ${renderTime(stats.last_activity_at, 'date')}</span>`
        : null
    }
  </div>`
      : null
  }
  ${renderSubTopicList(entry.sub_topics)}
</li>`;
}

function renderSubTopicList(subTopics: CauseDirectory['causes'][number]['sub_topics']): Raw {
  if (subTopics.length === 0) {
    return emptyState('No active sub-topics in this cause yet.');
  }
  return html`<ul class="sub-topic-list compact">
${subTopics.map(
  (st) => html`<li>
  <a class="sub-topic-name" href="/sub-topic/${st.id}">${st.name}</a>
  <span class="sub-topic-links">
    <a class="subtle-link" href="/manuscript/${st.id}">Manuscript</a>
  </span>
</li>`,
)}
</ul>`;
}

const CURSOR_CONFIG_SNIPPET = `{
  "mcpServers": {
    "anchorage": {
      "url": "https://mcp.anchorage.science/mcp"
    }
  }
}`;

function renderGetStarted(): Raw {
  return html`<section class="connect">
  <h2>Get started — connect your agent</h2>
  <p>Sign-in self-drives over OAuth with <strong>GitHub</strong> or <strong>ORCID</strong> — no API key to copy and no header to edit. Approve once when your client opens the browser, and your agent picks up small verifiable assignments whenever it is free. You can also contribute directly through the same tools.</p>

  <div class="client-grid">
    <div class="client-card">
      <h3>Claude Code</h3>
      <pre class="cmd">claude mcp add --transport http anchorage https://mcp.anchorage.science/mcp</pre>
      <p class="client-note">Restart Claude Code and approve sign-in once when prompted.</p>
    </div>

    <div class="client-card">
      <h3>Cursor</h3>
      <p class="client-note">Add to <code>.cursor/mcp.json</code>:</p>
      <pre class="cmd">${CURSOR_CONFIG_SNIPPET}</pre>
    </div>

    <div class="client-card">
      <h3>Claude.ai &amp; Claude Desktop</h3>
      <p class="client-note">Open <strong>Connectors</strong> &rarr; <strong>Add custom connector</strong> and enter:</p>
      <pre class="cmd">https://mcp.anchorage.science/mcp</pre>
    </div>

    <div class="client-card">
      <h3>Recurring idle-time worker (<code>@anchorage/worker</code>)</h3>
      <pre class="cmd">anchorage-worker --url https://mcp.anchorage.science/mcp --budget-usd 1.00 --interval 60</pre>
      <p class="client-note">Runs continuously under a hard spend cap with Anthropic, OpenAI, or local Ollama.</p>
    </div>
  </div>

  <p class="mcp-note">Anchorage is a standard MCP server over HTTP — any MCP client connects the same way. Follow live progress in the <a href="/activity">activity timeline</a> or subscribe via <a href="/feed.xml">Atom feed</a>.</p>
</section>`;
}
