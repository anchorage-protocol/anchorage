import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeGithubApi, GithubOAuthAuthenticator } from './auth-github.js';
import { FakeOrcidApi, OrcidOAuthAuthenticator } from './auth-orcid.js';
import { FakeClock } from './clock.js';
import { SeededIdGen } from './id-gen.js';
import { OAuthProvider, type OAuthResult } from './oauth.js';
import { Server } from './server.js';
import { SqliteStore } from './sqlite-store.js';
import { FakeVerifier } from './verifier.js';

// MCP-spec OAuth 2.1 AS (PRD §MCP authorization). Coverage pins:
//   1. RFC 9728 / RFC 8414 metadata shapes — PKCE advertisement is
//      load-bearing (clients refuse a server without it).
//   2. RFC 7591 dynamic client registration: redirect-uri policy.
//   3. /authorize validation: client, redirect_uri, PKCE, resource.
//   4. Full bridge register → authorize → github callback → token,
//      and the issued access token authenticates at the same seam
//      every other authenticator uses (sim≡prod invariant).
//   5. Token failure modes: PKCE mismatch, replay, expiry,
//      redirect_uri / resource mismatch, wrong grant.

const BASE = 'https://mcp.anchorage.test';

function setup(clock = new FakeClock('2026-05-14T00:00:00.000Z', 0)) {
  const server = new Server({
    clock,
    idGen: new SeededIdGen('oauth'),
    verifier: new FakeVerifier(),
  });
  const gh = new GithubOAuthAuthenticator({ server, githubApi: new FakeGithubApi() });
  const oauth = new OAuthProvider({ gh, baseUrl: BASE });
  return { server, gh, oauth, clock };
}

// PKCE S256 helper (RFC 7636).
function pkce(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function jsonBody(r: OAuthResult): Record<string, unknown> {
  if (r.kind !== 'json') throw new Error(`expected json result, got ${r.kind}`);
  return r.body as Record<string, unknown>;
}

function registerClient(oauth: OAuthProvider, redirect = 'https://client.test/callback'): string {
  const r = oauth.register({ redirect_uris: [redirect], client_name: 'Test MCP Client' });
  expect(r.status).toBe(201);
  return jsonBody(r)['client_id'] as string;
}

// Drive register → authorize → extract the AS session id GitHub
// would echo back as `state` → callback → returns the 302 to the
// client with the one-time code.
async function authorizeThroughGithub(
  oauth: OAuthProvider,
  clientId: string,
  redirect: string,
  challenge: string,
  resource = `${BASE}/mcp`,
): Promise<{ code: string; state: string | null }> {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource,
    state: 'client-xyz',
  });
  const page = oauth.authorize(q);
  if (page.kind !== 'html') throw new Error(`expected consent html, got ${page.kind}`);
  const ghUrl = /href="([^"]*github\.test[^"]*)"/.exec(page.body)?.[1];
  if (!ghUrl) throw new Error('consent page missing github authorize link');
  const sid = new URL(ghUrl.replace(/&amp;/g, '&')).searchParams.get('state');
  expect(sid).toBeTruthy();
  const cb = await oauth.githubCallback(
    new URLSearchParams({ state: sid as string, code: 'gh_web_code_test' }),
  );
  if (cb.kind !== 'redirect') throw new Error(`expected redirect, got ${cb.kind}`);
  const loc = new URL(cb.location);
  return { code: loc.searchParams.get('code') as string, state: loc.searchParams.get('state') };
}

