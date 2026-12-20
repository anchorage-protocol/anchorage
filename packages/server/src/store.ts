import type {
  AgentCredential,
  AgentCredentialId,
  Assignment,
  AssignmentId,
  Cause,
  CauseId,
  Edge,
  EdgeId,
  Identity,
  IdentityId,
  Node,
  NodeId,
  Proposal,
  ProposalId,
  Reputation,
  ReviewVote,
  ReviewVoteId,
  SubTopic,
  SubTopicId,
  Timestamp,
} from '@anchorage/contracts';
import type { VerifiedRef } from './verifier.js';

export interface OAuthRegisteredClient {
  client_id: string;
  redirect_uris: string[];
  client_name: string;
  last_seen_ms: number;
}

export interface CalibrationCopyRecord {
  source_proposal_id: ProposalId;
  expected_decision: 'accept' | 'reject';
  cause_id: CauseId;
  sub_topic_id: SubTopicId;
  assigned_to: IdentityId;
  created_at: Timestamp;
}

// MapLike is the access pattern the server (and the testbed-side
// reporting/projection code) actually uses against the store: get one
// record by key, upsert one record by key, delete one record by key,
// iterate all records, count records, iterate [key, value] pairs. The
// full `Map` surface is intentionally not required — the SQLite-backed
// adapter (slice 2) implements only what the codebase reaches for,
// which keeps the per-table wrapper small. Iteration order is insertion
// order on both backends: JavaScript `Map` guarantees it natively;
// `SqliteStore` orders by `rowid` to match. JavaScript's `Map`
// satisfies this shape directly (its `set` returns `this`, assignable
// to `void`), so `MemoryStore`'s fields remain plain Maps.
export interface MapLike<K, V> {
  get(key: K): V | undefined;
  set(key: K, value: V): void;
  delete(key: K): boolean;
  values(): IterableIterator<V>;
  entries(): IterableIterator<[K, V]>;
  readonly size: number;
}

// Store is the trust boundary's data surface. The Server reaches state
// only through this interface, so swapping backends (in-memory for the
// testbed's cassette-deterministic CI, SQLite for the single-instance
// production runtime, eventually Postgres if multi-instance becomes
// necessary before Phase 4) is a localized change with no `if (sim)`
// branching — see [CLAUDE.md §Load-bearing design commitments] on the
// sim≡prod invariant.
export interface Store {
  // Atomicity boundary for compound mutations. Multi-record writes that
  // must land together (proposal acceptance = status flip + node insert
  // + edge inserts + in-place node updates; a review vote + the
  // convergence resolution it triggers) run inside `transact` so a
  // crash mid-sequence cannot persist states no code path can produce
  // or repair (an `accepted` proposal with no node; a supersedes edge
  // without the from-node flip). MemoryStore's implementation is
  // identity — state dies with the process, so partial persistence is
  // unexpressable there — which is exactly why the boundary must live
  // on the Store interface: without it, SqliteStore's per-statement
  // autocommit was a sim/prod behavioral gap the abstraction papered
  // over. `fn` MUST be synchronous (the server's no-write-from-a-
  // pre-await-snapshot invariant already forbids holding state across
  // awaits; holding a write transaction across one would additionally
  // entangle concurrent requests sharing the connection). Re-entrant:
  // a `transact` inside a `transact` joins the outer transaction.
  transact<T>(fn: () => T): T;
  readonly identities: MapLike<IdentityId, Identity>;
  readonly agentCredentials: MapLike<AgentCredentialId, AgentCredential>;
  // Bearer-secret index for the Authenticator seam (PRD §Identity).
  // Keyed by the SHA-256 hex digest of the issued secret, valued by
  // the credential id. The secret itself is not stored anywhere — it
  // is shown to the caller once at `bindAgentCredential` and never
  // again — so this index is the only path back from a presented
  // bearer token to a credential record. Slice 3c's
  // `GithubOAuthAuthenticator` uses the same shape for OAuth-issued
  // session secrets; the index is authenticator-agnostic.
  readonly agentCredentialSecrets: MapLike<string, AgentCredentialId>;
  readonly causes: MapLike<CauseId, Cause>;
  readonly subTopics: MapLike<SubTopicId, SubTopic>;
  readonly proposals: MapLike<ProposalId, Proposal>;
  readonly nodes: MapLike<NodeId, Node>;
  readonly edges: MapLike<EdgeId, Edge>;
  readonly reviewVotes: MapLike<ReviewVoteId, ReviewVote>;
  readonly assignments: MapLike<AssignmentId, Assignment>;
  // Per-(identity, cause, sub_topic) reputation. PRD §Reputation: rep
  // is anchored at the cause level and refined by sub-topic landing
  // pattern. The composite key keeps lookups O(1); the values are
  // updated on convergence in resolveByConvergence.
  readonly reputations: MapLike<`${IdentityId}|${CauseId}|${SubTopicId}`, Reputation>;
  // Per-(identity, cause, sub_topic) calibration record: passes minus
  // fails on calibration items. Updated on calibration `cast_review_vote`
  // and read by the convergence layer when calibration-aware vote
  // weighting is enabled. Tracked separately from the rep ledger
  // because rep also moves on convergence-vote accuracy — which a
  // strategic coalition can farm by voting with the outcome it itself
  // drives. Calibration record only moves on votes scored against
  // ground truth, so it is not farmable that way.
  readonly calibrationRecords: MapLike<
    `${IdentityId}|${CauseId}|${SubTopicId}`,
    { passes: number; fails: number }
  >;
  // Server-observed verification metadata (content hashes, eventually
  // span offsets and provenance). Keyed by proposal_id because that is
  // when verification ran; copied onto the materialized node at
  // acceptance time.
  readonly verifiedRefs: MapLike<ProposalId, VerifiedRef>;
  // IdP-side subject → IdentityId index for identity-on-first-signin
  // (PRD §Identity, Authenticator seam — slice 3c). Keyed by
  // `${identity_provider}|${identity_provider_subject}` so different
  // IdPs share the same collection without collision (a GitHub user
  // id and a future ORCID iD with the same digits resolve to
  // distinct identities). Written exactly once per (provider,
  // subject) at first signin; subsequent signins by the same IdP
  // subject look the existing IdentityId up here and mint a fresh
  // agent credential under it. Absent for `'harness'` mints — no
  // external subject to bind against — so the collection is sparse
  // by construction.
  readonly identityProviderSubjects: MapLike<string, IdentityId>;
  // Per-(IdP, bucket, epoch) issuance-frequency counter (PRD
  // §Identity bullet 2). Single record per bucket, advanced on epoch
  // boundary the same way `rateLimits` is — when the IdP-layer gate
  // fires, the server resolves the current epoch from wall-clock
  // time and the configured `issuance_epoch_seconds`, either reuses
  // the existing counter (same epoch) or resets to 0 (new epoch)
  // before checking against the cap. The bucket key encodes whatever
  // attribute the operational deployment caps against — for v0 the
  // `GithubOAuthAuthenticator` keys by `github|<github_user_id>`
  // (per-account issuance throttle), which is the bucket actually
  // available at the seam; per-(IP, ASN) bucketing requires
  // request-side metadata that lands at the HTTP transport layer
  // (slice 4) and can be wired into the same collection without a
  // schema change.
  readonly idpIssuanceCounters: MapLike<string, { epoch: number; count: number }>;
  // Per-identity rate-limit counter (PRD §Identity bullet 3). Single
  // record per identity, advanced on epoch boundary: when a write
  // tool is invoked, the server resolves the current epoch from
  // wall-clock time and the configured `rate_limit_epoch_seconds`,
  // and either reuses the existing counter (same epoch) or resets to
  // 0 (new epoch) before checking against the cap. The single-record
  // shape is sufficient because the cap enforces a maximum-per-epoch
  // and the counter is consumed atomically; historical per-epoch
  // counts are not needed for enforcement (the curator's cross-cause
  // identity-clustering projection — slice 4 — is where historical
  // signals surface for surveillance, not enforcement).
  readonly rateLimits: MapLike<IdentityId, { epoch: number; count: number }>;
  // Persisted dynamic-registration OAuth 2.1 clients (RFC 7591).
  readonly oauthClients: MapLike<string, OAuthRegisteredClient>;
  // Calibration v2 staged copy metadata, keyed by the synthetic staged
  // proposal's ProposalId. Keeps ground truth and assignee isolation
  // server-side while presenting a structurally identical staged
  // proposal to the assigned reviewer.
  readonly calibrationCopies: MapLike<ProposalId, CalibrationCopyRecord>;
}

