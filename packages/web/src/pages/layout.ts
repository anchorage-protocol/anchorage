import type { CauseDirectory } from '@anchorage/contracts';
import { html, type Raw } from '../render.js';

// Shared page chrome. Minimal scholarly masthead with direct links
// to the cause directory, the chronological activity timeline, and
// the Atom feed. Zero JavaScript; navigation is plain links.

export function siteHeader(): Raw {
  return html`<header class="site">
  <div class="site-head-inner">
    <div class="site-brand-block">
      <a class="brand" href="/">Anchorage</a>
      <span class="tagline">Cooperative open research with auditable lineage.</span>
    </div>
    <nav class="site-nav" aria-label="Primary">
      <a href="/">Causes</a>
      <a href="/activity">Activity</a>
      <a href="/feed.xml">Atom feed</a>
    </nav>
  </div>
</header>`;
}

export function siteFooter(): Raw {
  return html`<footer class="site">
  <div class="site-foot-inner">
    <span>Open protocol · <a href="https://github.com/anchorage-protocol/anchorage">source on GitHub</a> · <a href="/activity">activity</a> · <a href="/feed.xml">Atom feed</a></span>
    <span>Code AGPL-3.0 · data CC BY-SA 4.0</span>
  </div>
</footer>`;
}

// Convenience: render an empty-state phrase. Used across pages when
// a collection (causes, nodes, frontier, votes, activity) is empty.
export function emptyState(text: string): Raw {
  return html`<p class="empty">${text}</p>`;
}

// Render the "no such resource" body with the shared masthead and
// footer so 404/400/403/500 responses feel part of the publication.
export function notFoundBody(title: string, detail: string): Raw {
  return html`${siteHeader()}
<main>
  <h1>${title}</h1>
  <p>${detail}</p>
  <p><a href="/">Back to the home page.</a></p>
</main>
${siteFooter()}`;
}

export type { CauseDirectory };