describe('OAuthProvider — discovery metadata', () => {
  it('serves RFC 9728 protected-resource metadata pointing at the co-hosted AS', () => {
    const { oauth } = setup();
    const m = jsonBody(oauth.protectedResourceMetadata());
    expect(m['resource']).toBe(`${BASE}/mcp`);
    expect(m['authorization_servers']).toEqual([BASE]);
  });

  it('advertises PKCE S256 in RFC 8414 metadata (clients refuse otherwise)', () => {
    const { oauth } = setup();
    const m = jsonBody(oauth.authorizationServerMetadata());
    expect(m['code_challenge_methods_supported']).toEqual(['S256']);
    expect(m['authorization_endpoint']).toBe(`${BASE}/authorize`);
    expect(m['token_endpoint']).toBe(`${BASE}/token`);
    expect(m['registration_endpoint']).toBe(`${BASE}/register`);
    expect(m['token_endpoint_auth_methods_supported']).toEqual(['none']);
  });

  it('emits a WWW-Authenticate value pointing at the resource metadata', () => {
    const { oauth } = setup();
    expect(oauth.wwwAuthenticate()).toBe(
      `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`,
    );
  });
});

describe('OAuthProvider — dynamic client registration', () => {
  it('registers a public client with https or loopback redirect URIs', () => {
    const { oauth } = setup();
    const r = oauth.register({
      redirect_uris: ['https://client.test/cb', 'http://127.0.0.1:33418/cb'],
      client_name: 'Claude Code',
    });
    expect(r.status).toBe(201);
    const b = jsonBody(r);
    expect(typeof b['client_id']).toBe('string');
    expect(b['token_endpoint_auth_method']).toBe('none');
  });

  it('registers a native-app client with a private-use scheme redirect URI', () => {
    // RFC 8252 §7.1: installed apps may use a private-use URI scheme.
    // Cursor registers both a loopback URI and a `cursor://` callback in
    // one batch; the all-or-nothing policy must accept the batch.
    const { oauth } = setup();
    const r = oauth.register({
      redirect_uris: [
        'http://127.0.0.1:54321/callback',
        'cursor://anysphere.cursor-mcp/oauth/callback',
      ],
      client_name: 'Cursor',
    });
    expect(r.status).toBe(201);
    expect(jsonBody(r)['redirect_uris']).toEqual([
      'http://127.0.0.1:54321/callback',
      'cursor://anysphere.cursor-mcp/oauth/callback',
    ]);
  });

  it('rejects missing, non-loopback http, or browser-dangerous redirect URIs', () => {
    const { oauth } = setup();
    expect(oauth.register({}).status).toBe(400);
    expect(oauth.register({ redirect_uris: [] }).status).toBe(400);
    expect(oauth.register({ redirect_uris: ['http://evil.test/cb'] }).status).toBe(400);
    expect(oauth.register({ redirect_uris: ['javascript:alert(1)'] }).status).toBe(400);
    expect(oauth.register({ redirect_uris: ['file:///etc/passwd'] }).status).toBe(400);
    // All-or-nothing: one bad URI rejects the whole batch.
    expect(
      oauth.register({ redirect_uris: ['cursor://app/cb', 'http://evil.test/cb'] }).status,
    ).toBe(400);
    // Schemes a browser or OS gives special powers to in a 302
    // Location — the denylist beyond the original four.
    for (const uri of [
      'blob:https://evil.test/x',
      'filesystem:https://evil.test/x',
      'about:blank',
      'chrome://settings',
      'intent://scan/#Intent;end',
      'view-source:https://evil.test',
      'ws://evil.test/cb',
      'ftp://evil.test/cb',
    ]) {
      expect(oauth.register({ redirect_uris: [uri] }).status, uri).toBe(400);
    }
    // Oversized batches refuse too (registry-flooding hygiene).
    expect(
      oauth.register({
        redirect_uris: Array.from({ length: 11 }, (_, i) => `https://client.test/cb${i}`),
      }).status,
    ).toBe(400);
  });

  it('sweeps idle registrations and evicts oldest at the cap (unbounded-registry guard)', () => {
    // The unauthenticated RFC 7591 endpoint must not be a heap-growth
    // primitive: clients idle past the TTL are gc-swept, and the
    // registry caps with LRU eviction (an evicted legitimate client
    // re-registers transparently on its next connect).
    const clock = new FakeClock('2026-05-14T00:00:00.000Z', 0);
    const { oauth } = setup(clock);
    const oldClient = registerClient(oauth, 'https://old.test/cb');
    // 31 days later the idle registration is swept on the next gc-ing
    // call; /authorize then refuses the stale client_id.
    clock.advance(31 * 24 * 60 * 60 * 1000);
    registerClient(oauth, 'https://fresh.test/cb');
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: oldClient,
      redirect_uri: 'https://old.test/cb',
      code_challenge: pkce('v'),
      code_challenge_method: 'S256',
      resource: `${BASE}/mcp`,
    });
    const r = oauth.authorize(q);
    expect(r.status).toBe(400);
    expect(jsonBody(r)['error']).toBe('invalid_client');
  });
});

