import type { IdentityId } from '@anchorage/contracts';
import { type Authenticator, type Caller, hashBearerSecret, resolveCaller } from './auth.js';
import { ServerError } from './errors.js';
import type { Server } from './server.js';

// `OrcidOAuthAuthenticator` is the second production-runtime
// authenticator behind the Authenticator seam (PRD §Identity),
// alongside `GithubOAuthAuthenticator`. ORCID is the standard
// persistent researcher identifier in biomedical and life-science
// publishing, giving researchers an academic-identity front door
// without requiring a GitHub account.
//
// Three responsibilities, mirroring `GithubOAuthAuthenticator`:
//
//   1. **Token resolution** at the trust boundary
//      (`authenticate(token)`). The token is the opaque bearer
//      secret issued by `completeWebSignin` at the end of a
//      successful OAuth handshake — same wire-level shape as the
//      secret `bootstrap.bindAgentCredential` issues. Resolved by
//      SHA-256 hash against `store.agentCredentialSecrets`, so
//      downstream gates see only a `Caller` and do not branch on
//      which authenticator produced the credential — the sim≡prod
//      invariant in code (CLAUDE.md §Load-bearing design
//      commitments).
//
//   2. **Browser authorization-code OAuth flow** (`webAuthorizeUrl` /
//      `exchangeWebCode` / `completeWebSignin`). ORCID does not offer
//      a device-code flow; the MCP-spec OAuth 2.1 authorization
//      server (`oauth.ts`) bridges to ORCID's browser authorization-
//      code flow with client-secret-authenticated token exchange on
//      the server side. The authenticator orchestrates the flow
//      against an injected `OrcidApi` seam — `OrcidApiHttp` for
//      production (real `fetch` against `orcid.org` /
//      `pub.orcid.org`, or sandbox equivalents), `FakeOrcidApi` for
//      tests and the testbed.
//
//   3. **Identity-on-first-signin + attestation mapping**.
//      `completeWebSignin` resolves the 16-character ORCID iD through
//      `store.identityProviderSubjects` under key `orcid|<orcid>`; if
//      the `(provider, subject)` pair is new, a fresh Anchorage
//      identity is minted under it and `attestation_level` is
//      computed from the ORCID record signal — verified email OR an
//      institutional employment/education affiliation → level 2,
//      anything weaker → level 1. Subsequent signins by the same
//      ORCID iD reuse the existing identity (one human, one identity
//      per IdP) and mint a fresh agent credential under it.
//
// The issuance-frequency cap (PRD §Identity bullet 2) lands here on
// `completeWebSignin` — bucketed per `orcid|<orcid>` — and refuses
// with `issuance_cap` before minting any identity or credential when
// the per-epoch cap is exhausted.

// ── OrcidApi seam ──────────────────────────────────────────────────

// Canonical 16-character ORCID iD grammar (ISO 27729 / ISNI subset):
// four groups of four digits separated by hyphens, where the final
// check character may be uppercase `X`.
export const ORCID_ID_PATTERN = /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/;

export interface OrcidProfile {
  // Stable 16-character ORCID iD (`0000-0000-0000-000X`).
  orcid: string;
  // Best-effort display name extracted from `person.name`
  // (`credit-name` or `given-names + family-name`). Absent when the
  // record has no public name or record visibility was restricted.
  name?: string;
  // Count of email entries on `person.emails.email` marked
  // `verified === true`. Email addresses themselves are not stored on
  // the Anchorage identity record.
  verified_emails?: number;
  // True when `activities-summary` contains at least one employment
  // or education affiliation group.
  has_employment_or_education?: boolean;
}

export interface OrcidTokenExchange {
  access_token: string;
  orcid: string;
  name?: string;
}

// Minimal seam over the ORCID OAuth + Public v3.0 APIs the
// authenticator needs. The real implementation hits
// `orcid.org/oauth/authorize`, `orcid.org/oauth/token`, and
// `pub.orcid.org/v3.0/{orcid}/record` (or the `sandbox.orcid.org` /
// `pub.sandbox.orcid.org` equivalents when `sandbox: true`).
export interface OrcidApi {
  webAuthorizeUrl(redirect_uri: string, state: string): string;
  exchangeWebCode(code: string, redirect_uri: string): Promise<OrcidTokenExchange>;
  getProfile(orcid: string, access_token: string): Promise<OrcidProfile>;
}

// ── Real (production) OrcidApi over fetch ──────────────────────────

