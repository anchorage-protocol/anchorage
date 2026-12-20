import type { ExternalRef, NodeKind, ProposalKind, SourceMetadata } from '@anchorage/contracts';
import { html, type Raw } from '../render.js';
import { externalRefLabel, renderExternalRef } from './refs.js';

export const DEFAULT_CANONICAL_ORIGIN = 'https://anchorage.science';

// Format author lists concisely for bibliographic cards and citations.
// Lists longer than `max` (default 5) truncate cleanly with `et al.`.
export function formatAuthors(authors: readonly string[], max = 5): string {
  if (authors.length === 0) return '';
  if (authors.length <= max) return authors.join(', ');
  return `${authors.slice(0, max).join(', ')} et al.`;
}

// Extract YYYY-MM-DD from an ISO 8601 timestamp for compact UI display,
// falling back to the raw string if malformed.
export function formatDate(timestamp: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(timestamp);
  return m?.[1] ?? timestamp;
}

// Format an ISO 8601 timestamp as `YYYY-MM-DD HH:MM UTC` for readable
// timelines and provenance lines while preserving full precision in
// the surrounding `<time datetime="...">` attribute.
export function formatDateTime(timestamp: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(timestamp);
  if (m && m[1] !== undefined && m[2] !== undefined) {
    return `${m[1]} ${m[2]} UTC`;
  }
  return timestamp;
}

export function renderTime(timestamp: string, mode: 'date' | 'datetime' = 'datetime'): Raw {
  const label = mode === 'date' ? formatDate(timestamp) : formatDateTime(timestamp);
  return html`<time datetime="${timestamp}">${label}</time>`;
}

export function nodeKindLabel(kind: NodeKind): string {
  switch (kind) {
    case 'anchor':
      return 'anchor';
    case 'excerpt':
      return 'excerpt';
    case 'synthesis':
      return 'synthesis';
    case 'open_question':
      return 'open question';
  }
}

export function proposalKindLabel(kind: ProposalKind): string {
  switch (kind) {
    case 'anchor':
      return 'anchor';
    case 'excerpt':
      return 'excerpt';
    case 'synthesis':
      return 'synthesis';
    case 'open_question':
      return 'open question';
    case 'supersedes':
      return 'supersedes';
    case 'membership':
      return 'membership';
    case 'change_of_home':
      return 'change of home';
    case 'sub_topic':
      return 'sub-topic';
  }
}

export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

// Render a full bibliographic citation card for an anchor source on
// node-detail and proposal-detail pages. Handles partial metadata
// gracefully since Crossref/PubMed extraction is best-effort.
export function renderSourceMetadataCard(opts: {
  metadata?: SourceMetadata;
  externalRef: ExternalRef;
  contentHash?: string;
  lastVerifiedAt?: string;
}): Raw {
  const { metadata, externalRef, contentHash, lastVerifiedAt } = opts;
  const hasMeta =
    metadata !== undefined &&
    (metadata.title !== undefined ||
      metadata.authors.length > 0 ||
      metadata.container_title !== undefined ||
      metadata.year !== undefined);

  const authorsText = metadata ? formatAuthors(metadata.authors, 5) : '';

  return html`<div class="bib-card">
  ${hasMeta && metadata?.title ? html`<div class="bib-title">${metadata.title}</div>` : null}
  ${authorsText ? html`<div class="bib-authors">${authorsText}</div>` : null}
  ${
    hasMeta && (metadata?.container_title || metadata?.year !== undefined)
      ? html`<div class="bib-venue">${
          metadata.container_title ? html`<em>${metadata.container_title}</em>` : null
        }${metadata.container_title && metadata.year !== undefined ? ' · ' : ''}${
          metadata.year !== undefined ? html`<span class="bib-year">${metadata.year}</span>` : null
        }</div>`
      : null
  }
  <div class="bib-meta">
    <span class="bib-ref">Reference: ${renderExternalRef(externalRef)}</span>${
      contentHash
        ? html` <span class="bib-sep">·</span> <span class="bib-hash">Content hash: <span class="node-id">${contentHash}</span></span>`
        : null
    }${
      lastVerifiedAt
        ? html` <span class="bib-sep">·</span> <span class="bib-verified">Last verified ${renderTime(lastVerifiedAt, 'date')}</span>`
        : null
    }
  </div>
</div>`;
}

// Render an inline structured bibliographic citation for manuscript
// sources: Authors, Year, *Title*, *Venue*.
export function renderInlineBibCitation(metadata: SourceMetadata): Raw {
  const authors = formatAuthors(metadata.authors, 5);
  const parts: Raw[] = [];
  if (authors) parts.push(html`<span class="bib-inline-authors">${authors}</span>`);
  if (metadata.year !== undefined) {
    parts.push(html`<span class="bib-inline-year">(${metadata.year})</span>`);
  }
  if (metadata.title) {
    parts.push(html`<em class="bib-inline-title">${metadata.title}</em>`);
  }
  if (metadata.container_title) {
    parts.push(html`<em class="bib-inline-venue">${metadata.container_title}</em>`);
  }
  if (parts.length === 0) return html``;
  return html`<span class="bib-inline">${parts.map((p, i) => html`${i > 0 ? '. ' : ''}${p}`)}.</span>`;
}

// Plain-text bibliographic citation used in Markdown exports and
// "Cite this node" copy blocks.
export function formatPlainBibCitation(
  metadata: SourceMetadata | undefined,
  fallbackTitle: string,
  ref?: ExternalRef,
): string {
  const parts: string[] = [];
  if (metadata && metadata.authors.length > 0) {
    parts.push(formatAuthors(metadata.authors, 5));
  }
  if (metadata?.year !== undefined) {
    parts.push(`(${metadata.year})`);
  }
  parts.push(metadata?.title ?? fallbackTitle);
  if (metadata?.container_title) {
    parts.push(metadata.container_title);
  }
  if (ref) {
    parts.push(externalRefLabel(ref));
  }
  return parts.join('. ');
}