describe('OAuthProvider — authorize validation', () => {
  const base = (clientId: string) =>
    new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: 'https://client.test/callback',
      code_challenge: pkce('v'.repeat(64)),
      code_challenge_method: 'S256',
      resource: `${BASE}/mcp`,
    });

  it('renders the per-client consent page on a valid request', () => {
    const { oauth } = setup();
    const id = registerClient(oauth);
    const r = oauth.authorize(base(id));
    expect(r.kind).toBe('html');
    if (r.kind === 'html') {
      expect(r.body).toContain('Test MCP Client');
      expect(r.body).toContain('client.test');
      expect(r.body).toContain('github.test/login/oauth/authorize');
    }
  });

  it('rejects unknown client_id', () => {
    const { oauth } = setup();
    const r = oauth.authorize(base('anc_client_nope'));
    expect(jsonBody(r)['error']).toBe('invalid_client');
  });

  it('rejects a redirect_uri that does not match registration', () => {
    const { oauth } = setup();
    const id = registerClient(oauth);
    const q = base(id);
    q.set('redirect_uri', 'https://client.test/evil');
    expect(jsonBody(oauth.authorize(q))['error']).toBe('invalid_request');
  });

  it('requires PKCE S256', () => {
    const { oauth } = setup();
    const id = registerClient(oauth);
    const q = base(id);
    q.delete('code_challenge');
    expect(jsonBody(oauth.authorize(q))['error']).toBe('invalid_request');
    const q2 = base(id);
    q2.set('code_challenge_method', 'plain');
    expect(jsonBody(oauth.authorize(q2))['error']).toBe('invalid_request');
  });

  it('requires the resource to be the canonical MCP URI', () => {
    const { oauth } = setup();
    const id = registerClient(oauth);
    const q = base(id);
    q.set('resource', 'https://elsewhere.test/mcp');
    expect(jsonBody(oauth.authorize(q))['error']).toBe('invalid_target');
    const q2 = base(id);
    q2.delete('resource');
    expect(jsonBody(oauth.authorize(q2))['error']).toBe('invalid_target');
  });

  it('accepts the canonical resource with a trailing slash (RFC 8707 normalization)', () => {
    const { oauth } = setup();
    const id = registerClient(oauth);
    const q = base(id);
    q.set('resource', `${BASE}/mcp/`);
    expect(oauth.authorize(q).kind).toBe('html');
  });
});

