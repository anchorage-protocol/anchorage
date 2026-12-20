import type { NodeId, RequestAssignmentOutput } from '@anchorage/contracts';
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

function setup(reviewOverrides: Partial<ReviewConfig> = {}) {
  const clock = new FakeClock('2026-01-01T00:00:00.000Z', 1000);
  const server = new Server({
    clock,
    idGen: new SeededIdGen('synth'),
    verifier: new FakeVerifier(),
    review: reviewOverrides,
  });
  const alice = server.bootstrap.mintIdentity({ display_name: 'alice' });
  const bob = server.bootstrap.mintIdentity({ display_name: 'bob' });
  const carol = server.bootstrap.mintIdentity({ display_name: 'carol' });
  const cause = server.bootstrap.createCause({ name: 'CRC', description: 'colorectal cancer' });
  const st = server.bootstrap.seedSubTopic({
    cause_id: cause.id,
    name: 'ctDNA-MRD',
    description: 'MRD',
    scope_query: 'ctDNA',
  });
  const otherSt = server.bootstrap.seedSubTopic({
    cause_id: cause.id,
    name: 'adjuvant',
    description: 'adjuvant',
    scope_query: 'adjuvant',
  });
  return {
    server,
    clock,
    cause,
    st,
    otherSt,
    alice,
    bob,
    carol,
    aliceCaller: { identity_id: alice.id } as Caller,
    bobCaller: { identity_id: bob.id } as Caller,
    carolCaller: { identity_id: carol.id } as Caller,
  };
}

async function acceptAnchorAndExcerpts(
  f: ReturnType<typeof setup>,
  pmid: string,
  excerptCount: number,
  subTopicId = f.st.id,
): Promise<{ anchorId: NodeId; excerptIds: NodeId[] }> {
  const a = await f.server.tools.proposeAnchor(f.aliceCaller, {
    cause_id: f.cause.id,
    home_sub_topic_id: subTopicId,
    content: `Anchor ${pmid}`,
    external_ref: { kind: 'pmid', value: pmid },
  });
  const anchorId = f.server.curator.acceptProposal(a.proposal_id).node_id!;
  const excerptIds: NodeId[] = [];
  for (let i = 0; i < excerptCount; i += 1) {
    const e = await f.server.tools.proposeExcerpt(f.aliceCaller, {
      cause_id: f.cause.id,
      home_sub_topic_id: subTopicId,
      parent_anchor_id: anchorId,
      content: `Excerpt ${pmid}-${i}`,
      quoted_span: { text: `span ${i}`, offset: i },
    });
    excerptIds.push(f.server.curator.acceptProposal(e.proposal_id).node_id!);
  }
  return { anchorId, excerptIds };
}

