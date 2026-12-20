import { createServer, type Server as NodeHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type ActivityFeed,
  type CauseDirectory,
  type CauseId,
  type ContributorProfile,
  type Edge,
  type EdgeId,
  type IdentityId,
  type Manuscript,
  type Node,
  type NodeId,
  type NodeNeighborhood,
  type Proposal,
  type ProposalDetail,
  type ProposalId,
  type QueryFrontierOutput,
  ServerError,
  type Subgraph,
  type SubTopicDetail,
  type SubTopicId,
  type Timestamp,
} from '@anchorage/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { renderManuscriptBibtex, renderManuscriptMarkdown } from './exports.js';
import { escapeXml, renderAtomFeed } from './feed.js';
import { formatAuthors } from './pages/format.js';
import { externalRefUrl, renderExternalRef } from './pages/refs.js';
import type { AnchorageCuratorReader, AnchorageReader } from './reader.js';
import { escapeHtml, html, raw, renderDocument } from './render.js';
import {
  buildWebHandler,
  matchContributorRoute,
  matchManuscriptExportRoute,
  matchManuscriptRoute,
  matchNodeRoute,
  matchProposalRoute,
  matchSubTopicFeedRoute,
  matchSubTopicRoute,
} from './web.js';

// `@anchorage/web` unit + HTTP route tests using an in-memory fake
// `AnchorageReader` (keeping `@anchorage/web` free of `@anchorage/server`).

const EXPECTED_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const CAUSE_ID = 'cau_crc' as CauseId;
const SUB_TOPIC_ID = 'stp_mrd' as SubTopicId;
const ALICE_ID = 'idn_alice_001' as IdentityId;
const BOB_ID = 'idn_bob_002' as IdentityId;
const CAROL_ID = 'idn_carol_003' as IdentityId;
const ANCHOR_ID = 'nod_anchor_01' as NodeId;
const ORPHAN_ANCHOR_ID = 'nod_anchor_02' as NodeId;
const EXCERPT_ID = 'nod_excerpt_01' as NodeId;
const SYNTHESIS_ID = 'nod_synth_01' as NodeId;
const QUESTION_ID = 'nod_question_01' as NodeId;
const PROP_STAGED_ID = 'prp_staged_01' as ProposalId;
const PROP_ACCEPTED_ID = 'prp_accepted_01' as ProposalId;
const PROP_REJECTED_ID = 'prp_rejected_01' as ProposalId;
const PROP_ARCHIVED_ID = 'prp_archived_01' as ProposalId;

const TS1 = '2026-05-10T10:00:00.000Z' as Timestamp;
const TS2 = '2026-05-11T12:30:00.000Z' as Timestamp;
const TS3 = '2026-05-12T14:45:00.000Z' as Timestamp;
const TS4 = '2026-05-13T16:00:00.000Z' as Timestamp;

