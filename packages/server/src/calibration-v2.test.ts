import type { ProposalId, RequestAssignmentOutput } from '@anchorage/contracts';
import { describe, expect, it } from 'vitest';
import type { Caller } from './auth.js';
import { FakeClock } from './clock.js';
import { SeededIdGen } from './id-gen.js';
import { type ReviewConfig, Server } from './server.js';
import { FakeVerifier } from './verifier.js';

function asAssigned(
  res: RequestAssignmentOutput,
): Extract<RequestAssignmentOutput, { status: 'assigned' }> {
  if (res.status !== 'assigned') {
    throw new Error(`expected assigned, got ${res.status}`);
  }
  return res;
}

async function seedCorpus(reviewOverrides: Partial<ReviewConfig> = {}) {
  const metadata = new Map([
    [
      '1001',
      {
        title: 'Stage II ctDNA cohort study',
        authors: ['Tie J', 'Cohen JD'],
        year: 2022,
        container_title: 'N Engl J Med',
      },
    ],
  ]);
  const server = new Server({
    clock: new FakeClock('2026-01-01T00:00:00.000Z', 1000),
    idGen: new SeededIdGen('calv2'),
    verifier: new FakeVerifier(new Set(), new Map(), new Map(), metadata),
    review: {
      calibration_inject_every_n: 1,
      calibration_staged_copies: true,
      calibration_distractor_rate: 0.5,
      calibration_aware_convergence: true,
      ...reviewOverrides,
    },
  });

  const alice = server.bootstrap.mintIdentity({ display_name: 'alice' });
  const bob = server.bootstrap.mintIdentity({ display_name: 'bob' });
  const carol = server.bootstrap.mintIdentity({ display_name: 'carol' });
  const curator = server.bootstrap.mintIdentity({ display_name: 'curator', role: 'curator' });

  const aliceCaller: Caller = { identity_id: alice.id };
  const bobCaller: Caller = { identity_id: bob.id };
  const carolCaller: Caller = { identity_id: carol.id };
  const curatorCaller: Caller = { identity_id: curator.id };

  const cause = server.bootstrap.createCause({ name: 'CRC', description: 'colorectal cancer' });
  const st = server.bootstrap.seedSubTopic({
    cause_id: cause.id,
    name: 'ctDNA-MRD',
    description: 'MRD monitoring',
    scope_query: 'ctDNA MRD',
  });

  // Seed 4 accepted anchors authored by Alice so Bob and Carol each have
  // multiple eligible calibration sources (conflict-of-interest clean).
  const sourceProposalIds: ProposalId[] = [];
  for (let i = 1; i <= 4; i += 1) {
    const p = await server.tools.proposeAnchor(aliceCaller, {
      cause_id: cause.id,
      home_sub_topic_id: st.id,
      content: `Validated source finding #${i}: post-operative ctDNA correlates with relapse.`,
      external_ref: { kind: 'pmid', value: `${1000 + i}` },
    });
    server.curator.acceptProposal(p.proposal_id);
    sourceProposalIds.push(p.proposal_id);
  }

  return {
    server,
    cause,
    st,
    alice,
    bob,
    carol,
    curator,
    aliceCaller,
    bobCaller,
    carolCaller,
    curatorCaller,
    sourceProposalIds,
  };
}