type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface OrcidApiHttpOpts {
  // ORCID OAuth client id (public; appears on every consent screen).
  client_id: string;
  // ORCID OAuth client secret. Used by `exchangeWebCode` on the
  // server side (never distributed to clients). Optional on the seam
  // so URL-only construction needs no secret; when unset,
  // `exchangeWebCode` refuses loudly rather than calling ORCID with a
  // blank secret.
  client_secret?: string;
  // When true, targets ORCID's sandbox endpoints
  // (`https://sandbox.orcid.org` and `https://pub.sandbox.orcid.org`)
  // instead of production (`https://orcid.org` and
  // `https://pub.orcid.org`). Defaults to false.
  sandbox?: boolean;
  // Fetch implementation. Defaults to `globalThis.fetch`. Tests pass
  // a mock; the production runtime gets the default.
  fetch?: FetchLike;
  // User-Agent for outbound requests.
  user_agent?: string;
}

const ORCID_DEFAULT_USER_AGENT = 'anchorage-protocol/0.1 (+https://anchorage.science)';
const ORCID_PROD_OAUTH_BASE = 'https://orcid.org';
const ORCID_PROD_API_BASE = 'https://pub.orcid.org';
const ORCID_SANDBOX_OAUTH_BASE = 'https://sandbox.orcid.org';
const ORCID_SANDBOX_API_BASE = 'https://pub.sandbox.orcid.org';
const ORCID_OAUTH_SCOPE = '/authenticate';