function makeFixtureData() {
  const cause = {
    id: CAUSE_ID,
    name: 'Colon cancer',
    description: 'Open evidence graph for colorectal oncology <verified> & open.',
    status: 'active' as const,
    created_at: TS1,
  };
  const subTopic = {
    id: SUB_TOPIC_ID,
    cause_id: CAUSE_ID,
    name: 'ctDNA-MRD',
    description: 'Circulating tumor DNA for minimal residual disease detection.',
    scope_query: 'ctDNA AND MRD AND colorectal',
    status: 'active' as const,
    created_at: TS1,
  };

  const anchorNode: Node = {
    id: ANCHOR_ID,
    kind: 'anchor',
    home_sub_topic_id: SUB_TOPIC_ID,
    scope_memberships: [],
    content: 'Reinert 2019 prospective cohort study of postoperative ctDNA',
    status: 'active',
    created_by: ALICE_ID,
    created_at: TS1,
    updated_at: TS1,
    proposal_id: PROP_ACCEPTED_ID,
    external_ref: { kind: 'pmid', value: '31070691' },
    content_hash: 'sha256:abcdef1234567890',
    last_verified_at: TS3,
    source_metadata: {
      title: 'Analysis of Plasma Cell-Free DNA by Ultradeep Sequencing in Colorectal Cancer',
      authors: [
        'Reinert, Thomas',
        'Henriksen, Tenna V.',
        'Christensen, Emil',
        'Sharma, Shruti',
        'Salari, Raheleh',
        'Sethi, Himanshu',
        'Andersen, Claus L.',
      ],
      year: 2019,
      container_title: 'JAMA Oncology',
    },
  };

  const orphanAnchorNode: Node = {
    id: ORPHAN_ANCHOR_ID,
    kind: 'anchor',
    home_sub_topic_id: SUB_TOPIC_ID,
    scope_memberships: [],
    content: 'Tie 2022 DYNAMIC trial — ctDNA-guided adjuvant therapy',
    status: 'active',
    created_by: BOB_ID,
    created_at: TS2,
    updated_at: TS2,
    external_ref: { kind: 'doi', value: '10.1056/NEJMoa2200075' },
    content_hash: 'sha256:0011223344556677',
    last_verified_at: TS3,
    source_metadata: {
      title: 'Circulating Tumor DNA Analysis Guiding Adjuvant Therapy in Stage II Colon Cancer',
      authors: ['Tie, Jeanne', 'Cohen, Joshua D.', 'Lahouel, Kamel'],
      year: 2022,
      container_title: 'New England Journal of Medicine',
    },
  };

  const excerptNode: Node = {
    id: EXCERPT_ID,
    kind: 'excerpt',
    home_sub_topic_id: SUB_TOPIC_ID,
    scope_memberships: [],
    content: 'Postoperative ctDNA positivity strongly predicted relapse',
    status: 'active',
    created_by: BOB_ID,
    created_at: TS2,
    updated_at: TS2,
    quoted_span: {
      text: 'At postoperative day 30, ctDNA-positive patients were 7 times more likely to relapse than ctDNA-negative patients.',
      offset: 0,
    },
  };

  const synthesisNode: Node = {
    id: SYNTHESIS_ID,
    kind: 'synthesis',
    home_sub_topic_id: SUB_TOPIC_ID,
    scope_memberships: [],
    content: 'Early postoperative ctDNA status stratifies stage II-III CRC recurrence risk.',
    status: 'active',
    created_by: ALICE_ID,
    created_at: TS3,
    updated_at: TS3,
  };

  const questionNode: Node = {
    id: QUESTION_ID,
    kind: 'open_question',
    home_sub_topic_id: SUB_TOPIC_ID,
    scope_memberships: [],
    content: 'Does serial ctDNA clearance after adjuvant chemotherapy predict durable cure?',
    status: 'active',
    created_by: CAROL_ID,
    created_at: TS4,
    updated_at: TS4,
  };

  const edges: Edge[] = [
    {
      id: 'edg_01' as EdgeId,
      kind: 'derives',
      from: ANCHOR_ID,
      to: EXCERPT_ID,
      status: 'active',
      created_by: BOB_ID,
      created_at: TS2,
    },
    {
      id: 'edg_02' as EdgeId,
      kind: 'derives',
      from: EXCERPT_ID,
      to: SYNTHESIS_ID,
      status: 'active',
      created_by: ALICE_ID,
      created_at: TS3,
    },
    {
      id: 'edg_03' as EdgeId,
      kind: 'derives',
      from: EXCERPT_ID,
      to: QUESTION_ID,
      status: 'active',
      created_by: CAROL_ID,
      created_at: TS4,
    },
  ];

  const causeDirectory: CauseDirectory = {
    causes: [
      {
        cause,
        sub_topics: [subTopic],
        stats: {
          active_nodes: 5,
          staged_proposals: 1,
          contributors: 3,
          last_activity_at: TS4,
        },
      },
    ],
  };

  const subTopicDetail: SubTopicDetail = {
    sub_topic: subTopic,
    cause,
    activity: {
      active_nodes: 5,
      staged_proposals: 1,
      frontier_items: 4,
    },
  };

  const subgraph: Subgraph = {
    sub_topic: subTopic,
    nodes: [anchorNode, orphanAnchorNode, excerptNode, synthesisNode, questionNode],
    edges,
  };

  const frontier: QueryFrontierOutput = {
    items: [
      {
        kind: 'needs_review',
        priority: 10,
        cause_id: CAUSE_ID,
        sub_topic_id: SUB_TOPIC_ID,
        proposal_id: PROP_STAGED_ID,
      },
      {
        kind: 'orphan_anchor',
        priority: 8,
        cause_id: CAUSE_ID,
        sub_topic_id: SUB_TOPIC_ID,
        anchor_id: ORPHAN_ANCHOR_ID,
      },
      {
        kind: 'needs_synthesis',
        priority: 5,
        cause_id: CAUSE_ID,
        sub_topic_id: SUB_TOPIC_ID,
        parent_ids: [EXCERPT_ID, ANCHOR_ID],
      },
      {
        kind: 'unresolvable_anchor',
        priority: 9,
        cause_id: CAUSE_ID,
        sub_topic_id: SUB_TOPIC_ID,
        anchor_id: ANCHOR_ID,
      },
    ],
  };

  const manuscript: Manuscript = {
    sub_topic: subTopic,
    cause,
    sections: [
      {
        kind: 'sources',
        title: 'Sources',
        items: [
          {
            node_id: ANCHOR_ID,
            kind: 'anchor',
            content: anchorNode.content,
            external_ref: anchorNode.external_ref,
            content_hash: anchorNode.content_hash,
            parent_node_ids: [],
            proposer_id: ALICE_ID,
            proposer_display_name: 'Dr. Alice Chen',
            source_metadata: anchorNode.source_metadata,
            created_at: TS1,
          },
          {
            node_id: ORPHAN_ANCHOR_ID,
            kind: 'anchor',
            content: orphanAnchorNode.content,
            external_ref: orphanAnchorNode.external_ref,
            content_hash: orphanAnchorNode.content_hash,
            parent_node_ids: [],
            proposer_id: BOB_ID,
            proposer_display_name: 'Dr. Bob Patel',
            source_metadata: orphanAnchorNode.source_metadata,
            created_at: TS2,
          },
        ],
      },
      {
        kind: 'quotations',
        title: 'Quotations',
        items: [
          {
            node_id: EXCERPT_ID,
            kind: 'excerpt',
            content: excerptNode.content,
            quoted_span: excerptNode.quoted_span,
            parent_node_ids: [ANCHOR_ID],
            proposer_id: BOB_ID,
            proposer_display_name: 'Dr. Bob Patel',
            created_at: TS2,
          },
        ],
      },
      {
        kind: 'synthesis',
        title: 'Synthesis',
        items: [
          {
            node_id: SYNTHESIS_ID,
            kind: 'synthesis',
            content: synthesisNode.content,
            parent_node_ids: [EXCERPT_ID],
            proposer_id: ALICE_ID,
            proposer_display_name: 'Dr. Alice Chen',
            created_at: TS3,
          },
        ],
      },
      {
        kind: 'open_questions',
        title: 'Open questions',
        items: [
          {
            node_id: QUESTION_ID,
            kind: 'open_question',
            content: questionNode.content,
            parent_node_ids: [EXCERPT_ID],
            proposer_id: CAROL_ID,
            proposer_display_name: 'Carol Diaz',
            created_at: TS4,
          },
        ],
      },
    ],
    contributors: [
      {
        contributor_id: ALICE_ID,
        display_name: 'Dr. Alice Chen',
        status: 'active',
        units: 3.5,
        proposed_node_count: 2,
        reviewed_node_count: 2,
      },
      {
        contributor_id: BOB_ID,
        display_name: 'Dr. Bob Patel',
        status: 'active',
        units: 2.25,
        proposed_node_count: 2,
        reviewed_node_count: 1,
      },
      {
        contributor_id: CAROL_ID,
        display_name: 'Carol Diaz',
        status: 'revoked',
        units: 1.0,
        proposed_node_count: 1,
        reviewed_node_count: 0,
      },
    ],
  };

  const stagedProposal: Proposal = {
    id: PROP_STAGED_ID,
    proposer_id: BOB_ID,
    status: 'staged',
    payload: {
      kind: 'excerpt',
      cause_id: CAUSE_ID,
      home_sub_topic_id: SUB_TOPIC_ID,
      parent_anchor_id: ANCHOR_ID,
      content: 'Serial ctDNA monitoring detected relapse a median of 8.7 months ahead of imaging',
      quoted_span: {
        text: 'ctDNA analyses revealed relapse up to 16.5 months ahead of standard-of-care radiologic imaging (mean, 8.7 months).',
        offset: 120,
      },
    },
    created_at: TS3,
    updated_at: TS4,
  };

  const proposalsById = new Map<ProposalId, ProposalDetail>([
    [
      PROP_STAGED_ID,
      {
        proposal: stagedProposal,
        proposer_display_name: 'Dr. Bob Patel',
        cause_id: CAUSE_ID,
        cause_name: cause.name,
        sub_topic_id: SUB_TOPIC_ID,
        sub_topic_name: subTopic.name,
        votes: [
          {
            reviewer_id: ALICE_ID,
            reviewer_display_name: 'Dr. Alice Chen',
            decision: 'accept',
            rationale: 'Span matches the published cohort results verbatim and fits scope.',
            created_at: TS4,
          },
          {
            reviewer_id: CAROL_ID,
            reviewer_display_name: 'Carol Diaz',
            decision: 'revise',
            rationale: 'Clarify mean vs median lead time in the claim summary.',
            created_at: TS4,
          },
        ],
        parent_nodes: [anchorNode],
      },
    ],
    [
      PROP_ACCEPTED_ID,
      {
        proposal: {
          id: PROP_ACCEPTED_ID,
          proposer_id: ALICE_ID,
          status: 'accepted',
          payload: {
            kind: 'anchor',
            cause_id: CAUSE_ID,
            home_sub_topic_id: SUB_TOPIC_ID,
            content: anchorNode.content,
            external_ref: anchorNode.external_ref,
          },
          created_at: TS1,
          updated_at: TS1,
          source_metadata: anchorNode.source_metadata,
        },
        proposer_display_name: 'Dr. Alice Chen',
        cause_id: CAUSE_ID,
        cause_name: cause.name,
        sub_topic_id: SUB_TOPIC_ID,
        sub_topic_name: subTopic.name,
        source_metadata: anchorNode.source_metadata,
        votes: [
          {
            reviewer_id: BOB_ID,
            reviewer_display_name: 'Dr. Bob Patel',
            decision: 'accept',
            rationale: 'Landmark prospective cohort in JAMA Oncology.',
            created_at: TS1,
          },
        ],
        parent_nodes: [],
      },
    ],
    [
      PROP_REJECTED_ID,
      {
        proposal: {
          id: PROP_REJECTED_ID,
          proposer_id: CAROL_ID,
          status: 'rejected',
          payload: {
            kind: 'synthesis',
            cause_id: CAUSE_ID,
            home_sub_topic_id: SUB_TOPIC_ID,
            parent_ids: [EXCERPT_ID],
            content: 'Overstated causal claim unsupported by observational cohort.',
          },
          created_at: TS2,
          updated_at: TS3,
        },
        proposer_display_name: 'Carol Diaz',
        cause_id: CAUSE_ID,
        cause_name: cause.name,
        sub_topic_id: SUB_TOPIC_ID,
        sub_topic_name: subTopic.name,
        votes: [
          {
            reviewer_id: ALICE_ID,
            reviewer_display_name: 'Dr. Alice Chen',
            decision: 'reject',
            rationale: 'Observational cohort establishes prognostic association, not causality.',
            created_at: TS3,
          },
        ],
        parent_nodes: [excerptNode],
      },
    ],
    [
      PROP_ARCHIVED_ID,
      {
        proposal: {
          id: PROP_ARCHIVED_ID,
          proposer_id: BOB_ID,
          status: 'unresolved-archived',
          payload: {
            kind: 'supersedes',
            from_node_id: ANCHOR_ID,
            to_node_id: ORPHAN_ANCHOR_ID,
            rationale: 'Replace cohort anchor with RCT anchor.',
          },
          created_at: TS2,
          updated_at: TS4,
        },
        proposer_display_name: 'Dr. Bob Patel',
        cause_id: CAUSE_ID,
        cause_name: cause.name,
        sub_topic_id: SUB_TOPIC_ID,
        sub_topic_name: subTopic.name,
        votes: [],
        parent_nodes: [anchorNode, orphanAnchorNode],
      },
    ],
  ]);

  const activityFeed: ActivityFeed = {
    entries: [
      {
        kind: 'proposal_staged',
        id: PROP_STAGED_ID,
        proposal_kind: 'excerpt',
        summary: 'Serial ctDNA monitoring <lead-time> & imaging',
        cause_id: CAUSE_ID,
        cause_name: cause.name,
        sub_topic_id: SUB_TOPIC_ID,
        sub_topic_name: subTopic.name,
        actor_id: BOB_ID,
        actor_display_name: 'Dr. Bob Patel',
        timestamp: TS4,
      },
      {
        kind: 'node_accepted',
        id: SYNTHESIS_ID,
        node_kind: 'synthesis',
        summary: synthesisNode.content,
        cause_id: CAUSE_ID,
        cause_name: cause.name,
        sub_topic_id: SUB_TOPIC_ID,
        sub_topic_name: subTopic.name,
        actor_id: ALICE_ID,
        actor_display_name: 'Dr. Alice Chen',
        timestamp: TS3,
      },
      {
        kind: 'proposal_resolved',
        id: PROP_REJECTED_ID,
        proposal_kind: 'synthesis',
        summary: '[rejected] Overstated causal claim',
        cause_id: CAUSE_ID,
        cause_name: cause.name,
        sub_topic_id: SUB_TOPIC_ID,
        sub_topic_name: subTopic.name,
        actor_id: CAROL_ID,
        actor_display_name: 'Carol Diaz',
        timestamp: TS2,
      },
    ],
  };

  const neighborhoods = new Map<NodeId, NodeNeighborhood>([
    [
      ANCHOR_ID,
      {
        node: anchorNode,
        edges: [edges[0]!],
        neighbors: [excerptNode],
        proposer_display_name: 'Dr. Alice Chen',
        home_sub_topic_name: subTopic.name,
        cause_id: CAUSE_ID,
        cause_name: cause.name,
        neighbor_proposer_names: {
          [BOB_ID]: 'Dr. Bob Patel',
        },
      },
    ],
    [
      EXCERPT_ID,
      {
        node: excerptNode,
        edges: [edges[0]!, edges[1]!],
        neighbors: [anchorNode, synthesisNode],
        proposer_display_name: 'Dr. Bob Patel',
        home_sub_topic_name: subTopic.name,
        cause_id: CAUSE_ID,
        cause_name: cause.name,
        neighbor_proposer_names: {
          [ALICE_ID]: 'Dr. Alice Chen',
        },
      },
    ],
  ]);

  const contributorProfile: ContributorProfile = {
    contributor: {
      id: ALICE_ID,
      display_name: 'Dr. Alice Chen',
      created_at: TS1,
      status: 'active',
    },
    reputation: {
      entries: [
        {
          cause_id: CAUSE_ID,
          cause_name: cause.name,
          sub_topic_id: SUB_TOPIC_ID,
          sub_topic_name: subTopic.name,
          tier: 'contributing',
        },
      ],
    },
  };

  const reader: AnchorageReader = {
    async getCauseDirectory() {
      return causeDirectory;
    },
    async getSubTopicDetail(id) {
      if (id !== SUB_TOPIC_ID) throw new ServerError('not_found', `sub-topic not found: ${id}`);
      return subTopicDetail;
    },
    async getSubgraph(id) {
      if (id !== SUB_TOPIC_ID) throw new ServerError('not_found', `sub-topic not found: ${id}`);
      return subgraph;
    },
    async getNodeNeighborhood(id) {
      const n = neighborhoods.get(id);
      if (!n) throw new ServerError('not_found', `node not found: ${id}`);
      return n;
    },
    async getContributorProfile(id) {
      if (id !== ALICE_ID) throw new ServerError('not_found', `contributor not found: ${id}`);
      return contributorProfile;
    },
    async queryFrontier(id) {
      if (id !== SUB_TOPIC_ID) throw new ServerError('not_found', `sub-topic not found: ${id}`);
      return frontier;
    },
    async getManuscript(id) {
      if (id !== SUB_TOPIC_ID) throw new ServerError('not_found', `sub-topic not found: ${id}`);
      return manuscript;
    },
    async getProposalDetail(id) {
      const p = proposalsById.get(id);
      if (!p) throw new ServerError('not_found', `proposal not found: ${id}`);
      return p;
    },
    async getActivityFeed(options) {
      const entries =
        options?.sub_topic_id !== undefined
          ? activityFeed.entries.filter((e) => e.sub_topic_id === options.sub_topic_id)
          : activityFeed.entries;
      const limit = options?.limit ?? 50;
      return { entries: entries.slice(0, limit) };
    },
  };

  const curatorReader: AnchorageCuratorReader = {
    async getCuratorQueue() {
      return { proposals: [stagedProposal] };
    },
    async getCuratorIdentityClusters() {
      return { pairs: [] };
    },
    async getCuratorUnresolvableAnchors() {
      return { anchors: [] };
    },
  };

  return { reader, curatorReader, manuscript, activityFeed };
}

