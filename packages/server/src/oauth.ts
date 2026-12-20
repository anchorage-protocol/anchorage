import { createHash, randomBytes } from 'node:crypto';
import type { GithubOAuthAuthenticator } from './auth-github.js';
import type { OrcidOAuthAuthenticator } from './auth-orcid.js';
import { ServerError } from './errors.js';
import type { Server } from './server.js';
import type { OAuthRegisteredClient } from './store.js';

// MCP-spec OAuth 2.1 authorization server, co-hosted with the
// resource server (PRD §MCP authorization). The MCP authorization
// profile makes the MCP server an OAuth 2.1 *resource server*: it
// must publish RFC 9728 protected-resource metadata, answer an
// unauthenticated `/mcp` with `401 + WWW-Authenticate:
// resource_metadata=...`, and point at an authorization server. The
// spec allows the AS to be co-hosted; upstream IdPs (GitHub, ORCID)
// are *not* spec-compliant MCP ASes (no RFC 8414 metadata at a
// discoverable URL, no PKCE discovery, no `resource` parameter), so
// Anchorage hosts its own thin AS and bridges to the configured
// upstream browser authorization-code flow(s) behind it.
//
// The access token this AS issues *is* the existing agent-credential
// bearer secret (`completeWebSignin` → `bindAgentCredential`).
// Nothing downstream of `/mcp` changes: the same `extractBearer` →
// `authenticator.authenticate` → SHA-256 lookup runs byte-for-byte
// as before. The OAuth layer is purely a standards-compliant *front
// door* that produces the same artifact the manual device flow
// produced — so the sim≡prod invariant holds (the testbed /
// HarnessAuthenticator path never constructs this object; it is
// wired only when at least one production IdP is).
//
// Audience binding (RFC 8707): the token is an opaque secret, not a
// JWT with an `aud` claim. Audience is satisfied *structurally* — a
// single-resource co-hosted AS that only ever mints tokens usable
// at its own `/mcp`, plus the `resource` parameter validated equal
// to the canonical MCP URI at both `/authorize` and `/token`.
//
// Confused-deputy (spec §Confused Deputy): this AS uses static
// upstream OAuth client ids and forwards to the chosen IdP, so it
// MUST obtain per-client user consent before forwarding. The
// `/authorize` consent interstitial is that consent — it names the
// requesting client and its redirect host before the human is sent
// to GitHub or ORCID.
//
// Dynamic client registrations persist in `Store.oauthClients` so
// clients survive restarts without losing their `client_id`. Short-
// lived pending authorize sessions and one-time codes remain in
// memory — codes are seconds-lived, and a restart at worst makes an
// in-flight signin retry.

export type OAuthResult =
  | { kind: 'json'; status: number; body: unknown; headers?: Record<string, string> }
  | { kind: 'html'; status: number; body: string }
  | { kind: 'redirect'; status: number; location: string };

// Registry bounds for unauthenticated dynamic client registration.
// MCP clients re-run DCR when their client_id stops resolving (the
// /authorize `invalid_client` refusal tells them to), so both idle
// expiry and LRU eviction are recoverable for legitimate clients —
// unlike the alternative (refusing registration at the cap), which
// would let an attacker fill the registry once and lock everyone out.
const MAX_REGISTERED_CLIENTS = 5000;
const CLIENT_IDLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface AuthSession {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  client_state: string | undefined;
  resource: string;
  created_ms: number;
}

interface AuthCode {
  secret: string;
  // The client the code was issued to. OAuth 2.1 §4.1.3 requires the
  // token endpoint to verify that a public client's `client_id` matches
  // the one the code was issued to. PKCE already carries the security
  // weight here — a code stolen in transit is useless without the
  // verifier — so this is defence in depth against a second registered
  // client redeeming another's code, and conformance with the grant the
  // metadata advertises.
  client_id: string;
  code_challenge: string;
  redirect_uri: string;
  resource: string;
  expires_ms: number;
  used: boolean;
}

