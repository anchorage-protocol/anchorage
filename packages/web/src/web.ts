import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CauseId,
  IdentityId,
  NodeId,
  ProposalId,
  ServerError,
  SubTopicId,
} from '@anchorage/contracts';
import { renderManuscriptBibtex, renderManuscriptMarkdown } from './exports.js';
import { renderAtomFeed } from './feed.js';
import { renderActivityPage } from './pages/activity.js';
import { renderContributorPage } from './pages/contributor.js';
import { renderCuratorIdentityClustersPage } from './pages/curator-identity-clusters.js';
import { renderCuratorIndexPage } from './pages/curator-index.js';
import { renderCuratorQueuePage } from './pages/curator-queue.js';
import { renderCuratorUnresolvablePage } from './pages/curator-unresolvable.js';
import { renderHomePage } from './pages/home.js';
import { notFoundBody } from './pages/layout.js';
import { renderManuscriptPage } from './pages/manuscript.js';
import { renderNodePage } from './pages/node.js';
import { renderProposalPage } from './pages/proposal.js';
import { renderSubTopicPage } from './pages/sub-topic.js';
import type { AnchorageCuratorReader, AnchorageReader } from './reader.js';
import { renderDocument } from './render.js';
import { baselineStylesheet } from './styles.js';

// `node:http`-shaped web handler for the read-only HTML, scholarly
// export, and Atom feed surface over the in-process `AnchorageReader`.
//
// Routes:
//   GET /                                        → home page (cause list + onboarding)
//   GET /activity                                → chronological research activity timeline
//   GET /feed.xml                                → Atom 1.0 activity feed (whole instance)
//   GET /sub-topic/:id                           → sub-topic page (lineage + nodes + frontier)
//   GET /sub-topic/:id/feed.xml                  → Atom 1.0 activity feed (single sub-topic)
//   GET /node/:id                                → node-detail page
//   GET /proposal/:id                            → public proposal detail + peer review votes
//   GET /contributor/:id                         → contributor profile + eligibility tiers
//   GET /manuscript/:id                          → manuscript projection HTML
//   GET /manuscript/:id.bib                      → BibTeX export of anchor sources
//   GET /manuscript/:id.md                       → Markdown manuscript export
//   GET /manuscript/:id.json                     → structured JSON Manuscript export
//   GET /curator                                 → curator console index (gated)
//   GET /curator/queue?cause_id=...              → moderation queue (gated)
//   GET /curator/identity-clusters               → identity-clusters view (gated)
//   GET /curator/unresolvable?cause_id=...       → unresolvable-anchor view (gated)
//   GET /healthz                                 → liveness probe (JSON `{ ok: true }`)

export interface WebHandlerOpts {
  reader: AnchorageReader;
  // Curator-side reader (slice 7b). Optional: omit to leave the
  // `/curator/*` routes unmounted (404 by route absence).
  curatorReader?: AnchorageCuratorReader;
  // Optional in-band second factor for `/curator/*`.
  curatorToken?: string;
  // Outbound info log sink. Defaults to `console.log`.
  log?: (message: string, fields?: Record<string, unknown>) => void;
  // Hook for uncaught throws inside the request handler.
  onError?: (err: unknown, context: { method: string; pathname: string }) => void;
}