let activeServer: NodeHttpServer | undefined;

async function startTestServer(opts?: { withCurator?: boolean }) {
  const fx = makeFixtureData();
  const handler = buildWebHandler({
    reader: fx.reader,
    ...(opts?.withCurator ? { curatorReader: fx.curatorReader } : {}),
    log: () => {},
    onError: () => {},
  });
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
    server.listen(0, '127.0.0.1');
  });
  activeServer = server;
  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${addr.port}`, ...fx };
}

afterEach(async () => {
  if (activeServer) {
    const s = activeServer;
    activeServer = undefined;
    await new Promise<void>((resolve, reject) => {
      s.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

describe('render primitives', () => {
  it('escapes HTML metacharacters by default', () => {
    expect(escapeHtml('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(escapeHtml('"&\'<>')).toBe('&quot;&amp;&#39;&lt;&gt;');
  });

  it('html`` escapes interpolated values but passes Raw through verbatim', () => {
    const safe = html`<p>${'<b>nope</b>'}</p>`;
    expect(safe.value).toBe('<p>&lt;b&gt;nope&lt;/b&gt;</p>');
    const composed = html`<div>${raw('<b>yes</b>')}</div>`;
    expect(composed.value).toBe('<div><b>yes</b></div>');
  });

  it('renders arrays of values by concatenation', () => {
    const items = [1, 2, 3];
    const out = html`<ul>${items.map((n) => html`<li>${n}</li>`)}</ul>`;
    expect(out.value).toBe('<ul><li>1</li><li>2</li><li>3</li></ul>');
  });

  it('renderDocument wraps a body in HTML5 shell with escaped title and Atom feed link', () => {
    const out = renderDocument({
      title: 'Title <with> tags',
      stylesheet: raw('body{color:red}'),
      body: html`<p>hi</p>`,
    });
    expect(out).toContain('<!doctype html>');
    expect(out).toContain('<title>Title &lt;with&gt; tags</title>');
    expect(out).toContain(
      '<link rel="alternate" type="application/atom+xml" title="Anchorage Activity Feed" href="/feed.xml">',
    );
    expect(out).toContain('<style>body{color:red}</style>');
    expect(out).toContain('<p>hi</p>');
  });
});

describe('route matchers', () => {
  it('matches all single-segment and compound routes', () => {
    expect(matchSubTopicRoute('/sub-topic/abc')).toBe('abc');
    expect(matchSubTopicRoute('/sub-topic/sub-topic_01HXXXX')).toBe('sub-topic_01HXXXX');
    expect(matchSubTopicFeedRoute('/sub-topic/stp_mrd/feed.xml')).toBe('stp_mrd');
    expect(matchNodeRoute('/node/nod_abc')).toBe('nod_abc');
    expect(matchProposalRoute('/proposal/prp_abc')).toBe('prp_abc');
    expect(matchContributorRoute('/contributor/idn_abc')).toBe('idn_abc');
    expect(matchManuscriptRoute('/manuscript/sub-topic_01HXXXX')).toBe('sub-topic_01HXXXX');
    expect(matchManuscriptExportRoute('/manuscript/stp_mrd.bib')).toEqual({
      id: 'stp_mrd',
      format: 'bib',
    });
    expect(matchManuscriptExportRoute('/manuscript/stp_mrd.md')).toEqual({
      id: 'stp_mrd',
      format: 'md',
    });
    expect(matchManuscriptExportRoute('/manuscript/stp_mrd.json')).toEqual({
      id: 'stp_mrd',
      format: 'json',
    });
    // Export suffixes do not collide with HTML manuscript route.
    expect(matchManuscriptRoute('/manuscript/stp_mrd.bib')).toBeUndefined();
    expect(matchManuscriptRoute('/manuscript/stp_mrd.md')).toBeUndefined();
    expect(matchManuscriptRoute('/manuscript/stp_mrd.json')).toBeUndefined();
  });

  it('returns undefined for unrelated or malformed paths', () => {
    for (const m of [
      matchSubTopicRoute,
      matchSubTopicFeedRoute,
      matchNodeRoute,
      matchProposalRoute,
      matchContributorRoute,
      matchManuscriptRoute,
      matchManuscriptExportRoute,
    ]) {
      expect(m('/')).toBeUndefined();
      expect(m('/something/else')).toBeUndefined();
    }
    expect(matchSubTopicRoute('/sub-topic')).toBeUndefined();
    expect(matchSubTopicRoute('/sub-topic/')).toBeUndefined();
    expect(matchSubTopicRoute('/sub-topic/abc/extra')).toBeUndefined();
    expect(matchSubTopicFeedRoute('/sub-topic//feed.xml')).toBeUndefined();
    expect(matchSubTopicFeedRoute('/sub-topic/a/b/feed.xml')).toBeUndefined();
    expect(matchNodeRoute('/node/')).toBeUndefined();
    expect(matchProposalRoute('/proposal/')).toBeUndefined();
    expect(matchContributorRoute('/contributor/abc/extra')).toBeUndefined();
    expect(matchManuscriptRoute('/manuscript/abc/extra')).toBeUndefined();
    expect(matchManuscriptExportRoute('/manuscript/.bib')).toBeUndefined();
    expect(matchManuscriptExportRoute('/manuscript/stp_1.txt')).toBeUndefined();
  });

  it('decodes percent-encoded segments and handles malformed encoding without throwing', () => {
    expect(matchSubTopicRoute('/sub-topic/abc%20def')).toBe('abc def');
    expect(matchSubTopicFeedRoute('/sub-topic/abc%20def/feed.xml')).toBe('abc def');
    expect(matchNodeRoute('/node/abc%20def')).toBe('abc def');
    expect(matchProposalRoute('/proposal/abc%20def')).toBe('abc def');
    expect(matchContributorRoute('/contributor/abc%20def')).toBe('abc def');
    expect(matchManuscriptRoute('/manuscript/abc%20def')).toBe('abc def');
    expect(matchManuscriptExportRoute('/manuscript/abc%20def.bib')).toEqual({
      id: 'abc def',
      format: 'bib',
    });

    expect(matchNodeRoute('/node/%zz')).toBeUndefined();
    expect(matchSubTopicRoute('/sub-topic/%')).toBeUndefined();
    expect(matchSubTopicFeedRoute('/sub-topic/%zz/feed.xml')).toBeUndefined();
    expect(matchProposalRoute('/proposal/%zz')).toBeUndefined();
    expect(matchManuscriptExportRoute('/manuscript/%zz.md')).toBeUndefined();
  });
});

describe('external-ref & formatting helpers', () => {
  it('links http/https URL anchors and renders every other scheme as plain text', () => {
    const https = renderExternalRef({ kind: 'url', value: 'https://example.test/paper' });
    expect(https.value).toContain('href="https://example.test/paper"');
    expect(externalRefUrl({ kind: 'url', value: 'https://example.test/paper' })).toBe(
      'https://example.test/paper',
    );
    for (const value of ['javascript:alert(1)', 'data:text/html,x', 'ftp://example.test/x']) {
      const out = renderExternalRef({ kind: 'url', value });
      expect(out.value, value).not.toContain('<a ');
      expect(externalRefUrl({ kind: 'url', value })).toBeUndefined();
    }
  });

  it('percent-encodes DOI suffixes, preserving slashes', () => {
    const out = renderExternalRef({ kind: 'doi', value: '10.1000/abc#frag?q' });
    expect(out.value).toContain('href="https://doi.org/10.1000/abc%23frag%3Fq"');
    expect(out.value).toContain('DOI 10.1000/abc#frag?q');
  });

  it('formatAuthors keeps <=5 authors verbatim and truncates >5 with et al.', () => {
    expect(formatAuthors(['A', 'B', 'C'])).toBe('A, B, C');
    expect(formatAuthors(['A', 'B', 'C', 'D', 'E'])).toBe('A, B, C, D, E');
    expect(formatAuthors(['A', 'B', 'C', 'D', 'E', 'F', 'G'])).toBe('A, B, C, D, E et al.');
  });

  it('escapeXml escapes XML entities and strips illegal control characters', () => {
    expect(escapeXml('<tag attr="a" & \'b\'>\u0000\u0007ok')).toBe(
      '&lt;tag attr=&quot;a&quot; &amp; &apos;b&apos;&gt;ok',
    );
  });
});

describe('homepage stats & multi-client onboarding', () => {
  it('renders live cause stats, instance summary, 4-step claim graph strip, and all MCP clients', async () => {
    const { baseUrl } = await startTestServer();
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    const body = await res.text();

    // Header navigation links to /activity and /feed.xml
    expect(body).toContain('href="/activity"');
    expect(body).toContain('href="/feed.xml"');
    // Instance summary & per-cause live stats
    expect(body).toContain('Active claims');
    expect(body).toContain('Awaiting review');
    expect(body).toContain('5</strong> active claims');
    expect(body).toContain('1</strong> staged for review');
    expect(body).toContain('3</strong> credited contributors');
    expect(body).toContain('2026-05-13');
    // 4-step How the Claim Graph Works strip
    expect(body).toContain('How the claim graph works');
    expect(body).toContain('Anchor a source');
    expect(body).toContain('Quote a verified span');
    expect(body).toContain('Peer review with calibration');
    expect(body).toContain('Synthesize with credit');
    // Multi-client onboarding (Claude Code, Cursor, Claude.ai/Desktop, @anchorage/worker)
    expect(body).toContain(
      'claude mcp add --transport http anchorage https://mcp.anchorage.science/mcp',
    );
    expect(body).toContain('.cursor/mcp.json');
    expect(body).toContain('Claude.ai &amp; Claude Desktop');
    expect(body).toContain(
      'anchorage-worker --url https://mcp.anchorage.science/mcp --budget-usd 1.00 --interval 60',
    );
    expect(body).toContain('GitHub');
    expect(body).toContain('ORCID');
    expect(body).toContain('standard MCP server over HTTP');
    // HTML escaping of cause description
    expect(body).toContain('&lt;verified&gt; &amp; open');
  });
});

describe('human display names & source_metadata rendering', () => {
  it('renders /node/:id with display names, cause/sub-topic breadcrumbs, bib card, neighbors, and Cite block', async () => {
    const { baseUrl } = await startTestServer();
    const res = await fetch(`${baseUrl}/node/${ANCHOR_ID}`);
    expect(res.status).toBe(200);
    const body = await res.text();

    // Breadcrumb uses cause name + sub-topic name
    expect(body).toContain('Colon cancer');
    expect(body).toContain(`<a href="/sub-topic/${SUB_TOPIC_ID}">ctDNA-MRD</a>`);
    // Proposer renders display name, never raw identity ID in link text
    expect(body).toContain(`<a href="/contributor/${ALICE_ID}">Dr. Alice Chen</a>`);
    expect(body).not.toContain(`>${ALICE_ID}<`);
    // Bibliographic citation card (>5 authors -> et al., venue, year, PMID, hash)
    expect(body).toContain(
      'Analysis of Plasma Cell-Free DNA by Ultradeep Sequencing in Colorectal Cancer',
    );
    expect(body).toContain(
      'Reinert, Thomas, Henriksen, Tenna V., Christensen, Emil, Sharma, Shruti, Salari, Raheleh et al.',
    );
    expect(body).toContain('JAMA Oncology');
    expect(body).toContain('2019');
    expect(body).toContain('PMID 31070691');
    expect(body).toContain('sha256:abcdef1234567890');
    // Materializing proposal link
    expect(body).toContain(`href="/proposal/${PROP_ACCEPTED_ID}"`);
    // Neighbor proposer display name
    expect(body).toContain(`<a href="/contributor/${BOB_ID}">Dr. Bob Patel</a>`);
    // Cite this node <details> block
    expect(body).toContain('<summary>Cite this node</summary>');
    expect(body).toContain(`https://anchorage.science/node/${ANCHOR_ID}`);
    expect(body).toContain('@article{');
  });

  it('renders anchor neighbor bibliographic title on excerpt /node/:id', async () => {
    const { baseUrl } = await startTestServer();
    const res = await fetch(`${baseUrl}/node/${EXCERPT_ID}`);
    expect(res.status).toBe(200);
    const body = await res.text();

    expect(body).toContain(
      'Analysis of Plasma Cell-Free DNA by Ultradeep Sequencing in Colorectal Cancer',
    );
    expect(body).toContain(`<a href="/contributor/${ALICE_ID}">Dr. Alice Chen</a>`);
    expect(body).toContain(`<a href="/contributor/${BOB_ID}">Dr. Bob Patel</a>`);
  });

  it('renders /manuscript/:id with export toolbar, display names, bib citations, and evidence lineage', async () => {
    const { baseUrl } = await startTestServer();
    const res = await fetch(`${baseUrl}/manuscript/${SUB_TOPIC_ID}`);
    expect(res.status).toBe(200);
    const body = await res.text();

    // Export toolbar
    expect(body).toContain(`href="/manuscript/${SUB_TOPIC_ID}.md"`);
    expect(body).toContain(`href="/manuscript/${SUB_TOPIC_ID}.bib"`);
    expect(body).toContain(`href="/manuscript/${SUB_TOPIC_ID}.json"`);
    expect(body).toContain(`href="/sub-topic/${SUB_TOPIC_ID}/feed.xml"`);
    // Fixed section order preserved
    const iSources = body.indexOf('Sources');
    const iQuot = body.indexOf('Quotations');
    const iSynth = body.indexOf('Synthesis');
    const iOpen = body.indexOf('Open questions');
    expect(iSources).toBeGreaterThan(-1);
    expect(iSources).toBeLessThan(iQuot);
    expect(iQuot).toBeLessThan(iSynth);
    expect(iSynth).toBeLessThan(iOpen);
    // Display names instead of raw IDs
    expect(body).toContain(`<a href="/contributor/${ALICE_ID}">Dr. Alice Chen</a>`);
    expect(body).toContain(`<a href="/contributor/${BOB_ID}">Dr. Bob Patel</a>`);
    expect(body).not.toContain(`>${ALICE_ID}<`);
    expect(body).not.toContain(`>${BOB_ID}<`);
    // Structured bibliographic citation + PMID/DOI badge
    expect(body).toContain('JAMA Oncology');
    expect(body).toContain('PMID 31070691');
    expect(body).toContain('DOI 10.1056/NEJMoa2200075');
    // Evidence lineage section
    expect(body).toContain('Evidence lineage');
    expect(body).toContain('class="lineage-tree manuscript-lineage"');
    expect(body).toContain('class="lineage-branch"');
    expect(body).toContain('class="lineage-quote"');
    // Revoked contributor flagged
    expect(body).toContain('Carol Diaz');
    expect(body).toContain('(revoked)');
  });

  it('renders /contributor/:id with sub-topic and cause names and never leaks private rep terms', async () => {
    const { baseUrl } = await startTestServer();
    const res = await fetch(`${baseUrl}/contributor/${ALICE_ID}`);
    expect(res.status).toBe(200);
    const body = await res.text();

    expect(body).toContain('Dr. Alice Chen');
    expect(body).toContain(`<a href="/sub-topic/${SUB_TOPIC_ID}">ctDNA-MRD</a>`);
    expect(body).toContain('Colon cancer');
    expect(body).toContain('actively contributing');
    expect(body).not.toMatch(/demonstrated|recent/i);
  });
});

