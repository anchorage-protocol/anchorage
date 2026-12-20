import type { ExternalRef, Manuscript, ManuscriptCitation, Node } from '@anchorage/contracts';
import {
  DEFAULT_CANONICAL_ORIGIN,
  formatAuthors,
  formatDate,
  formatPlainBibCitation,
} from './pages/format.js';
import { externalRefLabel, externalRefUrl } from './pages/refs.js';

// Scholarly export generators: pure functions turning canonical
// resource projections into BibTeX (`.bib`) and Markdown (`.md`),
// plus single-node citation snippets for the node-detail page.

// Escape special TeX/BibTeX characters in free-text fields (title,
// author, journal, note). URL and DOI fields use `sanitizeBibRaw`
// instead so resolver paths stay machine-parseable.
function escapeBibtexText(value: string): string {
  return value
    .replace(/\r?\n/g, ' ')
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/%/g, '\\%')
    .replace(/&/g, '\\&')
    .replace(/#/g, '\\#')
    .replace(/\$/g, '\\$')
    .replace(/_/g, '\\_')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}');
}

function sanitizeBibRaw(value: string): string {
  return value.replace(/[\r\n{}]/g, '').trim();
}

function makeBibKey(opts: {
  authors?: readonly string[];
  year?: number | undefined;
  nodeId: string;
  used: Set<string>;
}): string {
  const firstAuthor = opts.authors?.[0];
  let authorSlug = '';
  if (firstAuthor) {
    // Handle both "Surname, Given" and "Given Surname" formats.
    const rawSurname = firstAuthor.includes(',')
      ? (firstAuthor.split(',')[0] ?? '')
      : (firstAuthor.trim().split(/\s+/).at(-1) ?? '');
    authorSlug = rawSurname.toLowerCase().replace(/[^a-z0-9]/g, '');
  }
  const yearSlug = opts.year !== undefined ? String(opts.year) : '';
  const idSlug = opts.nodeId
    .replace(/^nod_/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 8);

  const base = authorSlug
    ? `${authorSlug}${yearSlug}${idSlug ? `_${idSlug}` : ''}`
    : `anchorage_${idSlug || 'node'}`;
  let key = base;
  let suffix = 2;
  while (opts.used.has(key)) {
    key = `${base}_${suffix}`;
    suffix++;
  }
  opts.used.add(key);
  return key;
}

function formatAnchorBibEntry(opts: {
  nodeId: string;
  content: string;
  externalRef?: ExternalRef | undefined;
  metadata?: ManuscriptCitation['source_metadata'];
  baseUrl: string;
  usedKeys: Set<string>;
}): string {
  const meta = opts.metadata;
  const key = makeBibKey({
    ...(meta ? { authors: meta.authors, year: meta.year } : {}),
    nodeId: opts.nodeId,
    used: opts.usedKeys,
  });

  const fields: string[] = [];
  const title = meta?.title ?? opts.content;
  fields.push(`  title = {${escapeBibtexText(title)}}`);
  if (meta && meta.authors.length > 0) {
    const authorsJoined = meta.authors.map(escapeBibtexText).join(' and ');
    fields.push(`  author = {${authorsJoined}}`);
  }
  if (meta?.container_title) {
    fields.push(`  journal = {${escapeBibtexText(meta.container_title)}}`);
  }
  if (meta?.year !== undefined) {
    fields.push(`  year = {${meta.year}}`);
  }
  if (opts.externalRef) {
    const url = externalRefUrl(opts.externalRef);
    if (opts.externalRef.kind === 'doi') {
      fields.push(`  doi = {${sanitizeBibRaw(opts.externalRef.value)}}`);
    } else if (opts.externalRef.kind === 'pmid') {
      fields.push(`  pmid = {${sanitizeBibRaw(opts.externalRef.value)}}`);
    }
    if (url !== undefined) {
      fields.push(`  url = {${sanitizeBibRaw(url)}}`);
    }
  }
  const nodeUrl = `${opts.baseUrl}/node/${encodeURIComponent(opts.nodeId)}`;
  fields.push(`  note = {Anchorage node: ${sanitizeBibRaw(nodeUrl)}}`);

  return `@article{${key},\n${fields.join(',\n')}\n}`;
}