export interface OAuthProviderOpts {
  gh?: GithubOAuthAuthenticator;
  orcid?: OrcidOAuthAuthenticator;
  // Public origin the instance is reached at, e.g.
  // `https://mcp.anchorage.science`. No trailing slash. The OAuth
  // issuer and the canonical resource identifier derive from it; it
  // cannot be reconstructed reliably from request headers behind a
  // reverse proxy, so the runtime supplies it explicitly.
  baseUrl: string;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

const AUTH_SESSION_TTL_MS = 10 * 60 * 1000;
const AUTH_CODE_TTL_MS = 60 * 1000;

export class OAuthProvider {
  private readonly gh: GithubOAuthAuthenticator | undefined;
  private readonly orcid: OrcidOAuthAuthenticator | undefined;
  private readonly server: Server;
  private readonly baseUrl: string;
  private readonly log: (message: string, fields?: Record<string, unknown>) => void;
  private readonly sessions = new Map<string, AuthSession>();
  private readonly codes = new Map<string, AuthCode>();

  constructor(opts: OAuthProviderOpts) {
    const primary = opts.gh ?? opts.orcid;
    if (!primary) {
      throw new ServerError(
        'invalid_input',
        'OAuthProvider requires at least one authenticator (gh or orcid)',
      );
    }
    if (opts.gh && opts.orcid && opts.gh.server !== opts.orcid.server) {
      throw new ServerError(
        'invalid_input',
        'OAuthProvider authenticators must belong to the same Server instance',
      );
    }
    this.gh = opts.gh;
    this.orcid = opts.orcid;
    this.server = primary.server;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.log = opts.log ?? (() => {});
  }

  // Canonical MCP resource identifier (RFC 8707 / RFC 9728). Spec
  // guidance: no trailing slash.
  private get resource(): string {
    return `${this.baseUrl}/mcp`;
  }

  private get githubCallbackUrl(): string {
    return `${this.baseUrl}/auth/github/callback`;
  }

  private get orcidCallbackUrl(): string {
    return `${this.baseUrl}/auth/orcid/callback`;
  }

  // Full `WWW-Authenticate` header value for `/mcp` 401s (RFC 9728
  // §5.1). No `scope` parameter: this AS uses no OAuth scopes (the
  // upstream IdP scope sets are fixed server-side).
  wwwAuthenticate(): string {
    return `Bearer resource_metadata="${this.baseUrl}/.well-known/oauth-protected-resource"`;
  }

  // RFC 9728 protected-resource metadata.
  protectedResourceMetadata(): OAuthResult {
    return {
      kind: 'json',
      status: 200,
      body: {
        resource: this.resource,
        authorization_servers: [this.baseUrl],
        bearer_methods_supported: ['header'],
      },
    };
  }