export type WebHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export function buildWebHandler(opts: WebHandlerOpts): WebHandler {
  const reader = opts.reader;
  const curatorReader = opts.curatorReader;
  const curatorToken = opts.curatorToken;
  const log = opts.log ?? defaultLog;
  const onError = opts.onError ?? defaultOnError;

  return async (req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://anchorage.local');
    const pathname = url.pathname;

    try {
      if (pathname === '/healthz') {
        if (method !== 'GET') {
          sendMethodNotAllowed(res, ['GET']);
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, ['GET', 'HEAD']);
        return;
      }

      if (pathname === '/') {
        const data = await reader.getCauseDirectory();
        log('web.page.home', { causes: data.causes.length });
        sendHtml(res, 200, renderHomePage(data), method, 'public');
        return;
      }

      if (pathname === '/activity') {
        const feed = await reader.getActivityFeed({ limit: 50 });
        log('web.page.activity', { entries: feed.entries.length });
        sendHtml(res, 200, renderActivityPage(feed), method, 'public');
        return;
      }

      if (pathname === '/feed.xml') {
        const feed = await reader.getActivityFeed({ limit: 50 });
        log('web.feed.instance', { entries: feed.entries.length });
        const xml = renderAtomFeed({
          title: 'Anchorage Activity Feed',
          subtitle: 'Cooperative open research with auditable lineage.',
          feedPath: '/feed.xml',
          alternatePath: '/activity',
          entries: feed.entries,
        });
        sendContent(res, 200, 'application/atom+xml; charset=utf-8', xml, method, 'public');
        return;
      }

      const subTopicFeedId = matchSubTopicFeedRoute(pathname);
      if (subTopicFeedId !== undefined) {
        const parsed = SubTopicId.safeParse(subTopicFeedId);
        if (!parsed.success) {
          sendHtmlNotFound(res, 'Unknown sub-topic', `No feed at ${pathname}.`, method);
          return;
        }
        const [detail, feed] = await Promise.all([
          reader.getSubTopicDetail(parsed.data),
          reader.getActivityFeed({ sub_topic_id: parsed.data, limit: 50 }),
        ]);
        log('web.feed.sub_topic', {
          sub_topic_id: parsed.data,
          entries: feed.entries.length,
        });
        const xml = renderAtomFeed({
          title: `${detail.sub_topic.name} — Anchorage`,
          subtitle: `${detail.cause.name}: ${detail.sub_topic.description}`,
          feedPath: `/sub-topic/${encodeURIComponent(parsed.data)}/feed.xml`,
          alternatePath: `/sub-topic/${encodeURIComponent(parsed.data)}`,
          entries: feed.entries,
        });
        sendContent(res, 200, 'application/atom+xml; charset=utf-8', xml, method, 'public');
        return;
      }

      const subTopicId = matchSubTopicRoute(pathname);
      if (subTopicId !== undefined) {
        const parsed = SubTopicId.safeParse(subTopicId);
        if (!parsed.success) {
          sendHtmlNotFound(res, 'Unknown sub-topic', `No sub-topic at ${pathname}.`, method);
          return;
        }
        const [detail, subgraph, frontier] = await Promise.all([
          reader.getSubTopicDetail(parsed.data),
          reader.getSubgraph(parsed.data),
          reader.queryFrontier(parsed.data),
        ]);
        log('web.page.sub_topic', { sub_topic_id: parsed.data });
        sendHtml(res, 200, renderSubTopicPage({ detail, subgraph, frontier }), method, 'public');
        return;
      }

      const nodeIdRaw = matchNodeRoute(pathname);
      if (nodeIdRaw !== undefined) {
        const parsed = NodeId.safeParse(nodeIdRaw);
        if (!parsed.success) {
          sendHtmlNotFound(res, 'Unknown node', `No node at ${pathname}.`, method);
          return;
        }
        const neighborhood = await reader.getNodeNeighborhood(parsed.data);
        log('web.page.node', { node_id: parsed.data });
        sendHtml(res, 200, renderNodePage(neighborhood), method, 'public');
        return;
      }

      const proposalIdRaw = matchProposalRoute(pathname);
      if (proposalIdRaw !== undefined) {
        const parsed = ProposalId.safeParse(proposalIdRaw);
        if (!parsed.success) {
          sendHtmlNotFound(res, 'Unknown proposal', `No proposal at ${pathname}.`, method);
          return;
        }
        const detail = await reader.getProposalDetail(parsed.data);
        log('web.page.proposal', { proposal_id: parsed.data });
        sendHtml(res, 200, renderProposalPage(detail), method, 'public');
        return;
      }

      // Check scholarly export routes (`/manuscript/:id.{bib,md,json}`)
      // before the HTML manuscript route so extension suffixes never
      // collide with raw sub-topic IDs.
      const manuscriptExport = matchManuscriptExportRoute(pathname);
      if (manuscriptExport !== undefined) {
        const parsed = SubTopicId.safeParse(manuscriptExport.id);
        if (!parsed.success) {
          sendHtmlNotFound(
            res,
            'Unknown sub-topic',
            `No manuscript export at ${pathname}.`,
            method,
          );
          return;
        }
        const manuscript = await reader.getManuscript(parsed.data);
        log('web.export.manuscript', {
          sub_topic_id: parsed.data,
          format: manuscriptExport.format,
        });
        if (manuscriptExport.format === 'bib') {
          sendContent(
            res,
            200,
            'application/x-bibtex; charset=utf-8',
            renderManuscriptBibtex(manuscript),
            method,
            'public',
          );
        } else if (manuscriptExport.format === 'md') {
          sendContent(
            res,
            200,
            'text/markdown; charset=utf-8',
            renderManuscriptMarkdown(manuscript),
            method,
            'public',
          );
        } else {
          sendContent(
            res,
            200,
            'application/json; charset=utf-8',
            `${JSON.stringify(manuscript, null, 2)}\n`,
            method,
            'public',
          );
        }
        return;
      }

      const manuscriptIdRaw = matchManuscriptRoute(pathname);
      if (manuscriptIdRaw !== undefined) {
        const parsed = SubTopicId.safeParse(manuscriptIdRaw);
        if (!parsed.success) {
          sendHtmlNotFound(res, 'Unknown sub-topic', `No manuscript at ${pathname}.`, method);
          return;
        }
        const manuscript = await reader.getManuscript(parsed.data);
        log('web.page.manuscript', { sub_topic_id: parsed.data });
        sendHtml(res, 200, renderManuscriptPage(manuscript), method, 'public');
        return;
      }

      const contributorIdRaw = matchContributorRoute(pathname);
      if (contributorIdRaw !== undefined) {
        const parsed = IdentityId.safeParse(contributorIdRaw);
        if (!parsed.success) {
          sendHtmlNotFound(res, 'Unknown contributor', `No contributor at ${pathname}.`, method);
          return;
        }
        const profile = await reader.getContributorProfile(parsed.data);
        log('web.page.contributor', { identity_id: parsed.data });
        sendHtml(res, 200, renderContributorPage(profile), method, 'public');
        return;
      }

      // Curator console (slice 7b). Gated by `curatorReader` presence.
      if (curatorReader !== undefined) {
        if (
          curatorToken !== undefined &&
          (pathname === '/curator' || pathname.startsWith('/curator/')) &&
          !basicAuthPasswordMatches(req, curatorToken)
        ) {
          sendCuratorAuthRequired(res);
          return;
        }
        if (pathname === '/curator' || pathname === '/curator/') {
          const directory = await reader.getCauseDirectory();
          log('web.page.curator.index', { causes: directory.causes.length });
          sendHtml(res, 200, renderCuratorIndexPage(directory), method);
          return;
        }
        if (pathname === '/curator/queue') {
          const causeIdRaw = url.searchParams.get('cause_id');
          let causeId: CauseId | undefined;
          if (causeIdRaw !== null && causeIdRaw.length > 0) {
            const parsed = CauseId.safeParse(causeIdRaw);
            if (!parsed.success) {
              sendHtmlNotFound(res, 'Unknown cause', `No cause with id ${causeIdRaw}.`, method);
              return;
            }
            causeId = parsed.data;
          }
          const queue = await curatorReader.getCuratorQueue(
            causeId !== undefined ? { cause_id: causeId } : undefined,
          );
          log('web.page.curator.queue', {
            proposal_count: queue.proposals.length,
            cause_id: causeId,
          });
          sendHtml(
            res,
            200,
            renderCuratorQueuePage({
              proposals: queue.proposals,
              ...(causeId !== undefined ? { cause_id: causeId } : {}),
            }),
            method,
          );
          return;
        }
        if (pathname === '/curator/identity-clusters') {
          const clusters = await curatorReader.getCuratorIdentityClusters();
          log('web.page.curator.identity_clusters', { pair_count: clusters.pairs.length });
          sendHtml(res, 200, renderCuratorIdentityClustersPage(clusters), method);
          return;
        }
        if (pathname === '/curator/unresolvable') {
          const causeIdRaw = url.searchParams.get('cause_id');
          let causeId: CauseId | undefined;
          if (causeIdRaw !== null && causeIdRaw.length > 0) {
            const parsed = CauseId.safeParse(causeIdRaw);
            if (!parsed.success) {
              sendHtmlNotFound(res, 'Unknown cause', `No cause with id ${causeIdRaw}.`, method);
              return;
            }
            causeId = parsed.data;
          }
          const flagged = await curatorReader.getCuratorUnresolvableAnchors(
            causeId !== undefined ? { cause_id: causeId } : undefined,
          );
          log('web.page.curator.unresolvable', {
            anchor_count: flagged.anchors.length,
            cause_id: causeId,
          });
          sendHtml(
            res,
            200,
            renderCuratorUnresolvablePage({
              anchors: flagged.anchors,
              ...(causeId !== undefined ? { cause_id: causeId } : {}),
            }),
            method,
          );
          return;
        }
      }

      sendHtmlNotFound(res, 'Page not found', `No page at ${pathname}.`, method);
    } catch (err) {
      if (err instanceof ServerError) {
        if (err.code === 'not_found') {
          sendHtmlNotFound(res, 'Not found', err.message, method);
          return;
        }
        if (err.code === 'invalid_input') {
          sendHtmlError(res, 400, 'Bad request', err.message, method);
          return;
        }
        if (err.code === 'permission_denied') {
          onError(err, { method, pathname });
          sendHtmlError(res, 403, 'Forbidden', err.message, method);
          return;
        }
        onError(err, { method, pathname });
        sendHtmlError(res, 500, 'Internal error', 'The server encountered an error.', method);
        return;
      }
      onError(err, { method, pathname });
      if (!res.writableEnded) {
        sendHtmlError(res, 500, 'Internal error', 'The server encountered an error.', method);
      }
    }
  };
}