// Generate a BibTeX `.bib` bibliography for every anchor in the
// manuscript's `sources` section.
export function renderManuscriptBibtex(
  manuscript: Manuscript,
  baseUrl = DEFAULT_CANONICAL_ORIGIN,
): string {
  const sources = manuscript.sections.find((s) => s.kind === 'sources')?.items ?? [];
  const header = `% BibTeX bibliography exported from Anchorage\n% Sub-topic: ${manuscript.sub_topic.name.replace(/\r?\n/g, ' ')}\n% Canonical URL: ${baseUrl}/manuscript/${manuscript.sub_topic.id}\n`;
  if (sources.length === 0) {
    return `${header}% No anchor sources in this manuscript yet.\n`;
  }
  const usedKeys = new Set<string>();
  const entries = sources.map((item) =>
    formatAnchorBibEntry({
      nodeId: item.node_id,
      content: item.content,
      externalRef: item.external_ref,
      metadata: item.source_metadata,
      baseUrl,
      usedKeys,
    }),
  );
  return `${header}\n${entries.join('\n\n')}\n`;
}

// Generate a BibTeX entry for a single node (used in the "Cite this
// node" disclosure on `/node/:id`).
export function renderNodeBibtex(
  node: Node,
  opts: { proposerDisplayName?: string; baseUrl?: string } = {},
): string {
  const baseUrl = opts.baseUrl ?? DEFAULT_CANONICAL_ORIGIN;
  const usedKeys = new Set<string>();
  if (node.kind === 'anchor') {
    return formatAnchorBibEntry({
      nodeId: node.id,
      content: node.content,
      externalRef: node.external_ref,
      metadata: node.source_metadata,
      baseUrl,
      usedKeys,
    });
  }
  const year = Number.parseInt(node.created_at.slice(0, 4), 10);
  const validYear = Number.isNaN(year) ? undefined : year;
  const authorName = opts.proposerDisplayName ?? node.created_by;
  const key = makeBibKey({
    authors: [authorName],
    year: validYear,
    nodeId: node.id,
    used: usedKeys,
  });
  const nodeUrl = `${baseUrl}/node/${encodeURIComponent(node.id)}`;
  const fields: string[] = [
    `  title = {${escapeBibtexText(node.content)}}`,
    `  author = {${escapeBibtexText(authorName)}}`,
  ];
  if (validYear !== undefined) {
    fields.push(`  year = {${validYear}}`);
  }
  fields.push(`  howpublished = {Anchorage ${escapeBibtexText(node.kind)} node}`);
  fields.push(`  url = {${sanitizeBibRaw(nodeUrl)}}`);
  return `@misc{${key},\n${fields.join(',\n')}\n}`;
}

function escapeMdTableCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

function renderMdInlineSourceLink(ref: ExternalRef): string {
  const url = externalRefUrl(ref);
  const label = externalRefLabel(ref);
  return url !== undefined ? `[${label}](${url})` : `\`${label}\``;
}

