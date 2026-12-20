import {
  ActivityFeed,
  CauseDirectory,
  ContributorProfile,
  Manuscript,
  NodeNeighborhood,
  ProposalDetail,
  type RequestAssignmentOutput,
} from '@anchorage/contracts';
import { describe, expect, it } from 'vitest';
import type { Caller } from './auth.js';
import { FakeClock } from './clock.js';
import { SeededIdGen } from './id-gen.js';
import { PROD_REVIEW_CONFIG, Server } from './server.js';
import { FakeVerifier } from './verifier.js';

function asAssigned(
  res: RequestAssignmentOutput,
): Extract<RequestAssignmentOutput, { status: 'assigned' }> {
  if (res.status !== 'assigned') {
    throw new Error(`expected assigned, got ${res.status}`);
  }
  return res;
}

function makeProdServer() {
  const clock = new FakeClock('2026-06-01T00:00:00.000Z', 1000);
  const metadata = new Map([
    [
      '9001',
      {
        title: 'Circulating Tumor DNA Analysis Guiding Adjuvant Therapy',
        authors: ['Tie J', 'Wang Y'],
        year: 2022,
        container_title: 'N Engl J Med',
      },
    ],
  ]);
  const server = new Server({
    clock,
    idGen: new SeededIdGen('prod'),
    verifier: new FakeVerifier(new Set(), new Map(), new Map(), metadata),
    review: PROD_REVIEW_CONFIG,
  });
  const cause = server.bootstrap.createCause({ name: 'CRC', description: 'colorectal cancer' });
  const st = server.bootstrap.seedSubTopic({
    cause_id: cause.id,
    name: 'ctDNA-MRD',
    description: 'MRD',
    scope_query: 'ctDNA MRD',
  });
  const st2 = server.bootstrap.seedSubTopic({
    cause_id: cause.id,
    name: 'biomarkers',
    description: 'biomarkers',
    scope_query: 'biomarkers',
  });
  return { server, clock, cause, st, st2 };
}