// Path-matching helpers. Exported for isolated routing unit tests.

export function matchSubTopicRoute(pathname: string): string | undefined {
  return matchSingleSegmentRoute(pathname, '/sub-topic/');
}

export function matchSubTopicFeedRoute(pathname: string): string | undefined {
  const prefix = '/sub-topic/';
  const suffix = '/feed.xml';
  if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) return undefined;
  const rawId = pathname.slice(prefix.length, pathname.length - suffix.length);
  if (rawId.length === 0 || rawId.includes('/')) return undefined;
  try {
    return decodeURIComponent(rawId);
  } catch {
    return undefined;
  }
}

export function matchNodeRoute(pathname: string): string | undefined {
  return matchSingleSegmentRoute(pathname, '/node/');
}

export function matchProposalRoute(pathname: string): string | undefined {
  return matchSingleSegmentRoute(pathname, '/proposal/');
}

export function matchContributorRoute(pathname: string): string | undefined {
  return matchSingleSegmentRoute(pathname, '/contributor/');
}

export type ManuscriptExportFormat = 'bib' | 'md' | 'json';

export function matchManuscriptExportRoute(
  pathname: string,
): { id: string; format: ManuscriptExportFormat } | undefined {
  const prefix = '/manuscript/';
  if (!pathname.startsWith(prefix)) return undefined;
  const rest = pathname.slice(prefix.length);
  if (rest.length === 0 || rest.includes('/')) return undefined;
  const extMatch = /^(.*)\.(bib|md|json)$/.exec(rest);
  if (!extMatch?.[1] || !extMatch[2]) return undefined;
  try {
    const id = decodeURIComponent(extMatch[1]);
    if (id.length === 0) return undefined;
    return { id, format: extMatch[2] as ManuscriptExportFormat };
  } catch {
    return undefined;
  }
}