describe('/proposal/:id & clickable proposal/frontier links', () => {
  it('renders staged excerpt proposal with status badge, quoted span, parent anchor, and review votes', async () => {
    const { baseUrl } = await startTestServer();
    const res = await fetch(`${baseUrl}/proposal/${PROP_STAGED_ID}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    const body = await res.text();

    expect(body).toContain('status-staged');
    expect(body).toContain('Dr. Bob Patel');
    expect(body).toContain('Colon cancer');
    expect(body).toContain(`<a href="/sub-topic/${SUB_TOPIC_ID}">ctDNA-MRD</a>`);
    expect(body).toContain('ctDNA analyses revealed relapse up to 16.5 months');
    expect(body).toContain(`href="/node/${ANCHOR_ID}"`);
    // Peer review votes
    expect(body).toContain('Peer review votes');
    expect(body).toContain('decision-accept');
    expect(body).toContain('decision-revise');
    expect(body).toContain('Dr. Alice Chen');
    expect(body).toContain('Span matches the published cohort results verbatim');
    expect(body).toContain('Clarify mean vs median lead time');
  });

  it('renders accepted anchor, rejected synthesis, and unresolved-archived supersedes proposals', async () => {
    const { baseUrl } = await startTestServer();

    const acceptedRes = await fetch(`${baseUrl}/proposal/${PROP_ACCEPTED_ID}`);
    expect(acceptedRes.status).toBe(200);
    const acceptedBody = await acceptedRes.text();
    expect(acceptedBody).toContain('status-accepted');
    expect(acceptedBody).toContain('JAMA Oncology');
    expect(acceptedBody).toContain('PMID 31070691');

    const rejectedRes = await fetch(`${baseUrl}/proposal/${PROP_REJECTED_ID}`);
    expect(rejectedRes.status).toBe(200);
    const rejectedBody = await rejectedRes.text();
    expect(rejectedBody).toContain('status-rejected');
    expect(rejectedBody).toContain('decision-reject');
    expect(rejectedBody).toContain('Observational cohort establishes prognostic association');

    const archivedRes = await fetch(`${baseUrl}/proposal/${PROP_ARCHIVED_ID}`);
    expect(archivedRes.status).toBe(200);
    const archivedBody = await archivedRes.text();
    expect(archivedBody).toContain('status-unresolved-archived');
    expect(archivedBody).toContain('Replace cohort anchor with RCT anchor.');
  });

  it('404s on missing or malformed proposal id', async () => {
    const { baseUrl } = await startTestServer();
    expect((await fetch(`${baseUrl}/proposal/prp_missing`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/proposal/%zz`)).status).toBe(404);
  });

  it('renders clickable frontier items and visual Claim Lineage on /sub-topic/:id', async () => {
    const { baseUrl } = await startTestServer();
    const res = await fetch(`${baseUrl}/sub-topic/${SUB_TOPIC_ID}`);
    expect(res.status).toBe(200);
    const body = await res.text();

    // Claim lineage tree with collapsible <details open> and orphan tag
    expect(body).toContain('Claim lineage');
    expect(body).toContain('<details class="lineage-details" open>');
    expect(body).toContain('orphan — awaiting excerpt');
    // Clickable frontier links
    expect(body).toContain(`href="/proposal/${PROP_STAGED_ID}"`);
    expect(body).toContain(`href="/node/${ORPHAN_ANCHOR_ID}"`);
    expect(body).toContain(`href="/node/${EXCERPT_ID}"`);
    expect(body).toContain(`href="/node/${ANCHOR_ID}"`);
  });

  it('renders clickable proposal and proposer links on /curator/queue', async () => {
    const { baseUrl } = await startTestServer({ withCurator: true });
    const res = await fetch(`${baseUrl}/curator/queue`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.text();

    expect(body).toContain(
      `<a href="/proposal/${PROP_STAGED_ID}"><code>${PROP_STAGED_ID}</code></a>`,
    );
    expect(body).toContain(`<a href="/contributor/${BOB_ID}">${BOB_ID}</a>`);
  });
});