describe('OAuthProvider — full bridge and token exchange', () => {
  it('issues an access token that authenticates at the Authenticator seam', async () => {
    const { server, oauth } = setup();
    const redirect = 'https://client.test/callback';
    const verifier = 'verifier-'.repeat(8);
    const id = registerClient(oauth, redirect);
    const { code, state } = await authorizeThroughGithub(oauth, id, redirect, pkce(verifier));
    expect(state).toBe('client-xyz');

    const tok = oauth.token({
      grant_type: 'authorization_code',
      client_id: id,
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: `${BASE}/mcp`,
    });
    expect(tok.status).toBe(200);
    const accessToken = jsonBody(tok)['access_token'] as string;
    expect(jsonBody(tok)['token_type']).toBe('Bearer');

    // The issued token is the agent-credential bearer secret: it
    // resolves through the same seam every authenticator uses.
    const caller = server.authenticator.authenticate(accessToken);
    expect(caller.identity_id).toBeTruthy();
    expect(caller.agent_credential_id).toBeTruthy();
  });

  it('reuses one identity across two signins by the same GitHub account', async () => {
    const { server, oauth } = setup();
    const redirect = 'https://client.test/callback';
    const id = registerClient(oauth, redirect);
    const v1 = 'a'.repeat(50);
    const t1 = await authorizeThroughGithub(oauth, id, redirect, pkce(v1));
    const tok1 = oauth.token({
      grant_type: 'authorization_code',
      client_id: id,
      code: t1.code,
      code_verifier: v1,
      redirect_uri: redirect,
      resource: `${BASE}/mcp`,
    });
    const v2 = 'b'.repeat(50);
    const t2 = await authorizeThroughGithub(oauth, id, redirect, pkce(v2));
    const tok2 = oauth.token({
      grant_type: 'authorization_code',
      client_id: id,
      code: t2.code,
      code_verifier: v2,
      redirect_uri: redirect,
      resource: `${BASE}/mcp`,
    });
    const c1 = server.authenticator.authenticate(jsonBody(tok1)['access_token'] as string);
    const c2 = server.authenticator.authenticate(jsonBody(tok2)['access_token'] as string);
    expect(c1.identity_id).toBe(c2.identity_id);
    // Distinct agent credentials so multiple clients don't share a token.
    expect(c1.agent_credential_id).not.toBe(c2.agent_credential_id);
  });
});

describe('OAuthProvider — token failure modes', () => {
  async function freshCode() {
    const ctx = setup();
    const redirect = 'https://client.test/callback';
    const verifier = 'verifier'.repeat(9);
    const id = registerClient(ctx.oauth, redirect);
    const { code } = await authorizeThroughGithub(ctx.oauth, id, redirect, pkce(verifier));
    return { ...ctx, redirect, verifier, code, clientId: id };
  }

  it('rejects a mismatched PKCE verifier', async () => {
    const { oauth, redirect, code, clientId } = await freshCode();
    const r = oauth.token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: 'wrong-verifier',
      redirect_uri: redirect,
      resource: `${BASE}/mcp`,
    });
    expect(jsonBody(r)['error']).toBe('invalid_grant');
  });

  it('rejects a replayed authorization code', async () => {
    const { oauth, redirect, verifier, code, clientId } = await freshCode();
    const ok = oauth.token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: `${BASE}/mcp`,
    });
    expect(ok.status).toBe(200);
    const replay = oauth.token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: `${BASE}/mcp`,
    });
    expect(jsonBody(replay)['error']).toBe('invalid_grant');
  });

  it('rejects an expired authorization code', async () => {
    const clock = new FakeClock('2026-05-14T00:00:00.000Z', 0);
    const ctx = setup(clock);
    const redirect = 'https://client.test/callback';
    const verifier = 'x'.repeat(64);
    const id = registerClient(ctx.oauth, redirect);
    const { code } = await authorizeThroughGithub(ctx.oauth, id, redirect, pkce(verifier));
    clock.advance(120_000); // > 60s code TTL
    const r = ctx.oauth.token({
      grant_type: 'authorization_code',
      client_id: id,
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: `${BASE}/mcp`,
    });
    expect(jsonBody(r)['error']).toBe('invalid_grant');
  });

  it('rejects a token request whose client_id is absent or belongs to another client', async () => {
    // OAuth 2.1 §4.1.3: a public client's token request must carry the
    // client_id, and it must be the one the code was issued to. PKCE
    // already blocks a stolen code, so this is defence in depth — but
    // without it a second registered client could redeem a code issued
    // to the first, and the metadata advertises a grant we would not
    // actually be enforcing.
    const { oauth, redirect, verifier, code, clientId } = await freshCode();
    const other = registerClient(oauth, redirect);
    expect(other).not.toBe(clientId);

    const omitted = oauth.token({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: `${BASE}/mcp`,
    });
    expect(jsonBody(omitted)['error']).toBe('invalid_grant');

    const wrong = oauth.token({
      grant_type: 'authorization_code',
      client_id: other,
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: `${BASE}/mcp`,
    });
    expect(jsonBody(wrong)['error']).toBe('invalid_grant');

    // Neither refusal consumed the code: the legitimate client still
    // redeems it. A failed check must not become a denial-of-service on
    // the client the code actually belongs to.
    const ok = oauth.token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: `${BASE}/mcp`,
    });
    expect(ok.status).toBe(200);
    expect(jsonBody(ok)['access_token']).toBeTruthy();
  });

  it('rejects redirect_uri / resource mismatch and wrong grant_type', async () => {
    const { oauth, redirect, verifier, code, clientId } = await freshCode();
    expect(
      jsonBody(
        oauth.token({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          code_verifier: verifier,
          redirect_uri: 'https://client.test/other',
          resource: `${BASE}/mcp`,
        }),
      )['error'],
    ).toBe('invalid_grant');
    expect(
      jsonBody(
        oauth.token({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          code_verifier: verifier,
          redirect_uri: redirect,
          resource: 'https://elsewhere.test/mcp',
        }),
      )['error'],
    ).toBe('invalid_target');
    expect(
      jsonBody(
        oauth.token({
          grant_type: 'client_credentials',
          client_id: clientId,
          code,
          code_verifier: verifier,
          redirect_uri: redirect,
          resource: `${BASE}/mcp`,
        }),
      )['error'],
    ).toBe('unsupported_grant_type');
  });
});

