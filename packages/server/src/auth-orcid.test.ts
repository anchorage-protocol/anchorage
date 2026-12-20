import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { FakeGithubApi, GithubOAuthAuthenticator } from './auth-github.js';
import {
  computeOrcidAttestationLevel,
  FakeOrcidApi,
  OrcidApiHttp,
  OrcidOAuthAuthenticator,
} from './auth-orcid.js';
import { FakeClock } from './clock.js';
import { ServerError } from './errors.js';
import { SeededIdGen } from './id-gen.js';
import { buildMcpServer } from './mcp.js';
import { Server } from './server.js';
import { FakeVerifier } from './verifier.js';

function freshServer(): Server {
  return new Server({
    clock: new FakeClock('2026-05-14T00:00:00.000Z', 1000),
    idGen: new SeededIdGen('orcid'),
    verifier: new FakeVerifier(),
  });
}

describe('computeOrcidAttestationLevel', () => {
  it('returns 2 when the ORCID record has a verified email', () => {
    expect(
      computeOrcidAttestationLevel({
        orcid: '0000-0002-1825-0097',
        verified_emails: 1,
        has_employment_or_education: false,
      }),
    ).toBe(2);
  });

  it('returns 2 when the ORCID record has an institutional affiliation without a public email', () => {
    expect(
      computeOrcidAttestationLevel({
        orcid: '0000-0002-1825-0097',
        verified_emails: 0,
        has_employment_or_education: true,
      }),
    ).toBe(2);
  });

  it('returns 2 when both verified email and affiliation are present', () => {
    expect(
      computeOrcidAttestationLevel({
        orcid: '0000-0002-1825-0097',
        verified_emails: 2,
        has_employment_or_education: true,
      }),
    ).toBe(2);
  });

  it('returns 1 for a bare ORCID record with neither verified email nor affiliation', () => {
    expect(computeOrcidAttestationLevel({ orcid: '0000-0002-1825-0097' })).toBe(1);
    expect(
      computeOrcidAttestationLevel({
        orcid: '0000-0002-1825-0097',
        verified_emails: 0,
        has_employment_or_education: false,
      }),
    ).toBe(1);
  });
});