describe('PROD_REVIEW_CONFIG — preset invariants and end-to-end defenses', () => {
  it('exports the expected live-hardened governance values', () => {
    expect(PROD_REVIEW_CONFIG.assignment_ttl_seconds).toBe(86400);
    expect(PROD_REVIEW_CONFIG.escalation_revise_counts_as_reject).toBe(true);
    expect(PROD_REVIEW_CONFIG.escalation_requires_votes_to_accept).toBe(true);
    expect(PROD_REVIEW_CONFIG.contested_votes_to_accept).toBe(3);
    expect(PROD_REVIEW_CONFIG.calibration_inject_every_n).toBe(4);
    expect(PROD_REVIEW_CONFIG.calibration_staged_copies).toBe(true);
    expect(PROD_REVIEW_CONFIG.calibration_distractor_rate).toBe(0.5);
    expect(PROD_REVIEW_CONFIG.calibration_aware_convergence).toBe(true);
    expect(PROD_REVIEW_CONFIG.calibration_weight_cap).toBe(3);
    expect(PROD_REVIEW_CONFIG.stratification_enabled).toBe(true);
    expect(PROD_REVIEW_CONFIG.stratum_contention_weighted).toBe(true);
    expect(PROD_REVIEW_CONFIG.stratum_anti_correlation_threshold).toBe(0.35);
    expect(PROD_REVIEW_CONFIG.demonstrated_half_life_seconds).toBe(180 * 86400);
    expect(PROD_REVIEW_CONFIG.recent_half_life_seconds).toBe(30 * 86400);
    expect(PROD_REVIEW_CONFIG.assignment_min_recent).toBe(0);
    expect(PROD_REVIEW_CONFIG.assignment_min_demonstrated).toBe(0);
    expect(PROD_REVIEW_CONFIG.min_attestation_level).toBe(1);
    expect(PROD_REVIEW_CONFIG.rate_limit_actions_per_epoch).toBe(60);
    expect(PROD_REVIEW_CONFIG.rate_limit_epoch_seconds).toBe(3600);
    expect(PROD_REVIEW_CONFIG.review_credit_contention_alpha).toBe(0.5);
    expect(PROD_REVIEW_CONFIG.corpus_confirmation_depth_floor).toBe(2);
    expect(PROD_REVIEW_CONFIG.synthesis_frontier_min_excerpts).toBe(2);
    expect(PROD_REVIEW_CONFIG.votes_to_accept).toBe(2);
    expect(PROD_REVIEW_CONFIG.votes_to_reject).toBe(2);
  });

  it('enforces attestation gate (min_attestation_level=1) and per-epoch rate limit (60/hour)', async () => {
    const { server, clock, cause, st } = makeProdServer();

    const unattested = server.bootstrap.mintIdentity({
      display_name: 'anon',
      attestation_level: 0,
    });
    const attested = server.bootstrap.mintIdentity({
      display_name: 'verified',
      attestation_level: 1,
    });

    await expect(
      server.tools.proposeAnchor(
        { identity_id: unattested.id },
        {
          cause_id: cause.id,
          home_sub_topic_id: st.id,
          content: 'blocked',
          external_ref: { kind: 'pmid', value: '101' },
        },
      ),
    ).rejects.toMatchObject({ code: 'unauthorized' });

    // 60 write actions succeed within the 3600s epoch; 61st is rate_limited.
    for (let i = 0; i < 60; i += 1) {
      const res = await server.tools.requestAssignment(
        { identity_id: attested.id },
        { cause_id: cause.id },
      );
      expect(res.status).toBe('idle');
    }
    await expect(
      server.tools.requestAssignment({ identity_id: attested.id }, { cause_id: cause.id }),
    ).rejects.toMatchObject({ code: 'rate_limited' });

    // Advancing past the 3600s epoch resets the budget cleanly.
    clock.advance(3600_000);
    const afterEpoch = await server.tools.requestAssignment(
      { identity_id: attested.id },
      { cause_id: cause.id },
    );
    expect(afterEpoch.status).toBe('idle');
  });

  it('recovers wedged single-slot holders after 24h TTL and fires v1/v2/v3 closure stack + calibration v2', async () => {
    const { server, clock, cause, st } = makeProdServer();

    const alice = server.bootstrap.mintIdentity({ display_name: 'alice', attestation_level: 1 });
    const bob = server.bootstrap.mintIdentity({ display_name: 'bob', attestation_level: 1 });
    const carol = server.bootstrap.mintIdentity({ display_name: 'carol', attestation_level: 1 });
    const dave = server.bootstrap.mintIdentity({ display_name: 'dave', attestation_level: 1 });
    const mallory = server.bootstrap.mintIdentity({
      display_name: 'mallory',
      attestation_level: 1,
    });

    const aCaller: Caller = { identity_id: alice.id };
    const bCaller: Caller = { identity_id: bob.id };
    const cCaller: Caller = { identity_id: carol.id };
    const dCaller: Caller = { identity_id: dave.id };
    const mCaller: Caller = { identity_id: mallory.id };

    // 1. Seed & accept an anchor, then test 24h TTL shadow recovery on orphan excerpt.
    const anchorProp = await server.tools.proposeAnchor(aCaller, {
      cause_id: cause.id,
      home_sub_topic_id: st.id,
      content: 'Primary ctDNA study',
      external_ref: { kind: 'pmid', value: '9001' },
    });
    const anchorId = server.curator.acceptProposal(anchorProp.proposal_id).node_id!;

    const wedged = asAssigned(
      await server.tools.requestAssignment(bCaller, { cause_id: cause.id }),
    );
    expect(wedged.task.kind).toBe('excerpt');

    // Advance 24h + 1s: Carol pulls a shadow re-offer and fulfills it.
    clock.advance(86401_000);
    const shadow = asAssigned(
      await server.tools.requestAssignment(cCaller, { cause_id: cause.id }),
    );
    expect(server.store.assignments.get(shadow.assignment_id)?.shadow_of).toBe(
      wedged.assignment_id,
    );
    const ex1 = await server.tools.proposeExcerpt(cCaller, {
      cause_id: cause.id,
      home_sub_topic_id: st.id,
      parent_anchor_id: anchorId,
      content: 'Grounded excerpt 1',
      quoted_span: { text: 'span 1', offset: 0 },
      assignment_id: shadow.assignment_id,
    });
    expect(server.store.assignments.get(wedged.assignment_id)?.status).toBe('lapsed');

    // 2. v1/v2/v3 closure stack: 2 accepts + 1 revise on a contested proposal
    // must NOT auto-close accepted (contested_votes_to_accept=3) and escalates
    // to reject under the strict stack.
    await server.tools.castReviewVote(aCaller, {
      proposal_id: ex1.proposal_id,
      decision: 'accept',
      rationale: 'accept 1',
    });
    await server.tools.castReviewVote(dCaller, {
      proposal_id: ex1.proposal_id,
      decision: 'revise',
      rationale: 'needs clarification',
    });
    await server.tools.castReviewVote(bCaller, {
      proposal_id: ex1.proposal_id,
      decision: 'accept',
      rationale: 'accept 2',
    });
    // Still staged because dissent raised the accept threshold to 3.
    expect(server.store.proposals.get(ex1.proposal_id)?.status).toBe('staged');
    const escalated = server.curator.escalateProposal(ex1.proposal_id);
    expect(escalated.decision).toBe('reject');

    // 3. Calibration v2 under PROD_REVIEW_CONFIG (every_n=4, staged copies,
    // distractor rate=0.5). Seed 5 more anchors by Alice so Mallory has real
    // staged work for offers 1..3 and hits calibration injection on offer 4,
    // plus a second calibration injection on offer 8 (distractor!).
    const stagedPids: string[] = [];
    for (let i = 1; i <= 7; i += 1) {
      const p = await server.tools.proposeAnchor(aCaller, {
        cause_id: cause.id,
        home_sub_topic_id: st.id,
        content: `Anchor candidate #${i}`,
        external_ref: { kind: 'pmid', value: `${9100 + i}` },
      });
      stagedPids.push(p.proposal_id);
    }
    // Accept one anchor by Alice so there's a second eligible calibration source.
    server.curator.acceptProposal(stagedPids[0] as never);

    let sawCalibrationCopy = 0;
    let sawRejectDistractor = false;
    for (let turn = 0; turn < 8; turn += 1) {
      const task = asAssigned(
        await server.tools.requestAssignment(mCaller, {
          cause_id: cause.id,
          kind: 'review',
        }),
      );
      if (task.task.kind !== 'review') throw new Error('expected review');
      const copy = server.store.calibrationCopies.get(task.task.proposal_id);
      if (copy) {
        sawCalibrationCopy += 1;
        if (copy.expected_decision === 'reject') sawRejectDistractor = true;
      }
      // Mallory rubber-stamps accept on everything.
      await server.tools.castReviewVote(mCaller, {
        proposal_id: task.task.proposal_id,
        assignment_id: task.assignment_id,
        decision: 'accept',
        rationale: 'rubber stamp',
      });
    }
    expect(sawCalibrationCopy).toBe(2);
    expect(sawRejectDistractor).toBe(true);
    const malloryKey = `${mallory.id}|${cause.id}|${st.id}` as const;
    expect(server.store.calibrationRecords.get(malloryKey)).toEqual({ passes: 1, fails: 1 });
  });
});