interface OrcidRecordJson {
  person?: {
    name?: {
      'credit-name'?: { value?: unknown } | null;
      'given-names'?: { value?: unknown } | null;
      'family-name'?: { value?: unknown } | null;
    } | null;
    emails?: {
      email?: Array<{ verified?: unknown } | null> | null;
    } | null;
  } | null;
  'activities-summary'?: {
    employments?: {
      'affiliation-group'?: unknown[] | null;
    } | null;
    educations?: {
      'affiliation-group'?: unknown[] | null;
    } | null;
  } | null;
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export class OrcidApiHttp implements OrcidApi {
  private readonly fetch: FetchLike;
  private readonly client_id: string;
  private readonly client_secret: string | undefined;
  private readonly user_agent: string;
  private readonly oauth_base: string;
  private readonly api_base: string;

  constructor(opts: OrcidApiHttpOpts) {
    this.fetch = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.client_id = opts.client_id;
    this.client_secret = opts.client_secret;
    this.user_agent = opts.user_agent ?? ORCID_DEFAULT_USER_AGENT;
    this.oauth_base = opts.sandbox ? ORCID_SANDBOX_OAUTH_BASE : ORCID_PROD_OAUTH_BASE;
    this.api_base = opts.sandbox ? ORCID_SANDBOX_API_BASE : ORCID_PROD_API_BASE;
  }

  webAuthorizeUrl(redirect_uri: string, state: string): string {
    const u = new URL(`${this.oauth_base}/oauth/authorize`);
    u.searchParams.set('client_id', this.client_id);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', ORCID_OAUTH_SCOPE);
    u.searchParams.set('redirect_uri', redirect_uri);
    u.searchParams.set('state', state);
    return u.toString();
  }

  async exchangeWebCode(code: string, redirect_uri: string): Promise<OrcidTokenExchange> {
    if (!this.client_secret || this.client_secret.length === 0) {
      throw new ServerError(
        'invalid_state',
        'orcid web flow requires a client secret (ANCHORAGE_ORCID_CLIENT_SECRET)',
      );
    }
    const res = await this.fetch(`${this.oauth_base}/oauth/token`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'User-Agent': this.user_agent,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: this.client_id,
        client_secret: this.client_secret,
        grant_type: 'authorization_code',
        code,
        redirect_uri,
      }).toString(),
    });
    if (!res.ok) {
      if (res.status === 400 || res.status === 401) {
        let detail = `HTTP ${res.status}`;
        try {
          const errBody = (await res.json()) as { error?: unknown; error_description?: unknown };
          const codeStr = nonEmptyTrimmed(errBody.error);
          const descStr = nonEmptyTrimmed(errBody.error_description);
          if (codeStr && descStr) {
            detail = `${codeStr}: ${descStr}`;
          } else if (codeStr) {
            detail = codeStr;
          }
        } catch {
          // Body was not JSON; fall back to HTTP status detail.
        }
        throw new ServerError('unauthorized', `orcid web code exchange failed: ${detail}`);
      }
      throw new ServerError('invalid_state', `orcid token returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      access_token?: unknown;
      orcid?: unknown;
      name?: unknown;
      error?: unknown;
    };
    const accessToken = nonEmptyTrimmed(data.access_token);
    if (accessToken === undefined) {
      const errDetail = nonEmptyTrimmed(data.error) ?? 'no access_token';
      throw new ServerError('unauthorized', `orcid web code exchange failed: ${errDetail}`);
    }
    if (typeof data.orcid !== 'string' || !ORCID_ID_PATTERN.test(data.orcid)) {
      throw new ServerError('invalid_state', 'orcid token response missing or invalid orcid');
    }
    const name = nonEmptyTrimmed(data.name);
    return {
      access_token: accessToken,
      orcid: data.orcid,
      ...(name !== undefined ? { name } : {}),
    };
  }

  // Fetch the ORCID Public v3.0 record to extract display name and
  // attestation signals (verified email count + employment/education
  // affiliations).
  //
  // Status semantics:
  //   - 401: the bearer token was rejected → throw `unauthorized`.
  //   - 403: the token authenticated the ORCID iD but the record is
  //     visibility-restricted → fall back cleanly to `{ orcid }` so
  //     the researcher can still sign in at attestation level 1.
  //   - Other non-2xx (404, 5xx): upstream error → throw
  //     `invalid_state` rather than silently downgrading first-signin
  //     attestation during a transient ORCID outage.
  async getProfile(orcid: string, access_token: string): Promise<OrcidProfile> {
    if (!ORCID_ID_PATTERN.test(orcid)) {
      throw new ServerError('invalid_input', `invalid orcid id: ${orcid}`);
    }
    const res = await this.fetch(`${this.api_base}/v3.0/${encodeURIComponent(orcid)}/record`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${access_token}`,
        'User-Agent': this.user_agent,
      },
    });
    if (!res.ok) {
      if (res.status === 401) {
        throw new ServerError('unauthorized', 'orcid record returned HTTP 401');
      }
      if (res.status === 403) {
        return { orcid };
      }
      throw new ServerError('invalid_state', `orcid record returned HTTP ${res.status}`);
    }

    const data = (await res.json()) as OrcidRecordJson | null;
    const person = data?.person ?? undefined;
    const nameObj = person?.name ?? undefined;

    const creditName = nonEmptyTrimmed(nameObj?.['credit-name']?.value);
    const givenName = nonEmptyTrimmed(nameObj?.['given-names']?.value);
    const familyName = nonEmptyTrimmed(nameObj?.['family-name']?.value);
    const combinedName = [givenName, familyName]
      .filter((part): part is string => part !== undefined)
      .join(' ');
    const displayName = creditName ?? (combinedName.length > 0 ? combinedName : undefined);

    const emailList = person?.emails?.email;
    const verifiedEmails = Array.isArray(emailList)
      ? emailList.filter((entry) => entry !== null && entry?.verified === true).length
      : 0;

    const activities = data?.['activities-summary'] ?? undefined;
    const employmentGroups = activities?.employments?.['affiliation-group'];
    const educationGroups = activities?.educations?.['affiliation-group'];
    const hasAffiliation =
      (Array.isArray(employmentGroups) && employmentGroups.length > 0) ||
      (Array.isArray(educationGroups) && educationGroups.length > 0);

    return {
      orcid,
      ...(displayName !== undefined ? { name: displayName } : {}),
      verified_emails: verifiedEmails,
      has_employment_or_education: hasAffiliation,
    };
  }
}

// ── Fake OrcidApi for tests and the testbed ────────────────────────

export interface FakeOrcidScenario {
  // Authorization `code` accepted by `exchangeWebCode`.
  web_code?: string;
  // Access token returned by `exchangeWebCode` and accepted by
  // `getProfile`.
  access_token?: string;
  // Profile returned by `getProfile`.
  profile?: OrcidProfile;
  // Optional override for the `name` returned by `exchangeWebCode`.
  // Defaults to `profile.name` when present.
  token_name?: string;
}

export class FakeOrcidApi implements OrcidApi {
  private readonly web_code: string;
  private readonly access_token: string;
  private readonly profile: OrcidProfile;
  private readonly token_name: string | undefined;

  constructor(scenario: FakeOrcidScenario = {}) {
    this.web_code = scenario.web_code ?? 'orcid_web_code_test';
    this.access_token = scenario.access_token ?? 'fake-orcid-access-token';
    this.profile = scenario.profile ?? {
      orcid: '0000-0002-1825-0097',
      name: 'Josiah Carberry',
      verified_emails: 1,
      has_employment_or_education: true,
    };
    this.token_name = scenario.token_name;
  }