describe('OrcidApiHttp', () => {
  it('builds production and sandbox authorize URLs with required OAuth params', () => {
    const prod = new OrcidApiHttp({ client_id: 'APP-PROD' });
    const prodUrl = new URL(
      prod.webAuthorizeUrl('https://mcp.anchorage.science/auth/orcid/callback', 'state-123'),
    );
    expect(prodUrl.origin).toBe('https://orcid.org');
    expect(prodUrl.pathname).toBe('/oauth/authorize');
    expect(prodUrl.searchParams.get('client_id')).toBe('APP-PROD');
    expect(prodUrl.searchParams.get('response_type')).toBe('code');
    expect(prodUrl.searchParams.get('scope')).toBe('/authenticate');
    expect(prodUrl.searchParams.get('redirect_uri')).toBe(
      'https://mcp.anchorage.science/auth/orcid/callback',
    );
    expect(prodUrl.searchParams.get('state')).toBe('state-123');

    const sandbox = new OrcidApiHttp({ client_id: 'APP-SAND', sandbox: true });
    const sandboxUrl = new URL(
      sandbox.webAuthorizeUrl('https://mcp.anchorage.science/auth/orcid/callback', 'state-456'),
    );
    expect(sandboxUrl.origin).toBe('https://sandbox.orcid.org');
    expect(sandboxUrl.pathname).toBe('/oauth/authorize');
    expect(sandboxUrl.searchParams.get('client_id')).toBe('APP-SAND');
    expect(sandboxUrl.searchParams.get('scope')).toBe('/authenticate');
  });

  it('exchanges an authorization code for access_token, validated orcid, and optional name', async () => {
    const calls: Array<{
      url: string;
      method?: string;
      body?: string;
      headers?: Record<string, string>;
    }> = [];
    const api = new OrcidApiHttp({
      client_id: 'APP-1',
      client_secret: 'sec-1',
      sandbox: true,
      fetch: async (url, init) => {
        calls.push({
          url,
          ...(init?.method !== undefined ? { method: init.method } : {}),
          ...(init?.body !== undefined ? { body: init.body } : {}),
          ...(init?.headers !== undefined ? { headers: init.headers } : {}),
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: 'tok-xyz',
            orcid: '0000-0001-5109-370X',
            name: '  Ada Lovelace  ',
          }),
        };
      },
    });

    const result = await api.exchangeWebCode('code-1', 'https://mcp.anchorage.science/cb');
    expect(result).toEqual({
      access_token: 'tok-xyz',
      orcid: '0000-0001-5109-370X',
      name: 'Ada Lovelace',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://sandbox.orcid.org/oauth/token');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers?.['Accept']).toBe('application/json');
    const body = new URLSearchParams(calls[0]!.body);
    expect(body.get('client_id')).toBe('APP-1');
    expect(body.get('client_secret')).toBe('sec-1');
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('code-1');
    expect(body.get('redirect_uri')).toBe('https://mcp.anchorage.science/cb');
  });

  it('refuses exchangeWebCode when client_secret is missing, code is rejected, or orcid is malformed', async () => {
    const noSecret = new OrcidApiHttp({ client_id: 'APP-1' });
    await expect(
      noSecret.exchangeWebCode('code-1', 'https://mcp.anchorage.science/cb'),
    ).rejects.toMatchObject({ code: 'invalid_state' });

    const invalidGrant = new OrcidApiHttp({
      client_id: 'APP-1',
      client_secret: 'sec-1',
      fetch: async () => ({
        ok: false,
        status: 400,
        json: async () => ({ error: 'invalid_grant', error_description: 'code expired' }),
      }),
    });
    await expect(
      invalidGrant.exchangeWebCode('bad-code', 'https://mcp.anchorage.science/cb'),
    ).rejects.toMatchObject({ code: 'unauthorized' });

    const serverError = new OrcidApiHttp({
      client_id: 'APP-1',
      client_secret: 'sec-1',
      fetch: async () => ({
        ok: false,
        status: 503,
        json: async () => ({}),
      }),
    });
    await expect(
      serverError.exchangeWebCode('code-1', 'https://mcp.anchorage.science/cb'),
    ).rejects.toMatchObject({ code: 'invalid_state' });

    const badOrcid = new OrcidApiHttp({
      client_id: 'APP-1',
      client_secret: 'sec-1',
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-xyz', orcid: 'not-an-orcid' }),
      }),
    });
    await expect(
      badOrcid.exchangeWebCode('code-1', 'https://mcp.anchorage.science/cb'),
    ).rejects.toMatchObject({ code: 'invalid_state' });
  });

  it('parses credit-name, given+family fallback, verified emails, and affiliations from v3.0 record', async () => {
    const seenUrls: string[] = [];
    const seenAuth: string[] = [];
    const api = new OrcidApiHttp({
      client_id: 'APP-1',
      client_secret: 'sec-1',
      fetch: async (url, init) => {
        seenUrls.push(url);
        seenAuth.push(init?.headers?.['Authorization'] ?? '');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            person: {
              name: {
                'credit-name': { value: 'Dr. Rosalind Franklin' },
                'given-names': { value: 'Rosalind' },
                'family-name': { value: 'Franklin' },
              },
              emails: {
                email: [
                  { email: 'r@example.edu', verified: true },
                  { email: 'unverified@example.com', verified: false },
                  { email: 'r2@example.org', verified: true },
                ],
              },
            },
            'activities-summary': {
              employments: { 'affiliation-group': [{ summaries: [{}] }] },
              educations: { 'affiliation-group': [] },
            },
          }),
        };
      },
    });

    const profile = await api.getProfile('0000-0002-1825-0097', 'tok-abc');
    expect(seenUrls).toEqual(['https://pub.orcid.org/v3.0/0000-0002-1825-0097/record']);
    expect(seenAuth).toEqual(['Bearer tok-abc']);
    expect(profile).toEqual({
      orcid: '0000-0002-1825-0097',
      name: 'Dr. Rosalind Franklin',
      verified_emails: 2,
      has_employment_or_education: true,
    });

    // Given + family fallback when credit-name is null, plus education-only affiliation on sandbox.
    const fallbackApi = new OrcidApiHttp({
      client_id: 'APP-1',
      client_secret: 'sec-1',
      sandbox: true,
      fetch: async (url) => {
        expect(url).toBe('https://pub.sandbox.orcid.org/v3.0/0000-0002-1825-0097/record');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            person: {
              name: {
                'credit-name': null,
                'given-names': { value: 'Barbara' },
                'family-name': { value: 'McClintock' },
              },
              emails: { email: [] },
            },
            'activities-summary': {
              employments: { 'affiliation-group': [] },
              educations: { 'affiliation-group': [{}] },
            },
          }),
        };
      },
    });
    const fallbackProfile = await fallbackApi.getProfile('0000-0002-1825-0097', 'tok-abc');
    expect(fallbackProfile).toEqual({
      orcid: '0000-0002-1825-0097',
      name: 'Barbara McClintock',
      verified_emails: 0,
      has_employment_or_education: true,
    });
  });

  it('handles record fetch errors predictably: 401 unauthorized, 403 basic fallback, 5xx invalid_state', async () => {
    const api401 = new OrcidApiHttp({
      client_id: 'APP-1',
      fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }),
    });
    await expect(api401.getProfile('0000-0002-1825-0097', 'bad')).rejects.toMatchObject({
      code: 'unauthorized',
    });

    const api403 = new OrcidApiHttp({
      client_id: 'APP-1',
      fetch: async () => ({ ok: false, status: 403, json: async () => ({}) }),
    });
    await expect(api403.getProfile('0000-0002-1825-0097', 'tok')).resolves.toEqual({
      orcid: '0000-0002-1825-0097',
    });

    const api502 = new OrcidApiHttp({
      client_id: 'APP-1',
      fetch: async () => ({ ok: false, status: 502, json: async () => ({}) }),
    });
    await expect(api502.getProfile('0000-0002-1825-0097', 'tok')).rejects.toMatchObject({
      code: 'invalid_state',
    });

    await expect(api403.getProfile('../bad', 'tok')).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });
});

