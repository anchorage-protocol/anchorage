import type { ActivityEntry } from '@anchorage/contracts';
import { DEFAULT_CANONICAL_ORIGIN, nodeKindLabel, proposalKindLabel } from './pages/format.js';

// Atom 1.0 XML feed generator for `/feed.xml` and
// `/sub-topic/:id/feed.xml`. Zero dependencies, strict XML 1.0
// escaping and control-character stripping.

const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

// Strip XML 1.0 illegal control characters (0x00–0x08, 0x0B, 0x0C,
// 0x0E–0x1F, 0x7F) before entity-escaping so untrusted graph prose
// can never produce malformed XML.
function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const forbidden =
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f;
    if (!forbidden) out += value[i];
  }
  return out;
}

export function escapeXml(value: string): string {
  return stripControlChars(value).replace(/[&<>"']/g, (c) => XML_ESCAPES[c] ?? c);
}

export interface AtomFeedOpts {
  title: string;
  subtitle?: string;
  feedPath: string;
  alternatePath: string;
  entries: readonly ActivityEntry[];
  baseUrl?: string;
}

export function renderAtomFeed(opts: AtomFeedOpts): string {
  const baseUrl = opts.baseUrl ?? DEFAULT_CANONICAL_ORIGIN;
  const feedUrl = `${baseUrl}${opts.feedPath}`;
  const alternateUrl = `${baseUrl}${opts.alternatePath}`;
  const updated = opts.entries[0]?.timestamp ?? '1970-01-01T00:00:00.000Z';

  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${escapeXml(feedUrl)}</id>`,
    `  <title>${escapeXml(opts.title)}</title>`,
  ];
  if (opts.subtitle) {
    lines.push(`  <subtitle>${escapeXml(opts.subtitle)}</subtitle>`);
  }
  lines.push(
    `  <link href="${escapeXml(feedUrl)}" rel="self" type="application/atom+xml"/>`,
    `  <link href="${escapeXml(alternateUrl)}" rel="alternate" type="text/html"/>`,
    `  <updated>${escapeXml(updated)}</updated>`,
  );

  for (const entry of opts.entries) {
    const targetPath =
      entry.kind === 'node_accepted'
        ? `/node/${encodeURIComponent(entry.id)}`
        : `/proposal/${encodeURIComponent(entry.id)}`;
    const entryUrl = `${baseUrl}${targetPath}`;
    const entryId = `${entryUrl}#${entry.kind}`;
    const actionLabel = activityActionLabel(entry);
    const title = `[${actionLabel}] ${entry.summary}`;
    const scope = entry.sub_topic_name
      ? `${entry.cause_name} / ${entry.sub_topic_name}`
      : entry.cause_name;
    const summaryText = `${actionLabel} by ${entry.actor_display_name} in ${scope}: ${entry.summary}`;
    const actorUri = `${baseUrl}/contributor/${encodeURIComponent(entry.actor_id)}`;

    lines.push(
      '  <entry>',
      `    <id>${escapeXml(entryId)}</id>`,
      `    <title>${escapeXml(title)}</title>`,
      `    <link href="${escapeXml(entryUrl)}" rel="alternate" type="text/html"/>`,
      `    <updated>${escapeXml(entry.timestamp)}</updated>`,
      '    <author>',
      `      <name>${escapeXml(entry.actor_display_name)}</name>`,
      `      <uri>${escapeXml(actorUri)}</uri>`,
      '    </author>',
      `    <category term="${escapeXml(entry.kind)}" label="${escapeXml(actionLabel)}"/>`,
      `    <summary type="text">${escapeXml(summaryText)}</summary>`,
      '  </entry>',
    );
  }

  lines.push('</feed>', '');
  return lines.join('\n');
}

function activityActionLabel(entry: ActivityEntry): string {
  switch (entry.kind) {
    case 'node_accepted':
      return entry.node_kind ? `Accepted ${nodeKindLabel(entry.node_kind)}` : 'Accepted node';
    case 'proposal_staged':
      return entry.proposal_kind
        ? `Staged ${proposalKindLabel(entry.proposal_kind)} proposal`
        : 'Staged proposal';
    case 'proposal_resolved':
      return entry.proposal_kind
        ? `Resolved ${proposalKindLabel(entry.proposal_kind)} proposal`
        : 'Resolved proposal';
  }
}