  webAuthorizeUrl(redirect_uri: string, state: string): string {
    const u = new URL('https://orcid.test/oauth/authorize');
    u.searchParams.set('redirect_uri', redirect_uri);
    u.searchParams.set('state', state);
    return u.toString();
  }

  async exchangeWebCode(code: string, _redirect_uri: string): Promise<OrcidTokenExchange> {
    if (code !== this.web_code) {
      throw new ServerError('unauthorized', 'fake orcid: unknown web code');
    }
    const name = this.token_name ?? this.profile.name;
    return {
      access_token: this.access_token,
      orcid: this.profile.orcid,
      ...(name !== undefined ? { name } : {}),
    };
  }

  async getProfile(orcid: string, access_token: string): Promise<OrcidProfile> {
    if (access_token !== this.access_token) {
      throw new ServerError('unauthorized', 'fake orcid: unknown access_token');
    }
    if (orcid !== this.profile.orcid) {
      throw new ServerError('unauthorized', 'fake orcid: unknown orcid');
    }
    return this.profile;
  }
}

// ── Attestation mapping ────────────────────────────────────────────

// Attestation mapping (PRD §Identity bullet 1). Level 2 requires a
// strong academic identity signal — either at least one verified
// email on the ORCID record OR an institutional employment/education
// affiliation. Bare ORCID records (newly registered with neither
// verified email nor affiliation, or visibility-restricted 403
// fallbacks) land at level 1. Level 0 stays reserved for the
// testbed's adversary-budget mints that explicitly pay no binding
// cost.
export function computeOrcidAttestationLevel(profile: OrcidProfile): 1 | 2 {
  const hasVerifiedEmail =
    typeof profile.verified_emails === 'number' && profile.verified_emails > 0;
  const hasAffiliation = profile.has_employment_or_education === true;
  if (hasVerifiedEmail || hasAffiliation) {
    return 2;
  }
  return 1;
}

// ── Authenticator ──────────────────────────────────────────────────

export interface OrcidOAuthAuthenticatorOpts {
  server: Server;
  orcidApi: OrcidApi;
  config?: {
    // Per-(provider, bucket) issuance cap per epoch. PRD §Identity
    // bullet 2 (issuance-frequency cap). Default Infinity leaves
    // the gate inert — production deployments pick a finite value.
    issuance_cap_per_epoch?: number;
    // Epoch window for issuance accounting, in seconds. Default
    // Infinity is a single never-ending epoch (inert by
    // composition).
    issuance_epoch_seconds?: number;
  };
}

export interface OrcidWebSigninResult {
  secret: string;
  credential_id: string;
  identity_id: IdentityId;
  display_name: string;
  orcid: string;
  attestation_level: 1 | 2;
}

const MAX_DISPLAY_NAME_LENGTH = 100;

function formatOrcidDisplayName(
  profileName: string | undefined,
  tokenName: string | undefined,
  orcid: string,
): string {
  const candidate = nonEmptyTrimmed(profileName) ?? nonEmptyTrimmed(tokenName) ?? orcid;
  const truncated = candidate.slice(0, MAX_DISPLAY_NAME_LENGTH).trim();
  return truncated.length > 0 ? truncated : orcid;
}

export class OrcidOAuthAuthenticator implements Authenticator {
  readonly server: Server;
  readonly api: OrcidApi;
  private readonly issuance_cap_per_epoch: number;
  private readonly issuance_epoch_seconds: number;

  constructor(opts: OrcidOAuthAuthenticatorOpts) {
    this.server = opts.server;
    this.api = opts.orcidApi;
    this.issuance_cap_per_epoch = opts.config?.issuance_cap_per_epoch ?? Number.POSITIVE_INFINITY;
    this.issuance_epoch_seconds = opts.config?.issuance_epoch_seconds ?? Number.POSITIVE_INFINITY;
  }