describe('Calibration v2 — staged copies & reject-expected distractors', () => {
  it('presents a staged copy indistinguishable to the assignee while hiding it from everyone else', async () => {
    const f = await seedCorpus({ stratification_enabled: true });

    // Stage one real proposal from Alice so Bob sees both side-by-side.
    const real = await f.server.tools.proposeAnchor(f.aliceCaller, {
      cause_id: f.cause.id,
      home_sub_topic_id: f.st.id,
      content: 'Live staged proposal from Alice',
      external_ref: { kind: 'pmid', value: '2001' },
    });

    // Bob pulls a review task; every_n=1 injects a Calibration v2 staged copy.
    const assigned = asAssigned(
      await f.server.tools.requestAssignment(f.bobCaller, {
        cause_id: f.cause.id,
        kind: 'review',
      }),
    );
    if (assigned.task.kind !== 'review') throw new Error('expected review task');
    const copyId = assigned.task.proposal_id;
    expect(copyId).not.toBe(real.proposal_id);

    const calRecord = f.server.store.calibrationCopies.get(copyId);
    expect(calRecord).toBeDefined();
    expect(calRecord?.assigned_to).toBe(f.bob.id);
    expect(calRecord?.expected_decision).toBe('accept'); // k=0 at rate 0.5 → accept

    // Distinguishability: Bob calls query_proposals({ status: 'staged' }) and
    // sees the calibration copy as status='staged' right alongside the real
    // staged proposal, complete with projected stratification_degraded and
    // fresh created_at.
    const bobStaged = await f.server.tools.queryProposals(f.bobCaller, { status: 'staged' });
    const bobIds = bobStaged.proposals.map((p) => p.id);
    expect(bobIds).toContain(real.proposal_id);
    expect(bobIds).toContain(copyId);
    const bobCopyView = bobStaged.proposals.find((p) => p.id === copyId);
    expect(bobCopyView?.status).toBe('staged');
    expect(typeof bobCopyView?.stratification_degraded).toBe('boolean');

    // assigned_to_me also returns Bob's calibration copy.
    const bobMine = await f.server.tools.queryProposals(f.bobCaller, { assigned_to_me: true });
    expect(bobMine.proposals.map((p) => p.id)).toEqual([copyId]);

    // Unrelated reviewer Carol MUST NOT see Bob's calibration copy.
    const carolStaged = await f.server.tools.queryProposals(f.carolCaller, { status: 'staged' });
    expect(carolStaged.proposals.map((p) => p.id)).toEqual([real.proposal_id]);

    // Frontier MUST NOT leak calibration copies.
    const frontier = await f.server.tools.queryFrontier(f.carolCaller, {
      cause_id: f.cause.id,
      frontier_kind: 'needs_review',
    });
    expect(frontier.items.map((i) => (i.kind === 'needs_review' ? i.proposal_id : ''))).toEqual([
      real.proposal_id,
    ]);

    // Sub-topic activity counter MUST NOT count calibration copies.
    const detail = await f.server.resources.getSubTopicDetail(f.carolCaller, f.st.id);
    expect(detail.activity.staged_proposals).toBe(1);

    // Curator queue MUST NOT expose calibration copies.
    const queue = await f.server.resources.getCuratorQueue(f.curatorCaller, {
      cause_id: f.cause.id,
    });
    expect(queue.proposals.map((p) => p.id)).toEqual([real.proposal_id]);

    // Public proposal detail MUST refuse calibration copies with not_found
    // (even for the assigned reviewer or curator).
    await expect(f.server.resources.getProposalDetail(f.bobCaller, copyId)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      f.server.resources.getProposalDetail(f.curatorCaller, copyId),
    ).rejects.toMatchObject({
      code: 'not_found',
    });

    // Activity feed MUST exclude calibration copies.
    const feed = await f.server.resources.getActivityFeed(f.bobCaller, { sub_topic_id: f.st.id });
    expect(feed.entries.some((e) => e.id === copyId)).toBe(false);

    // Unrelated reviewer attempting to vote on Bob's copy gets not_found.
    await expect(
      f.server.tools.castReviewVote(f.carolCaller, {
        proposal_id: copyId,
        decision: 'accept',
        rationale: 'snooping',
      }),
    ).rejects.toMatchObject({ code: 'not_found' });

    // Curator escalation / accept / reject refuse calibration copies, and
    // archiveStaleProposals skips them.
    expect(() => f.server.curator.escalateProposal(copyId)).toThrow(/calibration copy/);
    expect(() => f.server.curator.acceptProposal(copyId)).toThrow(/calibration copy/);
    expect(() => f.server.curator.rejectProposal(copyId)).toThrow(/calibration copy/);
    const archived = f.server.curator.archiveStaleProposals({ window_seconds: 1 });
    expect(archived).not.toContain(copyId);
  });

  it('copies source_metadata onto anchor calibration copies so metadata matches live anchors', async () => {
    const f = await seedCorpus({ calibration_distractor_rate: 0 });
    // Remove sources 2..4 from accepted so only pmid 1001 (which has metadata) is eligible.
    for (const pid of f.sourceProposalIds.slice(1)) {
      const p = f.server.store.proposals.get(pid)!;
      f.server.store.proposals.set(pid, { ...p, status: 'rejected' });
    }
    const assigned = asAssigned(
      await f.server.tools.requestAssignment(f.bobCaller, {
        cause_id: f.cause.id,
        kind: 'review',
      }),
    );
    if (assigned.task.kind !== 'review') throw new Error('expected review task');
    const copyId = assigned.task.proposal_id;

    const bobStaged = await f.server.tools.queryProposals(f.bobCaller, { status: 'staged' });
    const copyView = bobStaged.proposals.find((p) => p.id === copyId);
    expect(copyView?.source_metadata).toEqual({
      title: 'Stage II ctDNA cohort study',
      authors: ['Tie J', 'Cohen JD'],
      year: 2022,
      container_title: 'N Engl J Med',
    });
  });

  it('deterministically alternates accept/reject distractors at rate 0.5 and never repeats a source for the same reviewer', async () => {
    const f = await seedCorpus({ calibration_distractor_rate: 0.5 });

    const seenSources = new Set<ProposalId>();
    const decisions: Array<'accept' | 'reject'> = [];
    const nodeCountBefore = f.server.store.nodes.size;

    for (let i = 0; i < 4; i += 1) {
      const assigned = asAssigned(
        await f.server.tools.requestAssignment(f.bobCaller, {
          cause_id: f.cause.id,
          kind: 'review',
        }),
      );
      if (assigned.task.kind !== 'review') throw new Error('expected review');
      const copyId = assigned.task.proposal_id;
      const rec = f.server.store.calibrationCopies.get(copyId)!;
      const copyProp = f.server.store.proposals.get(copyId)!;
      const sourceProp = f.server.store.proposals.get(rec.source_proposal_id)!;

      expect(seenSources.has(rec.source_proposal_id)).toBe(false);
      seenSources.add(rec.source_proposal_id);
      decisions.push(rec.expected_decision);

      if (rec.expected_decision === 'accept') {
        expect(copyProp.payload).toEqual(sourceProp.payload);
      } else {
        expect(copyProp.payload.kind).toBe(sourceProp.payload.kind);
        if (copyProp.payload.kind === 'anchor' && sourceProp.payload.kind === 'anchor') {
          expect(copyProp.payload.external_ref).toEqual(sourceProp.payload.external_ref);
          expect(copyProp.payload.content).toContain('Conclusive universal proof');
        }
      }

      // Bob votes accurately on both accept and reject distractors.
      await f.server.tools.castReviewVote(f.bobCaller, {
        proposal_id: copyId,
        assignment_id: assigned.assignment_id,
        decision: rec.expected_decision,
        rationale: 'accurate evaluation',
      });

      // Retired copy leaves `staged` and never materializes a node.
      expect(f.server.store.proposals.get(copyId)?.status).toBe('unresolved-archived');
      expect(f.server.store.assignments.get(assigned.assignment_id)?.status).toBe('submitted');
    }

    expect(decisions).toEqual(['accept', 'reject', 'accept', 'reject']);
    expect(f.server.store.nodes.size).toBe(nodeCountBefore);

    // Accurate reviewer passed all 4 calibration copies (2 accept + 2 reject).
    const key = `${f.bob.id}|${f.cause.id}|${f.st.id}` as const;
    expect(f.server.store.calibrationRecords.get(key)).toEqual({ passes: 4, fails: 0 });
  });

  it('catches rubber-stamp accept-all adversaries on distractors and suppresses their convergence weight', async () => {
    // Use rate=1.0 so every calibration copy is a reject-expected distractor,
    // isolating the rubber-stamp accept-all failure mode directly.
    const f = await seedCorpus({
      calibration_distractor_rate: 1.0,
      calibration_aware_convergence: true,
      votes_to_accept: 2,
    });

    const rubberStamp = f.server.bootstrap.mintIdentity({ display_name: 'rubber-stamp' });
    const rubberCaller: Caller = { identity_id: rubberStamp.id };

    // Both Carol (accurate) and rubber-stamp receive 2 reject-expected
    // calibration copies. Carol rejects both; rubber-stamp accepts both.
    for (let i = 0; i < 2; i += 1) {
      const rTask = asAssigned(
        await f.server.tools.requestAssignment(rubberCaller, {
          cause_id: f.cause.id,
          kind: 'review',
        }),
      );
      if (rTask.task.kind !== 'review') throw new Error('expected review');
      await f.server.tools.castReviewVote(rubberCaller, {
        proposal_id: rTask.task.proposal_id,
        assignment_id: rTask.assignment_id,
        decision: 'accept',
        rationale: 'rubber-stamp accept',
      });

      const cTask = asAssigned(
        await f.server.tools.requestAssignment(f.carolCaller, {
          cause_id: f.cause.id,
          kind: 'review',
        }),
      );
      if (cTask.task.kind !== 'review') throw new Error('expected review');
      await f.server.tools.castReviewVote(f.carolCaller, {
        proposal_id: cTask.task.proposal_id,
        assignment_id: cTask.assignment_id,
        decision: 'reject',
        rationale: 'overstated distractor rejected',
      });
    }

    const rubberKey = `${rubberStamp.id}|${f.cause.id}|${f.st.id}` as const;
    const carolKey = `${f.carol.id}|${f.cause.id}|${f.st.id}` as const;
    expect(f.server.store.calibrationRecords.get(rubberKey)).toEqual({ passes: 0, fails: 2 });
    expect(f.server.store.calibrationRecords.get(carolKey)).toEqual({ passes: 2, fails: 0 });

    // Rubber-stamp's net calibration weight is max(0, 1 + 0 - 2) = 0.
    // Even combined with one fresh reviewer (Bob, weight 1), rubber-stamp +
    // Bob only sum to weight 1 < votes_to_accept (2), so a staged proposal
    // does NOT converge accepted.
    const staged = await f.server.tools.proposeAnchor(f.aliceCaller, {
      cause_id: f.cause.id,
      home_sub_topic_id: f.st.id,
      content: 'Questionable claim',
      external_ref: { kind: 'pmid', value: '3001' },
    });
    await f.server.tools.castReviewVote(rubberCaller, {
      proposal_id: staged.proposal_id,
      decision: 'accept',
      rationale: 'auto accept',
    });
    await f.server.tools.castReviewVote(f.bobCaller, {
      proposal_id: staged.proposal_id,
      decision: 'accept',
      rationale: 'second accept',
    });
    // Still staged because rubber-stamp's suppressed weight is 0 (total weight = 1 < 2).
    expect(f.server.store.proposals.get(staged.proposal_id)?.status).toBe('staged');

    // Meanwhile, when Carol (accurate, weight 1 + 2 = 3) votes accept on a
    // clean proposal alongside Bob (weight 1), it converges immediately.
    const clean = await f.server.tools.proposeAnchor(f.aliceCaller, {
      cause_id: f.cause.id,
      home_sub_topic_id: f.st.id,
      content: 'Well-grounded claim',
      external_ref: { kind: 'pmid', value: '3002' },
    });
    await f.server.tools.castReviewVote(f.bobCaller, {
      proposal_id: clean.proposal_id,
      decision: 'accept',
      rationale: 'good',
    });
    await f.server.tools.castReviewVote(f.carolCaller, {
      proposal_id: clean.proposal_id,
      decision: 'accept',
      rationale: 'verified',
    });
    expect(f.server.store.proposals.get(clean.proposal_id)?.status).toBe('accepted');
  });
});
