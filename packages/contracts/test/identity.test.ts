import { describe, expect, it } from 'vitest';
import { AgentCredential, Identity } from '../src/index.js';

describe('Identity', () => {
  const valid = {
    id: 'id_abc123',
    display_name: 'aurelius',
    status: 'active' as const,
    created_at: '2026-05-06T12:00:00.000Z',
    attestation_level: 0,
    identity_provider: 'harness' as const,
  };

  it('parses a valid identity', () => {
    const parsed = Identity.parse(valid);
    expect(parsed.display_name).toBe('aurelius');
    expect(parsed.status).toBe('active');
    expect(parsed.attestation_level).toBe(0);
    expect(parsed.identity_provider).toBe('harness');
    expect(parsed.identity_provider_subject).toBeUndefined();
  });

  it('parses a github-provider identity with subject', () => {
    const parsed = Identity.parse({
      ...valid,
      identity_provider: 'github',
      identity_provider_subject: '12345678',
    });
    expect(parsed.identity_provider).toBe('github');
    expect(parsed.identity_provider_subject).toBe('12345678');
  });

  it('parses an orcid-provider identity with subject', () => {
    const parsed = Identity.parse({
      ...valid,
      identity_provider: 'orcid',
      identity_provider_subject: '0000-0002-1825-0097',
    });
    expect(parsed.identity_provider).toBe('orcid');
    expect(parsed.identity_provider_subject).toBe('0000-0002-1825-0097');
  });

  it('rejects a negative attestation_level', () => {
    expect(() => Identity.parse({ ...valid, attestation_level: -1 })).toThrow();
  });

  it('rejects a missing attestation_level (required field)', () => {
    const { attestation_level: _omit, ...rest } = valid;
    expect(() => Identity.parse(rest)).toThrow();
  });

  it('rejects a missing identity_provider (required field)', () => {
    const { identity_provider: _omit, ...rest } = valid;
    expect(() => Identity.parse(rest)).toThrow();
  });

  it('rejects an unknown identity_provider value', () => {
    expect(() => Identity.parse({ ...valid, identity_provider: 'gitlab' })).toThrow();
  });

  it('rejects an unknown field (strict)', () => {
    expect(() => Identity.parse({ ...valid, unexpected: 1 })).toThrow();
  });

  it('rejects empty display_name', () => {
    expect(() => Identity.parse({ ...valid, display_name: '' })).toThrow();
  });

  it('rejects an invalid status', () => {
    expect(() => Identity.parse({ ...valid, status: 'pending' })).toThrow();
  });

  it('rejects a non-ISO timestamp', () => {
    expect(() => Identity.parse({ ...valid, created_at: '2026-05-06' })).toThrow();
  });

  it("defaults role to 'contributor' when absent (slice 4b — pre-4b records parse cleanly)", () => {
    const parsed = Identity.parse(valid);
    expect(parsed.role).toBe('contributor');
  });

  it("parses an explicit role: 'curator'", () => {
    const parsed = Identity.parse({ ...valid, role: 'curator' });
    expect(parsed.role).toBe('curator');
  });

  it('rejects an unknown role value', () => {
    expect(() => Identity.parse({ ...valid, role: 'admin' })).toThrow();
  });
});

describe('AgentCredential', () => {
  const valid = {
    id: 'ac_desktop',
    identity_id: 'id_abc123',
    label: 'desktop client',
    status: 'active' as const,
    created_at: '2026-05-06T12:00:00.000Z',
    // 64 lowercase hex chars — sha256 digest shape.
    secret_hash: 'a'.repeat(64),
  };

  it('parses a valid credential', () => {
    const parsed = AgentCredential.parse(valid);
    expect(parsed.label).toBe('desktop client');
    expect(parsed.secret_hash).toHaveLength(64);
  });

  it('rejects when identity_id is missing', () => {
    const { identity_id: _omit, ...rest } = valid;
    expect(() => AgentCredential.parse(rest)).toThrow();
  });

  it('rejects when secret_hash is missing', () => {
    const { secret_hash: _omit, ...rest } = valid;
    expect(() => AgentCredential.parse(rest)).toThrow();
  });

  it('rejects a secret_hash that is not 64 lowercase hex chars', () => {
    expect(() => AgentCredential.parse({ ...valid, secret_hash: 'A'.repeat(64) })).toThrow();
    expect(() => AgentCredential.parse({ ...valid, secret_hash: 'a'.repeat(63) })).toThrow();
    expect(() => AgentCredential.parse({ ...valid, secret_hash: `${'a'.repeat(63)}g` })).toThrow();
  });
});
