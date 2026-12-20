import type { ExternalRef } from '@anchorage/contracts';
import { html, type Raw } from '../render.js';

// Shared external-ref renderer for every page and export that links
// a primary source (node detail, manuscript, proposal detail,
// curator unresolvable list, BibTeX/Markdown exports). One copy so
// the two safety properties below cannot half-land across surfaces:
//
// 1. URL anchors resolve to a clickable link only for http/https.
//    The `html` template escapes attribute breakout, but escaping
//    does nothing about the *scheme* — a stored `javascript:` URI
//    would be a click-to-execute XSS the moment URL anchors are
//    enabled. Anything else renders as escaped plain text.
//
// 2. DOI suffixes are percent-encoded with `/` preserved. DOIs
//    legitimately contain `#`, `?`, and `%` (the Crossref charset);
//    unencoded they truncate or corrupt the doi.org resolver path.
//    Same treatment the server's own Crossref client applies.
export function externalRefUrl(ref: ExternalRef): string | undefined {
  switch (ref.kind) {
    case 'pmid':
      return `https://pubmed.ncbi.nlm.nih.gov/${ref.value}/`;
    case 'doi':
      return `https://doi.org/${encodeDoiSuffix(ref.value)}`;
    case 'url':
      return isHttpUrl(ref.value) ? ref.value : undefined;
  }
}

export function externalRefLabel(ref: ExternalRef): string {
  switch (ref.kind) {
    case 'pmid':
      return `PMID ${ref.value}`;
    case 'doi':
      return `DOI ${ref.value}`;
    case 'url':
      return ref.value;
  }
}

export function renderExternalRef(ref: ExternalRef): Raw {
  const url = externalRefUrl(ref);
  const label = externalRefLabel(ref);
  if (url !== undefined) {
    return html`<a class="ext-ref ext-ref-${ref.kind}" href="${url}">${label}</a>`;
  }
  return html`<span class="node-id">${label}</span>`;
}

export function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export function encodeDoiSuffix(doi: string): string {
  return doi.split('/').map(encodeURIComponent).join('/');
}