describe('Frontier upward synthesis (`needs_synthesis`)', () => {
  it('stays inert when synthesis_frontier_min_excerpts is 0 (default)', async () => {
    const f = setup();
    await acceptAnchorAndExcerpts(f, '101', 3);
    const { items } = await f.server.tools.queryFrontier(f.aliceCaller, {
      cause_id: f.cause.id,
    });
    expect(items.some((i) => i.kind === 'needs_synthesis')).toBe(false);
  });

  it('emits needs_synthesis once uncovered excerpts reach the threshold, caps at 5 parents, pulls & fulfills cleanly', async () => {
    const f = setup({ synthesis_frontier_min_excerpts: 2 });

    // 1 excerpt: below threshold of 2 → no needs_synthesis yet.
    const first = await acceptAnchorAndExcerpts(f, '201', 1);
    const before = await f.server.tools.queryFrontier(f.aliceCaller, {
      cause_id: f.cause.id,
      frontier_kind: 'needs_synthesis',
    });
    expect(before.items).toHaveLength(0);

    // Add 5 more excerpts (total 6 uncovered) → emits needs_synthesis capped at 5
    // in deterministic created_at then id order.
    const second = await acceptAnchorAndExcerpts(f, '202', 5);
    const allSix = [...first.excerptIds, ...second.excerptIds];
    const after = await f.server.tools.queryFrontier(f.aliceCaller, {
      cause_id: f.cause.id,
      frontier_kind: 'needs_synthesis',
    });
    expect(after.items).toHaveLength(1);
    const item = after.items[0]!;
    expect(item.kind).toBe('needs_synthesis');
    if (item.kind !== 'needs_synthesis') throw new Error('narrowing');
    expect(item.priority).toBe(6);
    expect(item.sub_topic_id).toBe(f.st.id);
    expect(item.parent_ids).toEqual(allSix.slice(0, 5));

    // Bob pulls the synthesis assignment.
    const assigned = asAssigned(
      await f.server.tools.requestAssignment(f.bobCaller, {
        cause_id: f.cause.id,
        kind: 'synthesis',
      }),
    );
    expect(assigned.task).toEqual({
      kind: 'synthesis',
      cause_id: f.cause.id,
      sub_topic_id: f.st.id,
      parent_ids: allSix.slice(0, 5),
    });

    // While Bob's synthesis assignment is in-flight, those 5 excerpts are
    // covered, leaving only 1 uncovered excerpt (< 2) → needs_synthesis disappears.
    const mid = await f.server.tools.queryFrontier(f.carolCaller, {
      cause_id: f.cause.id,
      frontier_kind: 'needs_synthesis',
    });
    expect(mid.items).toHaveLength(0);

    // Mismatched parent_ids are rejected by resolveProposalAssignment.
    await expect(
      f.server.tools.proposeSynthesis(f.bobCaller, {
        cause_id: f.cause.id,
        home_sub_topic_id: f.st.id,
        parent_ids: allSix.slice(0, 2),
        content: 'Too few parents',
        kind: 'synthesis',
        assignment_id: assigned.assignment_id,
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });

    // Fulfill with matching parent set (order-insensitive).
    const synthProp = await f.server.tools.proposeSynthesis(f.bobCaller, {
      cause_id: f.cause.id,
      home_sub_topic_id: f.st.id,
      parent_ids: [...allSix.slice(0, 5)].reverse(),
      content: 'Synthesizing the five uncovered excerpts.',
      kind: 'synthesis',
      assignment_id: assigned.assignment_id,
    });
    expect(f.server.store.assignments.get(assigned.assignment_id)?.status).toBe('submitted');

    // While staged, the 5 excerpts stay suppressed from needs_synthesis.
    const whileStaged = await f.server.tools.queryFrontier(f.carolCaller, {
      cause_id: f.cause.id,
      frontier_kind: 'needs_synthesis',
    });
    expect(whileStaged.items).toHaveLength(0);

    // Once accepted (materializing derives edges), the 5 excerpts stay covered.
    f.server.curator.acceptProposal(synthProp.proposal_id);
    const postAccept = await f.server.tools.queryFrontier(f.carolCaller, {
      cause_id: f.cause.id,
      frontier_kind: 'needs_synthesis',
    });
    expect(postAccept.items).toHaveLength(0);
  });

  it('re-enters the frontier as a TTL shadow assignment and first fulfillment lapses the sibling', async () => {
    const f = setup({
      synthesis_frontier_min_excerpts: 2,
      assignment_ttl_seconds: 100,
    });
    const { excerptIds } = await acceptAnchorAndExcerpts(f, '301', 2);

    const slow = asAssigned(
      await f.server.tools.requestAssignment(f.bobCaller, {
        cause_id: f.cause.id,
        kind: 'synthesis',
      }),
    );
    expect(slow.task.kind).toBe('synthesis');

    // Advance past TTL: the synthesis frontier re-exposes the pair.
    f.clock.advance(200_000);
    const reexposed = await f.server.tools.queryFrontier(f.carolCaller, {
      cause_id: f.cause.id,
      frontier_kind: 'needs_synthesis',
    });
    expect(reexposed.items).toHaveLength(1);

    // Carol pulls a shadow_of synthesis assignment and fulfills it first.
    const shadow = asAssigned(
      await f.server.tools.requestAssignment(f.carolCaller, {
        cause_id: f.cause.id,
        kind: 'synthesis',
      }),
    );
    expect(f.server.store.assignments.get(shadow.assignment_id)?.shadow_of).toBe(
      slow.assignment_id,
    );

    await f.server.tools.proposeSynthesis(f.carolCaller, {
      cause_id: f.cause.id,
      home_sub_topic_id: f.st.id,
      parent_ids: excerptIds,
      content: 'Shadow synthesis fulfillment',
      kind: 'synthesis',
      assignment_id: shadow.assignment_id,
    });

    expect(f.server.store.assignments.get(shadow.assignment_id)?.status).toBe('submitted');
    expect(f.server.store.assignments.get(slow.assignment_id)?.status).toBe('lapsed');

    // Bob's late fulfillment is refused cleanly.
    await expect(
      f.server.tools.proposeSynthesis(f.bobCaller, {
        cause_id: f.cause.id,
        home_sub_topic_id: f.st.id,
        parent_ids: excerptIds,
        content: 'Too late',
        kind: 'synthesis',
        assignment_id: slow.assignment_id,
      }),
    ).rejects.toMatchObject({ code: 'invalid_state' });
  });
});

describe('Frontier unresolvable re-anchoring (`unresolvable_anchor` → `supersedes`)', () => {
  it('pulls a supersedes task when an active replacement exists, suppresses duplicates, and fulfills cleanly', async () => {
    const f = setup({ assignment_ttl_seconds: 100 });

    // Create two accepted anchors: one will go unresolvable, one is the
    // active replacement target.
    const brokenAnchor = await f.server.tools.proposeAnchor(f.aliceCaller, {
      cause_id: f.cause.id,
      home_sub_topic_id: f.st.id,
      content: 'Broken anchor',
      external_ref: { kind: 'pmid', value: '401' },
    });
    const brokenId = f.server.curator.acceptProposal(brokenAnchor.proposal_id).node_id!;
    // Give broken anchor an excerpt so it's not also an orphan.
    const replacementAnchor = await f.server.tools.proposeAnchor(f.aliceCaller, {
      cause_id: f.cause.id,
      home_sub_topic_id: f.st.id,
      content: 'Fresh replacement anchor',
      external_ref: { kind: 'pmid', value: '402' },
    });
    const replacementId = f.server.curator.acceptProposal(replacementAnchor.proposal_id).node_id!;

    // Flip brokenId to unresolvable.
    const brokenNode = f.server.store.nodes.get(brokenId)!;
    f.server.store.nodes.set(brokenId, { ...brokenNode, status: 'unresolvable' });

    // Frontier surfaces unresolvable_anchor at priority 8 (ahead of orphan_anchor at 5).
    const frontier = await f.server.tools.queryFrontier(f.bobCaller, { cause_id: f.cause.id });
    expect(frontier.items[0]).toMatchObject({
      kind: 'unresolvable_anchor',
      anchor_id: brokenId,
      priority: 8,
    });

    // Bob pulls the supersedes task (even without kind filter — priority 8 wins over orphan 5).
    const assigned = asAssigned(
      await f.server.tools.requestAssignment(f.bobCaller, { cause_id: f.cause.id }),
    );
    expect(assigned.task).toEqual({
      kind: 'supersedes',
      cause_id: f.cause.id,
      sub_topic_id: f.st.id,
      from_node_id: brokenId,
    });

    // While in-flight, unresolvable_anchor is suppressed so Carol won't duplicate work.
    const suppressed = await f.server.tools.queryFrontier(f.carolCaller, {
      cause_id: f.cause.id,
      frontier_kind: 'unresolvable_anchor',
    });
    expect(suppressed.items).toHaveLength(0);

    // Fulfill via proposeSupersedes.
    const sup = await f.server.tools.proposeSupersedes(f.bobCaller, {
      from_node_id: brokenId,
      to_node_id: replacementId,
      rationale: 'Re-anchored drifted source to fresh verified PMID 402',
      assignment_id: assigned.assignment_id,
    });
    expect(f.server.store.assignments.get(assigned.assignment_id)?.status).toBe('submitted');

    // Still suppressed while staged.
    const whileStaged = await f.server.tools.queryFrontier(f.carolCaller, {
      cause_id: f.cause.id,
      frontier_kind: 'unresolvable_anchor',
    });
    expect(whileStaged.items).toHaveLength(0);

    // Accept the supersedes: brokenId transitions to superseded and stays gone.
    f.server.curator.acceptProposal(sup.proposal_id);
    expect(f.server.store.nodes.get(brokenId)?.status).toBe('superseded');
    const postAccept = await f.server.tools.queryFrontier(f.carolCaller, {
      cause_id: f.cause.id,
      frontier_kind: 'unresolvable_anchor',
    });
    expect(postAccept.items).toHaveLength(0);
  });

  it('does not deadlock a contributor with a supersedes slot when no active replacement exists in the cause', async () => {
    const f = setup();
    const only = await f.server.tools.proposeAnchor(f.aliceCaller, {
      cause_id: f.cause.id,
      home_sub_topic_id: f.st.id,
      content: 'Sole anchor',
      external_ref: { kind: 'pmid', value: '501' },
    });
    const onlyId = f.server.curator.acceptProposal(only.proposal_id).node_id!;
    const node = f.server.store.nodes.get(onlyId)!;
    f.server.store.nodes.set(onlyId, { ...node, status: 'unresolvable' });

    // Frontier still reports the broken anchor so contributors see it.
    const frontier = await f.server.tools.queryFrontier(f.bobCaller, { cause_id: f.cause.id });
    expect(frontier.items.some((i) => i.kind === 'unresolvable_anchor')).toBe(true);

    // Pulling an assignment returns idle so Bob remains free to call
    // propose_anchor off-slot to supply a replacement first.
    const pull = await f.server.tools.requestAssignment(f.bobCaller, { cause_id: f.cause.id });
    expect(pull.status).toBe('idle');
  });
});