  // Authenticator surface. Identical SHA-256 bearer-secret lookup as
  // `GithubOAuthAuthenticator` and `HarnessAuthenticator` — every
  // authenticator produces the same wire-level token shape so
  // downstream gates never branch on provider (PRD §Identity,
  // Authenticator seam).
  authenticate(token: string): Caller {
    if (typeof token !== 'string' || token.length === 0) {
      throw new ServerError('unauthorized', 'missing token');
    }
    const hash = hashBearerSecret(token);
    const credentialId = this.server.store.agentCredentialSecrets.get(hash);
    if (credentialId === undefined) {
      throw new ServerError('unauthorized', 'unknown bearer secret');
    }
    const credential = this.server.store.agentCredentials.get(credentialId);
    if (!credential) {
      throw new ServerError('unauthorized', 'credential record missing for valid secret');
    }
    const caller: Caller = {
      identity_id: credential.identity_id,
      agent_credential_id: credential.id,
    };
    resolveCaller(this.server.store, caller);
    return caller;
  }

  // Browser authorization-code entry point, used by the MCP-spec
  // OAuth authorization server (`oauth.ts`) after ORCID redirects
  // back with an authorization `code`. Exchanges the code, fetches
  // the ORCID profile, enforces the issuance-frequency cap, resolves
  // or mints the identity under `identity_provider: 'orcid'`, and
  // binds a fresh agent credential.
  async completeWebSignin(code: string, redirect_uri: string): Promise<OrcidWebSigninResult> {
    const exchanged = await this.api.exchangeWebCode(code, redirect_uri);
    const profile = await this.api.getProfile(exchanged.orcid, exchanged.access_token);

    // Issuance-frequency cap (PRD §Identity bullet 2). Bucket key is
    // `orcid|<orcid>` — enforced *before* any identity mint or
    // credential bind so a refused signin burns no graph state.
    this.accountIssuance(`orcid|${profile.orcid}`);

    const provider = 'orcid' as const;
    const subject = profile.orcid;
    const subjectKey = `${provider}|${subject}`;
    const existingIdentityId = this.server.store.identityProviderSubjects.get(subjectKey);

    const displayName = formatOrcidDisplayName(profile.name, exchanged.name, profile.orcid);

    let identityId: IdentityId;
    let attestation: 1 | 2;
    if (existingIdentityId !== undefined) {
      const existing = this.server.store.identities.get(existingIdentityId);
      if (!existing) {
        throw new ServerError(
          'invalid_state',
          `identityProviderSubjects index points at missing identity ${existingIdentityId}`,
        );
      }
      if (existing.status !== 'active') {
        throw new ServerError('unauthorized', 'identity has been revoked');
      }
      identityId = existing.id;
      attestation = (existing.attestation_level === 2 ? 2 : 1) as 1 | 2;
    } else {
      attestation = computeOrcidAttestationLevel(profile);
      const minted = this.server.bootstrap.mintIdentity({
        display_name: displayName,
        attestation_level: attestation,
        identity_provider: provider,
        identity_provider_subject: subject,
      });
      identityId = minted.id;
    }

    const { credential, secret } = this.server.bootstrap.bindAgentCredential({
      identity_id: identityId,
      label: `orcid:${profile.orcid}`,
    });

    const identityRecord = this.server.store.identities.get(identityId);
    return {
      secret,
      credential_id: credential.id,
      identity_id: identityId,
      display_name: identityRecord ? identityRecord.display_name : displayName,
      orcid: profile.orcid,
      attestation_level: identityRecord
        ? ((identityRecord.attestation_level === 2 ? 2 : 1) as 1 | 2)
        : attestation,
    };
  }

  // Issuance-frequency cap accounting (PRD §Identity bullet 2).
  // Same wall-clock-epoch shape as `GithubOAuthAuthenticator`: lazy
  // advance, single record per bucket, counter resets at epoch
  // boundary. Throws `issuance_cap` when the cap is exhausted for
  // the current epoch.
  private accountIssuance(bucket: string): void {
    if (
      !Number.isFinite(this.issuance_cap_per_epoch) ||
      !Number.isFinite(this.issuance_epoch_seconds)
    ) {
      return;
    }
    const nowMs = Date.parse(this.server.clock.now());
    const epoch = Math.floor(nowMs / 1000 / this.issuance_epoch_seconds);
    const existing = this.server.store.idpIssuanceCounters.get(bucket);
    const next =
      existing === undefined || existing.epoch !== epoch
        ? { epoch, count: 1 }
        : { epoch, count: existing.count + 1 };
    if (next.count > this.issuance_cap_per_epoch) {
      throw new ServerError(
        'issuance_cap',
        `issuance-frequency cap exceeded for bucket ${bucket} in epoch ${epoch}`,
      );
    }
    this.server.store.idpIssuanceCounters.set(bucket, next);
  }
}