  // RFC 8414 authorization-server metadata. `code_challenge_methods_
  // supported` is load-bearing: MCP clients MUST refuse a server
  // that does not advertise PKCE.
  authorizationServerMetadata(): OAuthResult {
    return {
      kind: 'json',
      status: 200,
      body: {
        issuer: this.baseUrl,
        authorization_endpoint: `${this.baseUrl}/authorize`,
        token_endpoint: `${this.baseUrl}/token`,
        registration_endpoint: `${this.baseUrl}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      },
    };
  }

  // RFC 7591 dynamic client registration. Public clients only
  // (`token_endpoint_auth_method: none`, PKCE-protected) — there is
  // no client secret to issue. This is the registration mechanism
  // current MCP clients (including Claude Code) drive; Client ID
  // Metadata Documents are a documented future addition.
  register(body: unknown): OAuthResult {
    this.gc();
    const obj = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const redirectUris = obj['redirect_uris'];
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      redirectUris.length > 10 ||
      !redirectUris.every((u) => typeof u === 'string' && isAllowedRedirectUri(u))
    ) {
      return oauthError(
        400,
        'invalid_redirect_uri',
        'redirect_uris must be a non-empty array (max 10) of https, loopback, or private-use scheme URIs',
      );
    }
    const clientName =
      typeof obj['client_name'] === 'string' && obj['client_name'].length > 0
        ? (obj['client_name'] as string).slice(0, 200)
        : 'MCP client';
    const clients = this.server.store.oauthClients;
    // LRU eviction at the cap: registration stays open (refusing at
    // the cap would let an attacker lock new clients out), the oldest
    // idle registration pays, and an evicted legitimate client
    // re-registers transparently on its next connect.
    if (clients.size >= MAX_REGISTERED_CLIENTS) {
      let oldest: OAuthRegisteredClient | undefined;
      for (const c of clients.values()) {
        if (!oldest || c.last_seen_ms < oldest.last_seen_ms) oldest = c;
      }
      if (oldest) clients.delete(oldest.client_id);
    }
    const client_id = `anc_client_${randomToken()}`;
    const client: OAuthRegisteredClient = {
      client_id,
      redirect_uris: redirectUris as string[],
      client_name: clientName,
      last_seen_ms: this.nowMs(),
    };
    clients.set(client_id, client);
    this.log('oauth.register', { client_id, redirect_uris: client.redirect_uris.length });
    return {
      kind: 'json',
      status: 201,
      body: {
        client_id,
        client_name: clientName,
        redirect_uris: client.redirect_uris,
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
    };
  }

  // OAuth 2.1 authorization endpoint. Validates the request, then
  // renders the per-client consent interstitial whose actions link to
  // each configured IdP's browser authorization (state = AS session id).
  authorize(query: URLSearchParams): OAuthResult {
    this.gc();
    const responseType = query.get('response_type');
    const clientId = query.get('client_id');
    const redirectUri = query.get('redirect_uri');
    const codeChallenge = query.get('code_challenge');
    const codeChallengeMethod = query.get('code_challenge_method');
    const resource = query.get('resource');
    const clientState = query.get('state') ?? undefined;

    if (responseType !== 'code') {
      return oauthError(400, 'unsupported_response_type', 'only response_type=code is supported');
    }
    if (!clientId) {
      return oauthError(400, 'invalid_request', 'client_id is required');
    }
    const clients = this.server.store.oauthClients;
    const client = clients.get(clientId);
    if (!client) {
      return oauthError(400, 'invalid_client', 'unknown client_id (register first)');
    }
    clients.set(clientId, { ...client, last_seen_ms: this.nowMs() });
    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
      // Pre-redirect-trust failure: do NOT redirect (open-redirect
      // guard) — render the error directly.
      return oauthError(400, 'invalid_request', 'redirect_uri does not match a registered URI');
    }
    if (!codeChallenge || codeChallengeMethod !== 'S256') {
      return oauthError(
        400,
        'invalid_request',
        'PKCE required: code_challenge with code_challenge_method=S256',
      );
    }
    if (!resource || !this.resourceMatches(resource)) {
      return oauthError(
        400,
        'invalid_target',
        `resource must be the canonical MCP URI (${this.resource})`,
      );
    }

    const sid = randomToken();
    this.sessions.set(sid, {
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      client_state: clientState,
      resource,
      created_ms: this.nowMs(),
    });
    const githubUrl = this.gh
      ? this.gh.api.webAuthorizeUrl(this.githubCallbackUrl, sid)
      : undefined;
    const orcidUrl = this.orcid
      ? this.orcid.api.webAuthorizeUrl(this.orcidCallbackUrl, sid)
      : undefined;
    return {
      kind: 'html',
      status: 200,
      body: consentPage(client.client_name, hostOf(redirectUri), {
        ...(githubUrl !== undefined ? { githubUrl } : {}),
        ...(orcidUrl !== undefined ? { orcidUrl } : {}),
      }),
    };
  }

  // GitHub redirect target. Exchanges the GitHub code via the
  // existing mint tail, issues a one-time Anchorage authorization
  // code bound to the session's PKCE challenge, and 302s back to the
  // MCP client.
  async githubCallback(query: URLSearchParams): Promise<OAuthResult> {
    this.gc();
    if (!this.gh) {
      return oauthError(400, 'invalid_request', 'github authentication is not configured');
    }
    const sid = query.get('state');
    const ghCode = query.get('code');
    const ghError = query.get('error');
    if (ghError) {
      return oauthError(400, 'access_denied', `github authorization failed: ${ghError}`);
    }
    if (!sid || !ghCode) {
      return oauthError(400, 'invalid_request', 'missing state or code');
    }
    const session = this.sessions.get(sid);
    if (!session) {
      return oauthError(400, 'invalid_request', 'unknown or expired authorization session');
    }
    this.sessions.delete(sid);

    const minted = await this.gh.completeWebSignin(ghCode, this.githubCallbackUrl);

    const code = randomToken();
    this.codes.set(code, {
      secret: minted.secret,
      client_id: session.client_id,
      code_challenge: session.code_challenge,
      redirect_uri: session.redirect_uri,
      resource: session.resource,
      expires_ms: this.nowMs() + AUTH_CODE_TTL_MS,
      used: false,
    });
    this.log('oauth.authorized', {
      identity_id: minted.identity_id,
      github_login: minted.github_login,
    });

    const loc = new URL(session.redirect_uri);
    loc.searchParams.set('code', code);
    if (session.client_state !== undefined) {
      loc.searchParams.set('state', session.client_state);
    }
    return { kind: 'redirect', status: 302, location: loc.toString() };
  }

  // ORCID redirect target. Exchanges the ORCID authorization code via
  // `OrcidOAuthAuthenticator.completeWebSignin`, issues a one-time
  // PKCE-bound Anchorage authorization code, and 302s back to the MCP
  // client.
  async orcidCallback(query: URLSearchParams): Promise<OAuthResult> {
    this.gc();
    if (!this.orcid) {
      return oauthError(400, 'invalid_request', 'orcid authentication is not configured');
    }
    const sid = query.get('state');
    const orcidCode = query.get('code');
    const orcidError = query.get('error');
    if (orcidError) {
      return oauthError(400, 'access_denied', `orcid authorization failed: ${orcidError}`);
    }
    if (!sid || !orcidCode) {
      return oauthError(400, 'invalid_request', 'missing state or code');
    }
    const session = this.sessions.get(sid);
    if (!session) {
      return oauthError(400, 'invalid_request', 'unknown or expired authorization session');
    }
    this.sessions.delete(sid);

    const minted = await this.orcid.completeWebSignin(orcidCode, this.orcidCallbackUrl);

    const code = randomToken();
    this.codes.set(code, {
      secret: minted.secret,
      client_id: session.client_id,
      code_challenge: session.code_challenge,
      redirect_uri: session.redirect_uri,
      resource: session.resource,
      expires_ms: this.nowMs() + AUTH_CODE_TTL_MS,
      used: false,
    });
    this.log('oauth.authorized', {
      identity_id: minted.identity_id,
      orcid: minted.orcid,
    });

    const loc = new URL(session.redirect_uri);
    loc.searchParams.set('code', code);
    if (session.client_state !== undefined) {
      loc.searchParams.set('state', session.client_state);
    }
    return { kind: 'redirect', status: 302, location: loc.toString() };
  }

  // OAuth 2.1 token endpoint. authorization_code grant only;
  // PKCE-S256 verified; one-time code; redirect_uri + resource
  // re-checked. Returns the agent-credential bearer secret as the
  // access token.
  token(params: Record<string, string>): OAuthResult {
    this.gc();
    if (params['grant_type'] !== 'authorization_code') {
      return oauthError(400, 'unsupported_grant_type', 'only authorization_code is supported');
    }
    const code = params['code'];
    const verifier = params['code_verifier'];
    const redirectUri = params['redirect_uri'];
    const resource = params['resource'];
    if (!code || !verifier || !redirectUri) {
      return oauthError(
        400,
        'invalid_request',
        'code, code_verifier and redirect_uri are required',
      );
    }
    const rec = this.codes.get(code);
    if (!rec || rec.used || this.nowMs() > rec.expires_ms) {
      return oauthError(400, 'invalid_grant', 'authorization code is invalid, used, or expired');
    }
    // OAuth 2.1 §4.1.3: for a public client, the token endpoint must
    // verify the `client_id` the code was issued to. `client_id` is
    // required on the request for the same reason — a token request
    // that omits it cannot be checked against the code.
    const clientId = params['client_id'];
    if (!clientId || clientId !== rec.client_id) {
      return oauthError(400, 'invalid_grant', 'client_id does not match the authorization code');
    }
    if (rec.redirect_uri !== redirectUri) {
      return oauthError(400, 'invalid_grant', 'redirect_uri mismatch');
    }
    if (!resource || !this.resourceMatches(resource) || !this.resourceMatches(rec.resource)) {
      return oauthError(400, 'invalid_target', 'resource mismatch');
    }
    if (pkceS256(verifier) !== rec.code_challenge) {
      return oauthError(400, 'invalid_grant', 'PKCE verification failed');
    }
    rec.used = true;
    this.codes.delete(code);
    return {
      kind: 'json',
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      body: { access_token: rec.secret, token_type: 'Bearer' },
    };
  }

  private resourceMatches(candidate: string): boolean {
    return normalizeResource(candidate) === normalizeResource(this.resource);
  }

  private nowMs(): number {
    return Date.parse(this.server.clock.now());
  }

  // Lazy expiry — same shape as the device-flow garbage collection.
  // Sweeps pending sessions and codes on their short TTLs, and
  // persisted registered clients on the idle TTL (the unauthenticated
  // registry would otherwise grow forever).
  private gc(): void {
    const now = this.nowMs();
    for (const [k, s] of this.sessions) {
      if (now - s.created_ms > AUTH_SESSION_TTL_MS) this.sessions.delete(k);
    }
    for (const [k, c] of this.codes) {
      if (now > c.expires_ms) this.codes.delete(k);
    }
    const clients = this.server.store.oauthClients;
    const expiredClients: string[] = [];
    for (const c of clients.values()) {
      if (now - c.last_seen_ms > CLIENT_IDLE_TTL_MS) expiredClients.push(c.client_id);
    }
    for (const id of expiredClients) {
      clients.delete(id);
    }
  }
}

function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

function pkceS256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

// Redirect-URI policy for dynamic client registration. OAuth 2.0 for
// Native Apps (RFC 8252) blesses three redirect shapes, and we accept
// all three: https (claimed domains), http to a loopback address, and
// private-use URI schemes (e.g. `cursor://…`, `vscode://…`,
// `com.example.app:/cb`) for installed apps that cannot host a public
// https endpoint. The security weight is carried by mandatory PKCE plus
// the exact-match + open-redirect guard at /authorize — not by the
// scheme. The private-use branch cannot require RFC 8252's reverse-DNS
// shape (the dominant MCP clients use `cursor:`/`vscode:`-style
// schemes with no dot), so it is validated structurally — RFC 3986
// scheme grammar — plus a denylist of every scheme a browser or OS
// gives special powers to in a 302 Location (script execution, local
// file access, app-store/intent dispatch, devtools surfaces). The
// standard network schemes are excluded too: a "private-use" URI that
// claims `http:`/`ws:`/`ftp:` is either a loopback case (handled
// above) or an attempt to smuggle a web redirect past the https rule.
const DANGEROUS_REDIRECT_SCHEMES = new Set([
  'javascript:',
  'data:',
  'file:',
  'vbscript:',
  'blob:',
  'filesystem:',
  'about:',
  'chrome:',
  'chrome-extension:',
  'moz-extension:',
  'resource:',
  'intent:',
  'android-app:',
  'ms-appx:',
  'ms-appx-web:',
  'ms-browser-extension:',
  'jar:',
  'view-source:',
  'ws:',
  'wss:',
  'ftp:',
  'http:',
]);

const SCHEME_GRAMMAR = /^[a-z][a-z0-9+.-]*:$/i;

function isAllowedRedirectUri(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') {
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  }
  // Private-use URI scheme (native-app callback, RFC 8252 §7.1).
  if (!SCHEME_GRAMMAR.test(u.protocol)) return false;
  return !DANGEROUS_REDIRECT_SCHEMES.has(u.protocol.toLowerCase());
}

function hostOf(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return uri;
  }
}

// Normalize for RFC 8707 comparison: lowercase scheme+host, drop a
// single trailing slash. Spec says implementations SHOULD accept
// uppercase scheme/host for robustness.
function normalizeResource(r: string): string {
  try {
    const u = new URL(r);
    const path = u.pathname.replace(/\/$/, '');
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${path}`;
  } catch {
    return r;
  }
}

function oauthError(status: number, error: string, description: string): OAuthResult {
  return {
    kind: 'json',
    status,
    body: { error, error_description: description },
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Per-client consent interstitial (confused-deputy mitigation). No
// JavaScript: the only actions are plain links to the configured
// identity provider(s). The redirect host is shown verbatim so a
// user can spot a mismatched client.
function consentPage(
  clientName: string,
  redirectHost: string,
  providers: { githubUrl?: string; orcidUrl?: string },
): string {
  const buttons: string[] = [];
  if (providers.githubUrl !== undefined) {
    buttons.push(
      `<a class="btn" href="${escapeHtml(providers.githubUrl)}">Authorize with GitHub</a>`,
    );
  }
  if (providers.orcidUrl !== undefined) {
    buttons.push(
      `<a class="btn btn-orcid" href="${escapeHtml(providers.orcidUrl)}">Authorize with ORCID</a>`,
    );
  }

  let providerNote: string;
  if (providers.githubUrl !== undefined && providers.orcidUrl !== undefined) {
    providerNote =
      'Choose an identity provider below. Anchorage uses your GitHub or ORCID account only to establish your identity and attestation level; it never gains access to your repositories or modifies your ORCID record.';
  } else if (providers.orcidUrl !== undefined) {
    providerNote =
      'You will sign in with ORCID. Anchorage uses your ORCID iD only to establish your identity and attestation level; it requests read-only authentication scope.';
  } else {
    providerNote =
      'You will sign in with GitHub. Anchorage uses your GitHub account only to establish your identity and attestation level; it never gains access to your repositories.';
  }

  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Authorize — Anchorage</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{font-family:system-ui,-apple-system,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1.5rem;line-height:1.5;color:#111}
.box{border:1px solid #ddd;border-radius:8px;padding:1.5rem}
.client{font-weight:600}
.host{font-family:ui-monospace,monospace;background:#f4f4f4;padding:.1rem .35rem;border-radius:4px}
.actions{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:1.25rem}
a.btn{display:inline-block;background:#1f6feb;color:#fff;text-decoration:none;padding:.6rem 1.1rem;border-radius:6px;font-weight:600}
a.btn-orcid{background:#5c8d2f}
small{color:#666;display:block;margin-top:1rem}
</style></head>
<body>
<h1>Authorize an MCP client</h1>
<div class="box">
<p><span class="client">${escapeHtml(clientName)}</span> is requesting authorization to act for your
Anchorage identity. After you authorize, results will be returned to
<span class="host">${escapeHtml(redirectHost)}</span>.</p>
<p>${providerNote}</p>
<div class="actions">${buttons.join('\n')}</div>
<small>If you did not initiate this from an MCP client, close this page.</small>
</div>
</body></html>`;
}