describe('OAuthProvider — github callback failure modes', () => {
  it('rejects an unknown authorization session', async () => {
    const { oauth } = setup();
    const r = await oauth.githubCallback(
      new URLSearchParams({ state: 'never-issued', code: 'gh_web_code_test' }),
    );
    expect(jsonBody(r)['error']).toBe('invalid_request');
  });

  it('surfaces a GitHub-side error', async () => {
    const { oauth } = setup();
    const r = await oauth.githubCallback(new URLSearchParams({ error: 'access_denied' }));
    expect(jsonBody(r)['error']).toBe('access_denied');
  });

  it('rejects orcidCallback when ORCID is not configured', async () => {
    const { oauth } = setup();
    const r = await oauth.orcidCallback(
      new URLSearchParams({ state: 'any', code: 'orcid_web_code_test' }),
    );
    expect(r.status).toBe(400);
    expect(jsonBody(r)['error']).toBe('invalid_request');
  });
});

describe('OAuthProvider — constructor validation', () => {
  it('refuses when neither gh nor orcid authenticator is provided', () => {
    expect(() => new OAuthProvider({ baseUrl: BASE })).toThrow(/at least one authenticator/);
  });
});

describe('OAuthProvider — persisted dynamic client registrations', () => {
  it('persists registered clients in MemoryStore across a brand-new OAuthProvider instance', () => {
    const clock = new FakeClock('2026-05-14T00:00:00.000Z', 0);
    const { server, gh, oauth } = setup(clock);
    const clientId = registerClient(oauth, 'https://client.test/callback');
    expect(server.store.oauthClients.get(clientId)?.client_id).toBe(clientId);

    // Simulate process restart against the same Store.
    const restarted = new OAuthProvider({ gh, baseUrl: BASE });
    const authz = restarted.authorize(
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://client.test/callback',
        code_challenge: pkce('v'.repeat(64)),
        code_challenge_method: 'S256',
        resource: `${BASE}/mcp`,
      }),
    );
    expect(authz.kind).toBe('html');
  });

  it('persists registered clients and updated last_seen_ms across SqliteStore reopen', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'anchorage-oauth-'));
    const dbPath = join(tmp, 'oauth.db');
    try {
      const t0 = new FakeClock('2026-05-14T00:00:00.000Z', 0);
      const store1 = new SqliteStore({ path: dbPath });
      let clientId: string;
      let initialLastSeen: number;
      try {
        const server1 = new Server({
          store: store1,
          clock: t0,
          idGen: new SeededIdGen('oauth-sqlite-1'),
          verifier: new FakeVerifier(),
        });
        const gh1 = new GithubOAuthAuthenticator({
          server: server1,
          githubApi: new FakeGithubApi(),
        });
        const oauth1 = new OAuthProvider({ gh: gh1, baseUrl: BASE });
        clientId = registerClient(oauth1, 'https://client.test/callback');
        initialLastSeen = store1.oauthClients.get(clientId)?.last_seen_ms ?? 0;

        // Touch the client 20 days later via /authorize — must persist updated last_seen_ms.
        t0.advance(20 * 24 * 60 * 60 * 1000);
        const touched = oauth1.authorize(
          new URLSearchParams({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: 'https://client.test/callback',
            code_challenge: pkce('v'.repeat(64)),
            code_challenge_method: 'S256',
            resource: `${BASE}/mcp`,
          }),
        );
        expect(touched.kind).toBe('html');
      } finally {
        store1.close();
      }

      // Reopen 15 days after the touch (35 days after initial registration,
      // but only 15 days since last_seen_ms): persisted touch keeps it alive.
      const t2 = new FakeClock('2026-06-18T00:00:00.000Z', 0);
      const store2 = new SqliteStore({ path: dbPath });
      try {
        const persisted = store2.oauthClients.get(clientId);
        expect(persisted).toBeDefined();
        expect(persisted?.last_seen_ms).toBeGreaterThan(initialLastSeen);

        const server2 = new Server({
          store: store2,
          clock: t2,
          idGen: new SeededIdGen('oauth-sqlite-2'),
          verifier: new FakeVerifier(),
        });
        const gh2 = new GithubOAuthAuthenticator({
          server: server2,
          githubApi: new FakeGithubApi(),
        });
        const oauth2 = new OAuthProvider({ gh: gh2, baseUrl: BASE });
        const authz = oauth2.authorize(
          new URLSearchParams({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: 'https://client.test/callback',
            code_challenge: pkce('v'.repeat(64)),
            code_challenge_method: 'S256',
            resource: `${BASE}/mcp`,
          }),
        );
        expect(authz.kind).toBe('html');
      } finally {
        store2.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('OAuthProvider — multi-IdP (GitHub + ORCID)', () => {
  function setupDual() {
    const clock = new FakeClock('2026-05-14T00:00:00.000Z', 0);
    const server = new Server({
      clock,
      idGen: new SeededIdGen('oauth-dual'),
      verifier: new FakeVerifier(),
    });
    const gh = new GithubOAuthAuthenticator({ server, githubApi: new FakeGithubApi() });
    const orcid = new OrcidOAuthAuthenticator({ server, orcidApi: new FakeOrcidApi() });
    server.setAuthenticator(gh);
    const logs: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const oauth = new OAuthProvider({
      gh,
      orcid,
      baseUrl: BASE,
      log: (message, fields) => logs.push(fields !== undefined ? { message, fields } : { message }),
    });
    return { server, gh, orcid, oauth, logs };
  }

  it('shows both GitHub and ORCID links on the consent page when both are wired', () => {
    const { oauth } = setupDual();
    const id = registerClient(oauth);
    const page = oauth.authorize(
      new URLSearchParams({
        response_type: 'code',
        client_id: id,
        redirect_uri: 'https://client.test/callback',
        code_challenge: pkce('v'.repeat(64)),
        code_challenge_method: 'S256',
        resource: `${BASE}/mcp`,
      }),
    );
    expect(page.kind).toBe('html');
    if (page.kind === 'html') {
      expect(page.body).toContain('Authorize with GitHub');
      expect(page.body).toContain('Authorize with ORCID');
      expect(page.body).toContain('github.test/login/oauth/authorize');
      expect(page.body).toContain('orcid.test/oauth/authorize');
      expect(page.body).not.toContain('<script');
    }
  });

  it('completes a full ORCID authorize → callback → token PKCE round-trip', async () => {
    const { server, oauth, logs } = setupDual();
    const redirect = 'https://client.test/callback';
    const verifier = 'orcid-verifier-'.repeat(4);
    const clientId = registerClient(oauth, redirect);

    const page = oauth.authorize(
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirect,
        code_challenge: pkce(verifier),
        code_challenge_method: 'S256',
        resource: `${BASE}/mcp`,
        state: 'orcid-state',
      }),
    );
    if (page.kind !== 'html') throw new Error(`expected html, got ${page.kind}`);
    const orcidUrl = /href="([^"]*orcid\.test[^"]*)"/.exec(page.body)?.[1];
    expect(orcidUrl).toBeTruthy();
    const sid = new URL((orcidUrl as string).replace(/&amp;/g, '&')).searchParams.get('state');
    expect(sid).toBeTruthy();

    const cb = await oauth.orcidCallback(
      new URLSearchParams({ state: sid as string, code: 'orcid_web_code_test' }),
    );
    expect(cb.kind).toBe('redirect');
    if (cb.kind !== 'redirect') throw new Error('expected redirect');
    const loc = new URL(cb.location);
    expect(loc.searchParams.get('state')).toBe('orcid-state');
    const code = loc.searchParams.get('code') as string;
    expect(code).toBeTruthy();

    const tok = oauth.token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: `${BASE}/mcp`,
    });
    expect(tok.status).toBe(200);
    const accessToken = jsonBody(tok)['access_token'] as string;
    expect(accessToken).toBeTruthy();

    // Bearer token minted by ORCID resolves through the server's active authenticator.
    const caller = server.authenticator.authenticate(accessToken);
    const identity = server.store.identities.get(caller.identity_id);
    expect(identity?.identity_provider).toBe('orcid');
    expect(identity?.identity_provider_subject).toBe('0000-0002-1825-0097');
    expect(
      logs.some(
        (l) =>
          l.message === 'oauth.authorized' &&
          l.fields?.['identity_id'] === caller.identity_id &&
          l.fields?.['orcid'] === '0000-0002-1825-0097',
      ),
    ).toBe(true);
  });

  it('works in ORCID-only mode and refuses githubCallback cleanly', async () => {
    const server = new Server({
      clock: new FakeClock('2026-05-14T00:00:00.000Z', 0),
      idGen: new SeededIdGen('oauth-orcid-only'),
      verifier: new FakeVerifier(),
    });
    const orcid = new OrcidOAuthAuthenticator({ server, orcidApi: new FakeOrcidApi() });
    server.setAuthenticator(orcid);
    const oauth = new OAuthProvider({ orcid, baseUrl: BASE });

    const clientId = registerClient(oauth);
    const page = oauth.authorize(
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://client.test/callback',
        code_challenge: pkce('v'.repeat(64)),
        code_challenge_method: 'S256',
        resource: `${BASE}/mcp`,
      }),
    );
    expect(page.kind).toBe('html');
    if (page.kind === 'html') {
      expect(page.body).toContain('Authorize with ORCID');
      expect(page.body).not.toContain('Authorize with GitHub');
    }

    const ghCb = await oauth.githubCallback(
      new URLSearchParams({ state: 'any', code: 'gh_web_code_test' }),
    );
    expect(ghCb.status).toBe(400);
    expect(jsonBody(ghCb)['error']).toBe('invalid_request');
  });

  it('handles ORCID callback error and unknown session failure modes', async () => {
    const { oauth } = setupDual();
    const errRes = await oauth.orcidCallback(new URLSearchParams({ error: 'access_denied' }));
    expect(errRes.status).toBe(400);
    expect(jsonBody(errRes)['error']).toBe('access_denied');

    const unknownRes = await oauth.orcidCallback(
      new URLSearchParams({ state: 'nope', code: 'orcid_web_code_test' }),
    );
    expect(unknownRes.status).toBe(400);
    expect(jsonBody(unknownRes)['error']).toBe('invalid_request');
  });
});