export function matchManuscriptRoute(pathname: string): string | undefined {
  if (matchManuscriptExportRoute(pathname) !== undefined) return undefined;
  return matchSingleSegmentRoute(pathname, '/manuscript/');
}

function matchSingleSegmentRoute(pathname: string, prefix: string): string | undefined {
  if (!pathname.startsWith(prefix)) return undefined;
  const rest = pathname.slice(prefix.length);
  if (rest.length === 0 || rest.includes('/')) return undefined;
  try {
    return decodeURIComponent(rest);
  } catch {
    return undefined;
  }
}

type CachePolicy = 'public' | 'no-store';

function sendHtml(
  res: ServerResponse,
  status: number,
  body: string,
  method: string,
  cache: CachePolicy = 'no-store',
): void {
  sendContent(res, status, 'text/html; charset=utf-8', body, method, cache);
}

function sendContent(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  method: string,
  cache: CachePolicy = 'no-store',
): void {
  if (res.headersSent || res.writableEnded) return;
  const buf = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buf.byteLength,
    'Cache-Control': cache === 'public' ? 'public, max-age=60' : 'no-store',
    ...securityHeaders(),
  });
  if (method === 'HEAD') {
    res.end();
  } else {
    res.end(buf);
  }
}

function securityHeaders(): Record<string, string> {
  return {
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  };
}