describe('OrcidOAuthAuthenticator — identity-on-first-signin and MCP round-trip', () => {
  it('completeWebSignin mints an orcid identity, binds a credential, and round-trips through MCP', async () => {
    const server = freshServer();
    const auth = new OrcidOAuthAuthenticator({
      server,
      orcidApi: new FakeOrcidApi(),
    });

    const result = await auth.completeWebSignin(
      'orcid_web_code_test',
      'https://mcp.anchorage.science/auth/orcid/callback',
    );
    expect(result.secret).toBeTruthy();
    expect(result.credential_id).toBeTruthy();
    expect(result.identity_id).toBeTruthy();
    expect(result.orcid).toBe('0000-0002-1825-0097');
    expect(result.display_name).toBe('Josiah Carberry');
    expect(result.attestation_level).toBe(2);

    const identity = server.store.identities.get(result.identity_id);
    expect(identity?.identity_provider).toBe('orcid');
    expect(identity?.identity_provider_subject).toBe('0000-0002-1825-0097');
    expect(identity?.role).toBe('contributor');

    const credential = server.store.agentCredentials.get(result.credential_id as never);
    expect(credential?.label).toBe('orcid:0000-0002-1825-0097');

    // Round-trip `authenticate(secret)` directly and over MCP.
    const caller = auth.authenticate(result.secret);
    expect(caller).toEqual({
      identity_id: result.identity_id,
      agent_credential_id: result.credential_id,
    });

    server.setAuthenticator(auth);
    const cause = server.bootstrap.createCause({ name: 'CRC', description: 'x' });
    const subTopic = server.bootstrap.seedSubTopic({
      cause_id: cause.id,
      name: 'ctDNA-MRD',
      description: 'mrd',
      scope_query: 'ctDNA',
    });
    const seed = await server.tools.proposeAnchor(
      { identity_id: result.identity_id },
      {
        cause_id: cause.id,
        home_sub_topic_id: subTopic.id,
        content: 'orphan',
        external_ref: { kind: 'pmid', value: '1' },
      },
    );
    server.curator.acceptProposal(seed.proposal_id);

    const mcp = buildMcpServer(server, { token: result.secret });
    const client = new Client({ name: 't', version: '0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(st), client.connect(ct)]);
    const toolResult = await client.callTool({
      name: 'request_assignment',
      arguments: { cause_id: cause.id },
    });
    expect(toolResult.isError).toBeFalsy();
    const assignmentId = (toolResult.structuredContent as { assignment_id: string }).assignment_id;
    expect(server.store.assignments.get(assignmentId as never)?.contributor_id).toBe(
      result.identity_id,
    );
  });

  it('falls back to orcid when name is blank and truncates long display names to 100 chars', async () => {
    const server = freshServer();
    const bareAuth = new OrcidOAuthAuthenticator({
      server,
      orcidApi: new FakeOrcidApi({
        profile: { orcid: '0000-0002-1825-0097', name: '   ' },
      }),
    });
    const bare = await bareAuth.completeWebSignin('orcid_web_code_test', 'https://example.test/cb');
    expect(bare.display_name).toBe('0000-0002-1825-0097');
    expect(bare.attestation_level).toBe(1);

    const longName = 'A'.repeat(130);
    const longAuth = new OrcidOAuthAuthenticator({
      server,
      orcidApi: new FakeOrcidApi({
        web_code: 'code-long',
        access_token: 'tok-long',
        profile: {
          orcid: '0000-0001-5109-370X',
          name: longName,
          verified_emails: 1,
        },
      }),
    });
    const longRes = await longAuth.completeWebSignin('code-long', 'https://example.test/cb');
    expect(longRes.display_name).toHaveLength(100);
    expect(longRes.display_name).toBe('A'.repeat(100));
    expect(longRes.attestation_level).toBe(2);
  });

  it('reuses the existing identity on repeat signin while minting a distinct credential', async () => {
    const server = freshServer();
    const auth = new OrcidOAuthAuthenticator({
      server,
      orcidApi: new FakeOrcidApi(),
    });

    const first = await auth.completeWebSignin('orcid_web_code_test', 'https://example.test/cb');
    const second = await auth.completeWebSignin('orcid_web_code_test', 'https://example.test/cb');

    expect(first.identity_id).toBe(second.identity_id);
    expect(first.credential_id).not.toBe(second.credential_id);
    expect(first.secret).not.toBe(second.secret);
    expect(server.store.identities.size).toBe(1);
    expect(server.store.agentCredentials.size).toBe(2);
    expect(auth.authenticate(first.secret).identity_id).toBe(first.identity_id);
    expect(auth.authenticate(second.secret).identity_id).toBe(first.identity_id);
  });

  it('refuses signin for a revoked identity with unauthorized', async () => {
    const server = freshServer();
    const auth = new OrcidOAuthAuthenticator({
      server,
      orcidApi: new FakeOrcidApi(),
    });

    const first = await auth.completeWebSignin('orcid_web_code_test', 'https://example.test/cb');
    const identity = server.store.identities.get(first.identity_id);
    server.store.identities.set(first.identity_id, {
      ...identity!,
      status: 'revoked',
    });

    await expect(
      auth.completeWebSignin('orcid_web_code_test', 'https://example.test/cb'),
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect(server.store.agentCredentials.size).toBe(1);
  });

  it('does not collide with a GitHub identity sharing the same subject string', async () => {
    const server = freshServer();
    const sharedSubject = '0000-0002-1825-0097';

    const ghAuth = new GithubOAuthAuthenticator({
      server,
      githubApi: new FakeGithubApi({
        web_code: 'gh-code',
        access_token: 'gh-tok',
        user: {
          id: sharedSubject,
          login: 'gh-user',
          two_factor_authentication: true,
          created_at: '2020-01-01T00:00:00Z',
        },
      }),
    });
    const orcidAuth = new OrcidOAuthAuthenticator({
      server,
      orcidApi: new FakeOrcidApi({
        web_code: 'orcid-code',
        access_token: 'orcid-tok',
        profile: {
          orcid: sharedSubject,
          name: 'ORCID Researcher',
          verified_emails: 1,
        },
      }),
    });

    const ghRes = await ghAuth.completeWebSignin('gh-code', 'https://example.test/gh/cb');
    const orcidRes = await orcidAuth.completeWebSignin(
      'orcid-code',
      'https://example.test/orcid/cb',
    );

    expect(ghRes.identity_id).not.toBe(orcidRes.identity_id);
    expect(server.store.identities.size).toBe(2);
    expect(server.store.identities.get(ghRes.identity_id)?.identity_provider).toBe('github');
    expect(server.store.identities.get(orcidRes.identity_id)?.identity_provider).toBe('orcid');
    expect(server.store.identityProviderSubjects.get(`github|${sharedSubject}`)).toBe(
      ghRes.identity_id,
    );
    expect(server.store.identityProviderSubjects.get(`orcid|${sharedSubject}`)).toBe(
      orcidRes.identity_id,
    );
  });
});

describe('OrcidOAuthAuthenticator — issuance-frequency cap', () => {
  it('enforces per-bucket issuance cap under orcid|<orcid> and resets on the next epoch', async () => {
    const server = freshServer();
    const auth = new OrcidOAuthAuthenticator({
      server,
      orcidApi: new FakeOrcidApi(),
      config: {
        issuance_cap_per_epoch: 1,
        issuance_epoch_seconds: 60,
      },
    });

    const first = await auth.completeWebSignin('orcid_web_code_test', 'https://example.test/cb');
    expect(first.identity_id).toBeTruthy();
    expect(server.store.idpIssuanceCounters.get('orcid|0000-0002-1825-0097')?.count).toBe(1);

    const credentialsBefore = server.store.agentCredentials.size;
    await expect(
      auth.completeWebSignin('orcid_web_code_test', 'https://example.test/cb'),
    ).rejects.toMatchObject({ code: 'issuance_cap' });
    expect(server.store.agentCredentials.size).toBe(credentialsBefore);

    // Advance past the 60s epoch boundary — cap resets and signin succeeds.
    (server.clock as FakeClock).advance(61 * 1000);
    const afterReset = await auth.completeWebSignin(
      'orcid_web_code_test',
      'https://example.test/cb',
    );
    expect(afterReset.identity_id).toBe(first.identity_id);
    expect(server.store.agentCredentials.size).toBe(credentialsBefore + 1);
  });

  it('inert configuration (cap = Infinity) never fires or writes issuance counters', async () => {
    const server = freshServer();
    const auth = new OrcidOAuthAuthenticator({
      server,
      orcidApi: new FakeOrcidApi(),
    });

    for (let i = 0; i < 3; i++) {
      await auth.completeWebSignin('orcid_web_code_test', 'https://example.test/cb');
    }
    expect(server.store.idpIssuanceCounters.size).toBe(0);
  });
});

describe('OrcidOAuthAuthenticator — authenticate seam', () => {
  it('refuses empty and unknown tokens with unauthorized', () => {
    const server = freshServer();
    const auth = new OrcidOAuthAuthenticator({
      server,
      orcidApi: new FakeOrcidApi(),
    });

    expect(() => auth.authenticate('')).toThrow(ServerError);
    try {
      auth.authenticate('');
    } catch (err) {
      expect((err as ServerError).code).toBe('unauthorized');
    }
    expect(() => auth.authenticate('not-a-real-secret')).toThrow(ServerError);
  });

  it('refuses a revoked credential at the seam', async () => {
    const server = freshServer();
    const auth = new OrcidOAuthAuthenticator({
      server,
      orcidApi: new FakeOrcidApi(),
    });

    const result = await auth.completeWebSignin('orcid_web_code_test', 'https://example.test/cb');
    const credential = server.store.agentCredentials.get(result.credential_id as never);
    server.store.agentCredentials.set(result.credential_id as never, {
      ...credential!,
      status: 'revoked',
    });

    expect(() => auth.authenticate(result.secret)).toThrow(ServerError);
    try {
      auth.authenticate(result.secret);
    } catch (err) {
      expect((err as ServerError).code).toBe('unauthorized');
    }
  });
});