describe('scholarly exports (/manuscript/:id.{bib,md,json})', () => {
  it('serves valid BibTeX on /manuscript/:id.bib and supports HEAD + 404', async () => {
    const { baseUrl } = await startTestServer();
    const res = await fetch(`${baseUrl}/manuscript/${SUB_TOPIC_ID}.bib`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/x-bibtex; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    const bib = await res.text();

    expect(bib).toContain('@article{reinert2019_');
    expect(bib).toContain(
      'title = {Analysis of Plasma Cell-Free DNA by Ultradeep Sequencing in Colorectal Cancer}',
    );
    expect(bib).toContain('Reinert, Thomas and Henriksen, Tenna V.');
    expect(bib).toContain('journal = {JAMA Oncology}');
    expect(bib).toContain('year = {2019}');
    expect(bib).toContain('pmid = {31070691}');
    expect(bib).toContain('url = {https://pubmed.ncbi.nlm.nih.gov/31070691/}');
    expect(bib).toContain(`note = {Anchorage node: https://anchorage.science/node/${ANCHOR_ID}}`);
    expect(bib).toContain('doi = {10.1056/NEJMoa2200075}');

    const head = await fetch(`${baseUrl}/manuscript/${SUB_TOPIC_ID}.bib`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('application/x-bibtex; charset=utf-8');
    expect(Number(head.headers.get('content-length'))).toBeGreaterThan(0);
    expect(await head.text()).toBe('');

    expect((await fetch(`${baseUrl}/manuscript/stp_unknown.bib`)).status).toBe(404);
  });

  it('escapes BibTeX metacharacters in free-text fields', () => {
    const { manuscript } = makeFixtureData();
    const modified: Manuscript = {
      ...manuscript,
      sections: [
        {
          kind: 'sources',
          title: 'Sources',
          items: [
            {
              node_id: ANCHOR_ID,
              kind: 'anchor',
              content: '50% risk & $100 #1_test {braces}',
              external_ref: { kind: 'doi', value: '10.1000/a_b' },
              parent_node_ids: [],
              proposer_id: ALICE_ID,
            },
          ],
        },
      ],
    };
    const bib = renderManuscriptBibtex(modified);
    expect(bib).toContain('50\\% risk \\& \\$100 \\#1\\_test \\{braces\\}');
    // DOI stays unescaped for resolvers
    expect(bib).toContain('doi = {10.1000/a_b}');
  });

  it('serves publication-ready Markdown on /manuscript/:id.md and supports HEAD + 404', async () => {
    const { baseUrl } = await startTestServer();
    const res = await fetch(`${baseUrl}/manuscript/${SUB_TOPIC_ID}.md`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    const md = await res.text();

    expect(md).toContain('# ctDNA-MRD');
    expect(md).toContain('**Cause:** Colon cancer');
    expect(md).toContain('`ctDNA AND MRD AND colorectal`');
    expect(md).toContain('## Sources');
    expect(md).toContain('[PMID 31070691](https://pubmed.ncbi.nlm.nih.gov/31070691/)');
    expect(md).toContain('## Quotations');
    expect(md).toContain('> At postoperative day 30, ctDNA-positive patients were 7 times');
    expect(md).toContain('## Synthesis');
    expect(md).toContain(`Derives from: [Q1](https://anchorage.science/node/${EXCERPT_ID})`);
    expect(md).toContain('## Open questions');
    expect(md).toContain('## Credited Contributors');
    expect(md).toContain(
      '| [Dr. Alice Chen](https://anchorage.science/contributor/idn_alice_001) | active | 3.50 | 2 | 2 |',
    );

    const head = await fetch(`${baseUrl}/manuscript/${SUB_TOPIC_ID}.md`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');

    expect((await fetch(`${baseUrl}/manuscript/stp_unknown.md`)).status).toBe(404);
  });

  it('serves structured JSON Manuscript on /manuscript/:id.json and supports HEAD + 404', async () => {
    const { baseUrl, manuscript } = await startTestServer();
    const res = await fetch(`${baseUrl}/manuscript/${SUB_TOPIC_ID}.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    const parsed = await res.json();
    expect(parsed).toEqual(manuscript);

    const head = await fetch(`${baseUrl}/manuscript/${SUB_TOPIC_ID}.json`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');

    expect((await fetch(`${baseUrl}/manuscript/stp_unknown.json`)).status).toBe(404);
  });

  it('renderManuscriptMarkdown escapes pipe characters in contributor table cells', () => {
    const { manuscript } = makeFixtureData();
    const mod: Manuscript = {
      ...manuscript,
      contributors: [
        {
          contributor_id: ALICE_ID,
          display_name: 'Alice | Lab',
          status: 'active',
          units: 1,
          proposed_node_count: 1,
          reviewed_node_count: 0,
        },
      ],
    };
    const md = renderManuscriptMarkdown(mod);
    expect(md).toContain('Alice \\| Lab');
  });
});

describe('/activity page & Atom feeds', () => {
  it('renders chronological research activity timeline on /activity', async () => {
    const { baseUrl } = await startTestServer();
    const res = await fetch(`${baseUrl}/activity`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    const body = await res.text();

    expect(body).toContain('Research activity');
    expect(body).toContain(`href="/proposal/${PROP_STAGED_ID}"`);
    expect(body).toContain(`href="/node/${SYNTHESIS_ID}"`);
    expect(body).toContain(`href="/proposal/${PROP_REJECTED_ID}"`);
    expect(body).toContain(`<a href="/contributor/${BOB_ID}">Dr. Bob Patel</a>`);
    expect(body).toContain(`<a href="/contributor/${ALICE_ID}">Dr. Alice Chen</a>`);
    expect(body).toContain(`<a href="/sub-topic/${SUB_TOPIC_ID}">ctDNA-MRD</a>`);
    expect(body).toContain('Serial ctDNA monitoring &lt;lead-time&gt; &amp; imaging');
  });

  it('serves valid Atom 1.0 XML with XML escaping on /feed.xml and /sub-topic/:id/feed.xml', async () => {
    const { baseUrl } = await startTestServer();

    const feedRes = await fetch(`${baseUrl}/feed.xml`);
    expect(feedRes.status).toBe(200);
    expect(feedRes.headers.get('content-type')).toBe('application/atom+xml; charset=utf-8');
    expect(feedRes.headers.get('cache-control')).toBe('public, max-age=60');
    const xml = await feedRes.text();

    expect(xml).toContain('<?xml version="1.0" encoding="utf-8"?>');
    expect(xml).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(xml).toContain('<id>https://anchorage.science/feed.xml</id>');
    expect(xml).toContain('<title>Anchorage Activity Feed</title>');
    expect(xml).toContain('&lt;lead-time&gt; &amp; imaging');
    expect(xml).toContain(`https://anchorage.science/node/${SYNTHESIS_ID}`);
    expect(xml).toContain(`https://anchorage.science/proposal/${PROP_STAGED_ID}`);
    expect(xml).toContain('<name>Dr. Alice Chen</name>');

    const stRes = await fetch(`${baseUrl}/sub-topic/${SUB_TOPIC_ID}/feed.xml`);
    expect(stRes.status).toBe(200);
    expect(stRes.headers.get('content-type')).toBe('application/atom+xml; charset=utf-8');
    const stXml = await stRes.text();
    expect(stXml).toContain('<title>ctDNA-MRD — Anchorage</title>');
    expect(stXml).toContain(`https://anchorage.science/sub-topic/${SUB_TOPIC_ID}/feed.xml`);

    const stHead = await fetch(`${baseUrl}/sub-topic/${SUB_TOPIC_ID}/feed.xml`, {
      method: 'HEAD',
    });
    expect(stHead.status).toBe(200);
    expect(await stHead.text()).toBe('');

    expect((await fetch(`${baseUrl}/sub-topic/stp_missing/feed.xml`)).status).toBe(404);
  });

  it('renderAtomFeed handles empty entries cleanly', () => {
    const xml = renderAtomFeed({
      title: 'Empty <Feed>',
      feedPath: '/feed.xml',
      alternatePath: '/activity',
      entries: [],
    });
    expect(xml).toContain('<title>Empty &lt;Feed&gt;</title>');
    expect(xml).toContain('<updated>1970-01-01T00:00:00.000Z</updated>');
    expect(xml).not.toContain('<entry>');
  });
});

describe('CSP, security headers, and zero-JS invariant across all HTML routes', () => {
  it('emits strict CSP, nosniff, no-referrer, HSTS, and zero <script> tags on every HTML route', async () => {
    const { baseUrl } = await startTestServer({ withCurator: true });
    const routes = [
      '/',
      '/activity',
      `/sub-topic/${SUB_TOPIC_ID}`,
      `/node/${ANCHOR_ID}`,
      `/proposal/${PROP_STAGED_ID}`,
      `/manuscript/${SUB_TOPIC_ID}`,
      `/contributor/${ALICE_ID}`,
      '/curator',
      '/curator/queue',
    ];

    for (const path of routes) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toBe('text/html; charset=utf-8');
      expect(res.headers.get('content-security-policy'), path).toBe(EXPECTED_CSP);
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(res.headers.get('referrer-policy'), path).toBe('no-referrer');
      expect(res.headers.get('strict-transport-security'), path).toBe(
        'max-age=31536000; includeSubDomains',
      );
      const body = await res.text();
      expect(body.toLowerCase(), path).not.toContain('<script');
      expect(body, path).toContain(
        '<link rel="alternate" type="application/atom+xml" title="Anchorage Activity Feed" href="/feed.xml">',
      );
    }
  });
});