function sendHtmlNotFound(
  res: ServerResponse,
  title: string,
  detail: string,
  method: string,
): void {
  const body = renderDocument({
    title: `${title} — Anchorage`,
    stylesheet: baselineStylesheet,
    body: notFoundBody(title, detail),
  });
  sendHtml(res, 404, body, method);
}

function sendHtmlError(
  res: ServerResponse,
  status: number,
  title: string,
  detail: string,
  method: string,
): void {
  const body = renderDocument({
    title: `${title} — Anchorage`,
    stylesheet: baselineStylesheet,
    body: notFoundBody(title, detail),
  });
  sendHtml(res, status, body, method);
}

function basicAuthPasswordMatches(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const m = /^Basic\s+(.+)$/i.exec(header);
  if (!m || m[1] === undefined) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(m[1], 'base64').toString('utf8');
  } catch {
    return false;
  }
  const colon = decoded.indexOf(':');
  if (colon < 0) return false;
  const password = decoded.slice(colon + 1);
  const a = Buffer.from(password, 'utf8');
  const b = Buffer.from(token, 'utf8');
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function sendCuratorAuthRequired(res: ServerResponse): void {
  if (res.headersSent || res.writableEnded) return;
  const body = 'Authentication required.';
  res.writeHead(401, {
    'WWW-Authenticate': 'Basic realm="anchorage-curator", charset="UTF-8"',
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...securityHeaders(),
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

function sendMethodNotAllowed(res: ServerResponse, allowed: string[]): void {
  if (res.headersSent || res.writableEnded) return;
  const json = JSON.stringify({ error: `method not allowed; expected ${allowed.join(' | ')}` });
  res.writeHead(405, {
    Allow: allowed.join(', '),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

function defaultLog(message: string, fields?: Record<string, unknown>): void {
  if (fields && Object.keys(fields).length > 0) {
    console.log(message, fields);
  } else {
    console.log(message);
  }
}

function defaultOnError(err: unknown, ctx: { method: string; pathname: string }): void {
  console.error(`web error ${ctx.method} ${ctx.pathname}:`, err);
}