describe('Duplicate anchor prevention', () => {
  it('rejects duplicate normalized external_ref in the same sub-topic, allows other sub-topics and replacements after unresolvable/superseded/rejected', async () => {
    const { server, cause, st, st2 } = makeProdServer();
    const alice = server.bootstrap.mintIdentity({ display_name: 'alice', attestation_level: 1 });
    const caller: Caller = { identity_id: alice.id };

    // Stage a DOI anchor with mixed case.
    const first = await server.tools.proposeAnchor(caller, {
      cause_id: cause.id,
      home_sub_topic_id: st.id,
      content: 'NEJM trial',
      external_ref: { kind: 'doi', value: '10.1056/NEJMoa2200075' },
    });

    // Duplicate staged proposal (different casing + surrounding whitespace) is rejected.
    await expect(
      server.tools.proposeAnchor(caller, {
        cause_id: cause.id,
        home_sub_topic_id: st.id,
        content: 'Duplicate staged DOI',
        external_ref: { kind: 'doi', value: '  10.1056/nejmoa2200075 ' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });

    // Same ref in a DIFFERENT sub-topic is allowed.
    const otherSub = await server.tools.proposeAnchor(caller, {
      cause_id: cause.id,
      home_sub_topic_id: st2.id,
      content: 'Same paper in another sub-topic',
      external_ref: { kind: 'doi', value: '10.1056/nejmoa2200075' },
    });
    expect(otherSub.proposal_id).toBeDefined();

    // Accept the first anchor → duplicate against active node is STILL rejected.
    const nodeId = server.curator.acceptProposal(first.proposal_id).node_id!;
    await expect(
      server.tools.proposeAnchor(caller, {
        cause_id: cause.id,
        home_sub_topic_id: st.id,
        content: 'Duplicate active DOI',
        external_ref: { kind: 'doi', value: '10.1056/nejmoa2200075' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });

    // Flipping the anchor to unresolvable allows proposing a replacement.
    const node = server.store.nodes.get(nodeId)!;
    server.store.nodes.set(nodeId, { ...node, status: 'unresolvable' });
    const replacement = await server.tools.proposeAnchor(caller, {
      cause_id: cause.id,
      home_sub_topic_id: st.id,
      content: 'Replacement after unresolvable',
      external_ref: { kind: 'doi', value: '10.1056/NEJMoa2200075' },
    });
    expect(replacement.proposal_id).toBeDefined();

    // Rejecting a staged proposal also clears the duplicate block.
    server.curator.rejectProposal(replacement.proposal_id);
    const reProposed = await server.tools.proposeAnchor(caller, {
      cause_id: cause.id,
      home_sub_topic_id: st.id,
      content: 'Re-proposed after rejection',
      external_ref: { kind: 'doi', value: '10.1056/nejmoa2200075' },
    });
    expect(reProposed.proposal_id).toBeDefined();
  });
});

describe('Self-service server.account & enriched read-path resources', () => {
  it('supports profile inspection without secret_hash, display name updates, and self-revocation of credentials', async () => {
    const { server } = makeProdServer();
    const alice = server.bootstrap.mintIdentity({ display_name: 'Alice', attestation_level: 2 });
    const bob = server.bootstrap.mintIdentity({ display_name: 'Bob', attestation_level: 1 });
    const c1 = server.bootstrap.bindAgentCredential({ identity_id: alice.id, label: 'laptop' });
    const c2 = server.bootstrap.bindAgentCredential({ identity_id: alice.id, label: 'cli' });
    const bobCred = server.bootstrap.bindAgentCredential({ identity_id: bob.id, label: 'bob-cli' });

    const aliceCaller: Caller = { identity_id: alice.id, agent_credential_id: c1.credential.id };
    const profile = await server.account.getProfile(aliceCaller);
    expect(profile.identity).toEqual({
      id: alice.id,
      display_name: 'Alice',
      status: 'active',
      attestation_level: 2,
      identity_provider: 'harness',
      role: 'contributor',
      created_at: alice.created_at,
    });
    expect(profile.credentials).toHaveLength(2);
    expect(profile.credentials[0]?.is_current).toBe(true);
    expect(profile.credentials[1]?.is_current).toBe(false);
    for (const cred of profile.credentials) {
      expect('secret_hash' in cred).toBe(false);
    }

    // Display name update trims and validates 1..100 chars.
    const renamed = await server.account.updateDisplayName(aliceCaller, {
      display_name: '  Dr. Alice  ',
    });
    expect(renamed.display_name).toBe('Dr. Alice');
    await expect(
      server.account.updateDisplayName(aliceCaller, { display_name: '   ' }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      server.account.updateDisplayName(aliceCaller, { display_name: 'x'.repeat(101) }),
    ).rejects.toMatchObject({ code: 'invalid_input' });

    // Revoking missing or another identity's credential is refused.
    await expect(
      server.account.revokeCredential(aliceCaller, { credential_id: 'agc_missing' as never }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      server.account.revokeCredential(aliceCaller, { credential_id: bobCred.credential.id }),
    ).rejects.toMatchObject({ code: 'permission_denied' });

    // Revoking own secondary credential flips status and deletes secret hash.
    expect(server.authenticator.authenticate(c2.secret).agent_credential_id).toBe(c2.credential.id);
    const revoked = await server.account.revokeCredential(aliceCaller, {
      credential_id: c2.credential.id,
    });
    expect(revoked).toEqual({
      credential_id: c2.credential.id,
      status: 'revoked',
      changed: true,
    });
    expect(() => server.authenticator.authenticate(c2.secret)).toThrow();
    expect(server.store.agentCredentialSecrets.get(c2.credential.secret_hash)).toBeUndefined();

    // Idempotent second call reports changed: false.
    const again = await server.account.revokeCredential(aliceCaller, {
      credential_id: c2.credential.id,
    });
    expect(again.changed).toBe(false);
  });

  it('hydrates enriched CauseStats, NodeNeighborhood, ContributorProfile, ManuscriptCitation, ProposalDetail, and ActivityFeed', async () => {
    const { server, cause, st } = makeProdServer();
    const alice = server.bootstrap.mintIdentity({ display_name: 'Alice', attestation_level: 1 });
    const bob = server.bootstrap.mintIdentity({ display_name: 'Bob', attestation_level: 1 });
    const aCaller: Caller = { identity_id: alice.id };
    const bCaller: Caller = { identity_id: bob.id };

    const anchorProp = await server.tools.proposeAnchor(aCaller, {
      cause_id: cause.id,
      home_sub_topic_id: st.id,
      content: 'NEJM ctDNA study',
      external_ref: { kind: 'pmid', value: '9001' },
    });
    await server.tools.castReviewVote(bCaller, {
      proposal_id: anchorProp.proposal_id,
      decision: 'accept',
      rationale: 'Verified against PubMed record',
    });
    const anchorId = server.curator.acceptProposal(anchorProp.proposal_id).node_id!;

    const exProp = await server.tools.proposeExcerpt(bCaller, {
      cause_id: cause.id,
      home_sub_topic_id: st.id,
      parent_anchor_id: anchorId,
      content: 'ctDNA-guided approach was noninferior',
      quoted_span: { text: 'noninferior', offset: 0 },
    });
    const exId = server.curator.acceptProposal(exProp.proposal_id).node_id!;

    const stagedProp = await server.tools.proposeSynthesis(aCaller, {
      cause_id: cause.id,
      home_sub_topic_id: st.id,
      parent_ids: [anchorId, exId],
      content: 'Staged synthesis linking anchor and excerpt',
      kind: 'synthesis',
    });
    await server.tools.castReviewVote(bCaller, {
      proposal_id: stagedProp.proposal_id,
      decision: 'revise',
      rationale: 'Clarify follow-up window',
    });

    // Reject a proposal so ActivityFeed also has a `proposal_resolved` entry.
    const rejectedProp = await server.tools.proposeAnchor(bCaller, {
      cause_id: cause.id,
      home_sub_topic_id: st.id,
      content: 'Rejected duplicate attempt',
      external_ref: { kind: 'pmid', value: '9999' },
    });
    server.curator.rejectProposal(rejectedProp.proposal_id);

    // 1. CauseDirectory without stats (default, golden-cassette safe) vs with stats.
    const plainDir = CauseDirectory.parse(await server.resources.getCauseDirectory(aCaller));
    expect(plainDir.causes[0]?.stats).toBeUndefined();

    const richDir = CauseDirectory.parse(
      await server.resources.getCauseDirectory(aCaller, { include_stats: true }),
    );
    expect(richDir.causes[0]?.stats).toMatchObject({
      active_nodes: 2,
      staged_proposals: 1,
      contributors: 2,
    });
    expect(richDir.causes[0]?.stats?.last_activity_at).toBeDefined();

    // 2. NodeNeighborhood enrichment.
    const hood = NodeNeighborhood.parse(
      await server.resources.getNodeNeighborhood(aCaller, anchorId),
    );
    expect(hood.proposer_display_name).toBe('Alice');
    expect(hood.home_sub_topic_name).toBe('ctDNA-MRD');
    expect(hood.cause_id).toBe(cause.id);
    expect(hood.cause_name).toBe('CRC');
    expect(hood.neighbor_proposer_names).toEqual({ [bob.id]: 'Bob' });

    // 3. ContributorProfile reputation entry names.
    server.store.reputations.set(`${alice.id}|${cause.id}|${st.id}`, {
      identity_id: alice.id,
      cause_id: cause.id,
      sub_topic_id: st.id,
      demonstrated: 2,
      recent: 1,
      updated_at: server.clock.now(),
    });
    const contrib = ContributorProfile.parse(
      await server.resources.getContributorProfile(aCaller, alice.id),
    );
    expect(contrib.reputation.entries[0]?.cause_name).toBe('CRC');
    expect(contrib.reputation.entries[0]?.sub_topic_name).toBe('ctDNA-MRD');

    // 4. ManuscriptCitation enrichment.
    const manuscript = Manuscript.parse(await server.resources.getManuscript(aCaller, st.id));
    const anchorItem = manuscript.sections.find((s) => s.kind === 'sources')?.items[0];
    expect(anchorItem?.proposer_display_name).toBe('Alice');
    expect(anchorItem?.source_metadata?.title).toBe(
      'Circulating Tumor DNA Analysis Guiding Adjuvant Therapy',
    );
    expect(anchorItem?.created_at).toBeDefined();

    // 5. ProposalDetail hydration (anchor with source_metadata + synthesis with parent_nodes + votes).
    const anchorDetail = ProposalDetail.parse(
      await server.resources.getProposalDetail(aCaller, anchorProp.proposal_id),
    );
    expect(anchorDetail.proposer_display_name).toBe('Alice');
    expect(anchorDetail.cause_name).toBe('CRC');
    expect(anchorDetail.sub_topic_name).toBe('ctDNA-MRD');
    expect(anchorDetail.source_metadata?.authors).toEqual(['Tie J', 'Wang Y']);
    expect(anchorDetail.votes).toHaveLength(1);
    expect(anchorDetail.votes[0]?.reviewer_display_name).toBe('Bob');

    const synthDetail = ProposalDetail.parse(
      await server.resources.getProposalDetail(aCaller, stagedProp.proposal_id),
    );
    expect(synthDetail.parent_nodes.map((n) => n.id)).toEqual([anchorId, exId]);
    expect(synthDetail.votes[0]).toMatchObject({
      reviewer_id: bob.id,
      reviewer_display_name: 'Bob',
      decision: 'revise',
    });

    // 6. ActivityFeed newest-first + filtering + limit.
    const feed = ActivityFeed.parse(
      await server.resources.getActivityFeed(aCaller, { sub_topic_id: st.id }),
    );
    const kinds = new Set(feed.entries.map((e) => e.kind));
    expect(kinds).toEqual(new Set(['node_accepted', 'proposal_staged', 'proposal_resolved']));
    for (let i = 1; i < feed.entries.length; i += 1) {
      expect(feed.entries[i - 1]!.timestamp >= feed.entries[i]!.timestamp).toBe(true);
    }
    const limited = ActivityFeed.parse(
      await server.resources.getActivityFeed(aCaller, { limit: 2 }),
    );
    expect(limited.entries).toHaveLength(2);
  });
});