// In-memory Store. Used by the testbed (cassettes need deterministic id
// ordering and zero-disk I/O) and by tests; production uses
// `SqliteStore` for durability. Both satisfy the same `Store` interface
// so the Server reaches state identically regardless of backend — the
// sim≡prod invariant in code.
export class MemoryStore implements Store {
  // Identity: in-memory state is all-or-nothing with the process, so
  // there is no partial-persistence failure mode to guard. The method
  // exists so the Server can express the atomicity boundary once,
  // backend-agnostically.
  transact<T>(fn: () => T): T {
    return fn();
  }
  readonly identities = new Map<IdentityId, Identity>();
  readonly agentCredentials = new Map<AgentCredentialId, AgentCredential>();
  readonly agentCredentialSecrets = new Map<string, AgentCredentialId>();
  readonly causes = new Map<CauseId, Cause>();
  readonly subTopics = new Map<SubTopicId, SubTopic>();
  readonly proposals = new Map<ProposalId, Proposal>();
  readonly nodes = new Map<NodeId, Node>();
  readonly edges = new Map<EdgeId, Edge>();
  readonly reviewVotes = new Map<ReviewVoteId, ReviewVote>();
  readonly assignments = new Map<AssignmentId, Assignment>();
  readonly reputations = new Map<`${IdentityId}|${CauseId}|${SubTopicId}`, Reputation>();
  readonly calibrationRecords = new Map<
    `${IdentityId}|${CauseId}|${SubTopicId}`,
    { passes: number; fails: number }
  >();
  readonly verifiedRefs = new Map<ProposalId, VerifiedRef>();
  readonly identityProviderSubjects = new Map<string, IdentityId>();
  readonly idpIssuanceCounters = new Map<string, { epoch: number; count: number }>();
  readonly rateLimits = new Map<IdentityId, { epoch: number; count: number }>();
  readonly oauthClients = new Map<string, OAuthRegisteredClient>();
  readonly calibrationCopies = new Map<ProposalId, CalibrationCopyRecord>();
}