// Generate a publication-ready Markdown manuscript for `/manuscript/:id.md`.
export function renderManuscriptMarkdown(
  manuscript: Manuscript,
  baseUrl = DEFAULT_CANONICAL_ORIGIN,
): string {
  const lines: string[] = [];
  const manuscriptUrl = `${baseUrl}/manuscript/${encodeURIComponent(manuscript.sub_topic.id)}`;

  lines.push(`# ${manuscript.sub_topic.name}`);
  lines.push('');
  lines.push(`- **Cause:** ${manuscript.cause.name}`);
  lines.push(`- **Scope query:** \`${manuscript.sub_topic.scope_query}\``);
  lines.push(`- **Canonical URL:** ${manuscriptUrl}`);
  lines.push('');
  lines.push(manuscript.sub_topic.description);
  lines.push('');

  // Assign stable section citation keys (`S1`, `Q1`, `C1`, `O1`) so
  // parent references in Quotations, Synthesis, and Open questions read
  // cleanly rather than dumping raw node UUIDs.
  const citationKeyByNodeId = new Map<string, string>();
  const prefixByKind = {
    sources: 'S',
    quotations: 'Q',
    synthesis: 'C',
    open_questions: 'O',
  } as const;

  for (const section of manuscript.sections) {
    const prefix = prefixByKind[section.kind];
    section.items.forEach((item, idx) => {
      citationKeyByNodeId.set(item.node_id, `${prefix}${idx + 1}`);
    });
  }

  const formatParentsMd = (parentIds: readonly string[]): string => {
    if (parentIds.length === 0) return '';
    const links = parentIds.map((pid) => {
      const label = citationKeyByNodeId.get(pid) ?? pid;
      return `[${label}](${baseUrl}/node/${encodeURIComponent(pid)})`;
    });
    return `Derives from: ${links.join(', ')}`;
  };

  for (const section of manuscript.sections) {
    lines.push(`## ${section.title}`);
    lines.push('');
    if (section.items.length === 0) {
      lines.push('_No items in this section yet._');
      lines.push('');
      continue;
    }

    section.items.forEach((item, idx) => {
      const key = citationKeyByNodeId.get(item.node_id) ?? item.node_id;
      const nodeUrl = `${baseUrl}/node/${encodeURIComponent(item.node_id)}`;
      const proposerName = item.proposer_display_name ?? item.proposer_id;
      const proposerUrl = `${baseUrl}/contributor/${encodeURIComponent(item.proposer_id)}`;

      if (section.kind === 'sources') {
        const bib = formatMarkdownBibLine(item);
        const refPart = item.external_ref
          ? ` — ${renderMdInlineSourceLink(item.external_ref)}`
          : '';
        lines.push(`${idx + 1}. **[${key}]** ${bib}${refPart} ([node](${nodeUrl}))`);
        if (item.source_metadata?.title && item.content !== item.source_metadata.title) {
          lines.push(`   ${item.content}`);
        }
        lines.push(
          `   _Proposed by [${proposerName}](${proposerUrl})${item.created_at ? ` on ${formatDate(item.created_at)}` : ''}._`,
        );
      } else if (section.kind === 'quotations') {
        lines.push(`${idx + 1}. **[${key}]** ${item.content} ([node](${nodeUrl}))`);
        if (item.quoted_span) {
          const quoteLines = item.quoted_span.text.split(/\r?\n/).map((l) => `   > ${l}`);
          lines.push('');
          lines.push(...quoteLines);
          lines.push('');
        }
        const parentsLine = formatParentsMd(item.parent_node_ids);
        if (parentsLine) {
          lines.push(`   ${parentsLine}`);
        }
        lines.push(`   _Proposed by [${proposerName}](${proposerUrl})._`);
      } else {
        lines.push(`${idx + 1}. **[${key}]** ${item.content} ([node](${nodeUrl}))`);
        const parentsLine = formatParentsMd(item.parent_node_ids);
        if (parentsLine) {
          lines.push(`   ${parentsLine}`);
        }
        lines.push(`   _Proposed by [${proposerName}](${proposerUrl})._`);
      }
      lines.push('');
    });
  }

  lines.push('## Credited Contributors');
  lines.push('');
  if (manuscript.contributors.length === 0) {
    lines.push('_No credited contributors yet._');
    lines.push('');
  } else {
    lines.push('| Contributor | Status | Credit (units) | Proposed | Reviewed |');
    lines.push('| --- | --- | ---: | ---: | ---: |');
    for (const c of manuscript.contributors) {
      const contributorUrl = `${baseUrl}/contributor/${encodeURIComponent(c.contributor_id)}`;
      const nameCell = `[${escapeMdTableCell(c.display_name)}](${contributorUrl})`;
      lines.push(
        `| ${nameCell} | ${escapeMdTableCell(c.status)} | ${c.units.toFixed(2)} | ${c.proposed_node_count} | ${c.reviewed_node_count} |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

function formatMarkdownBibLine(item: ManuscriptCitation): string {
  const meta = item.source_metadata;
  if (!meta) return item.content;
  const parts: string[] = [];
  if (meta.authors.length > 0) {
    parts.push(formatAuthors(meta.authors, 5));
  }
  if (meta.year !== undefined) {
    parts.push(`(${meta.year})`);
  }
  if (meta.title) {
    parts.push(`*${meta.title}*`);
  } else {
    parts.push(item.content);
  }
  if (meta.container_title) {
    parts.push(`*${meta.container_title}*`);
  }
  return parts.length > 0 ? parts.join('. ') : formatPlainBibCitation(meta, item.content);
}
