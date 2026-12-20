import { createHash } from 'node:crypto';
import type { ExternalRef } from '@anchorage/contracts';
import { describe, expect, it } from 'vitest';
import { ServerError } from './errors.js';
import {
  LiveFetchVerifier,
  type VerifierFetch,
  type VerifierResponse,
} from './live-fetch-verifier.js';
import { normalizeForSpanMatch, TransientFetchError } from './verifier.js';

// Unit tests for LiveFetchVerifier (`live-fetch-verifier.ts`). The
// verifier is the production-side implementation of the PRD §Verification
// engine contract — PMID resolution via NCBI E-utilities, DOI resolution
// via Crossref, URL refusal in v0, content-addressed hashing, and span
// verification against fetched content. These tests drive the verifier
// through an injected mock `fetch` so they exercise the real branching
// without hitting the network.

interface RecordedCall {
  url: string;
  init: { method?: string; headers?: Record<string, string> } | undefined;
}

// Build a fetch stub from a (url predicate → response) table. The
// recorder lets a test assert what URL the verifier hit and with what
// headers — load-bearing for the PubMed/Crossref boundary (a regression
// that pointed PMIDs at Crossref or dropped the User-Agent would
// otherwise pass any "the verifier returned a hash" assertion).
function stubFetch(
  routes: Array<{ match: (url: string) => boolean; response: VerifierResponse }>,
): { fetch: VerifierFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch: VerifierFetch = async (url, init) => {
    calls.push({ url, init });
    for (const r of routes) {
      if (r.match(url)) return r.response;
    }
    throw new Error(`stubFetch: no route matched ${url}`);
  };
  return { fetch, calls };
}

function ok(body: string | object): VerifierResponse {
  return {
    ok: true,
    status: 200,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
  };
}

function notOk(status: number, body = ''): VerifierResponse {
  return {
    ok: false,
    status,
    text: async () => body,
    json: async () => ({}),
  };
}

const PMID_ABSTRACT = [
  '1. J Foo. 2025 May 14;1(1):1-2. doi: 10.0/test.',
  '',
  'A study of CRC ctDNA.',
  '',
  'Author, A.',
  '',
  'In a prospective cohort, ctDNA detected after surgery identified a high-risk group.',
  '',
  'PMID: 40010001',
].join('\n');

const PMID_REF: ExternalRef = { kind: 'pmid', value: '40010001' };
const DOI_REF: ExternalRef = { kind: 'doi', value: '10.1234/example' };
const URL_REF: ExternalRef = { kind: 'url', value: 'https://example.com/paper' };

describe('LiveFetchVerifier.verifyExternalRef', () => {
  it('resolves PMIDs against NCBI E-utilities efetch', async () => {
    const { fetch, calls } = stubFetch([
      {
        match: (u) => u.startsWith('https://eutils.ncbi.nlm.nih.gov/'),
        response: ok(PMID_ABSTRACT),
      },
    ]);
    const v = new LiveFetchVerifier({ fetch });

    const { content_hash } = await v.verifyExternalRef(PMID_REF);

    expect(content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.url).toContain('db=pubmed');
    expect(c.url).toContain('id=40010001');
    expect(c.url).toContain('rettype=abstract');
    expect(c.url).toContain('retmode=text');
    expect(c.init?.headers?.['User-Agent']).toMatch(/anchorage/);
  });

  it('attaches the api_key to the PMID request when supplied', async () => {
    const { fetch, calls } = stubFetch([
      { match: (u) => u.includes('eutils'), response: ok(PMID_ABSTRACT) },
    ]);
    const v = new LiveFetchVerifier({ fetch, ncbi_api_key: 'secret-key' });

    await v.verifyExternalRef(PMID_REF);

    expect(calls[0]!.url).toContain('api_key=secret-key');
  });

  it('rejects a PMID that returns a permanent HTTP failure (4xx)', async () => {
    const { fetch } = stubFetch([{ match: () => true, response: notOk(404, 'gone') }]);
    const v = new LiveFetchVerifier({ fetch });

    await expect(v.verifyExternalRef(PMID_REF)).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringMatching(/pmid:40010001.*HTTP 404/),
    });
  });

  it('surfaces upstream 5xx as TransientFetchError, not a resolution failure', async () => {
    // A 500 from NCBI says nothing about the PMID — the re-verification
    // path must not flip anchors terminal on an upstream outage.
    const { fetch } = stubFetch([{ match: () => true, response: notOk(500, 'oops') }]);
    const v = new LiveFetchVerifier({ fetch });

    const err = await v.verifyExternalRef(PMID_REF).then(
      () => {
        throw new Error('expected rejection');
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TransientFetchError);
    expect((err as TransientFetchError).status).toBe(500);
  });

  it('surfaces upstream 429 (rate limit) as TransientFetchError', async () => {
    const { fetch } = stubFetch([{ match: () => true, response: notOk(429, 'slow down') }]);
    const v = new LiveFetchVerifier({ fetch });

    const err = await v.verifyExternalRef(PMID_REF).then(
      () => {
        throw new Error('expected rejection');
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TransientFetchError);
    expect((err as TransientFetchError).status).toBe(429);
  });

  it('rejects a PMID whose body is empty (E-utilities not-found returns 200 + empty)', async () => {
    const { fetch } = stubFetch([{ match: () => true, response: ok('   \n\n  ') }]);
    const v = new LiveFetchVerifier({ fetch });

    await expect(v.verifyExternalRef(PMID_REF)).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringMatching(/empty response/),
    });
  });

  it('resolves DOIs against Crossref works and composes title + abstract', async () => {
    const crossrefBody = {
      message: {
        title: ['A study of CRC ctDNA'],
        abstract: '<jats:p>The abstract <italic>body</italic>.</jats:p>',
      },
    };
    const { fetch, calls } = stubFetch([
      { match: (u) => u.startsWith('https://api.crossref.org/'), response: ok(crossrefBody) },
    ]);
    const v = new LiveFetchVerifier({ fetch });

    const { content_hash } = await v.verifyExternalRef(DOI_REF);
    expect(content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(calls[0]!.url).toBe('https://api.crossref.org/works/10.1234%2Fexample');
    expect(calls[0]!.init?.headers?.['Accept']).toBe('application/json');
  });

  it('accepts a DOI with only a title (no abstract) — title-only span match is the v0 limitation', async () => {
    const { fetch } = stubFetch([
      {
        match: () => true,
        response: ok({ message: { title: ['Title-only paper'] } }),
      },
    ]);
    const v = new LiveFetchVerifier({ fetch });

    const { content_hash } = await v.verifyExternalRef(DOI_REF);
    expect(content_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a DOI whose Crossref record has neither title nor abstract', async () => {
    const { fetch } = stubFetch([{ match: () => true, response: ok({ message: {} }) }]);
    const v = new LiveFetchVerifier({ fetch });

    await expect(v.verifyExternalRef(DOI_REF)).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringMatching(/doi:10\.1234\/example.*no title or abstract/),
    });
  });

  it('refuses URL anchors by default (PRD §Verification engine: URL anchors are second-class in v0)', async () => {
    const { fetch, calls } = stubFetch([{ match: () => true, response: ok('content') }]);
    const v = new LiveFetchVerifier({ fetch });

    await expect(v.verifyExternalRef(URL_REF)).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringMatching(/url anchors are not accepted in v0/),
    });
    expect(calls).toHaveLength(0); // never hit the network
  });

  it('allows URL anchors when reject_url=false (opt-in seam for curator-vetted sources)', async () => {
    const { fetch } = stubFetch([
      { match: (u) => u === 'https://example.com/paper', response: ok('content here') },
    ]);
    const v = new LiveFetchVerifier({ fetch, reject_url: false });

    const { content_hash } = await v.verifyExternalRef(URL_REF);
    expect(content_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('produces a stable, normalized content hash (reflow + smart quotes do not change the hash)', async () => {
    const plain = ok('Pages 1-2: "data" and \'span\'...');
    const fancy = ok('Pages 1–2:\n“data”  and ‘span’…');
    const v1 = new LiveFetchVerifier({
      fetch: stubFetch([{ match: () => true, response: plain }]).fetch,
    });
    const v2 = new LiveFetchVerifier({
      fetch: stubFetch([{ match: () => true, response: fancy }]).fetch,
    });

    const h1 = (await v1.verifyExternalRef(PMID_REF)).content_hash;
    const h2 = (await v2.verifyExternalRef(PMID_REF)).content_hash;
    expect(h1).toBe(h2);
  });
});

// PRD §Verification engine (Canonical metadata): the verifier mines the
// resolver's own response for the work's canonical title/authors/year/
// venue, surfaced to reviewers and materialized onto the node. Extraction
// is best-effort — an unparseable record yields no metadata, never an
// error.
describe('LiveFetchVerifier canonical metadata', () => {
  // A realistic efetch (rettype=abstract&retmode=text) record: enumerator-
  // prefixed citation line, title block, author block with numeric
  // affiliation markers, an "Author information:" block that must NOT be
  // mistaken for authors, then the abstract and identifiers.
  const PMID_ABSTRACT_RICH = [
    '1. J Clin Oncol. 2022 Mar 10;40(8):892-910. doi: 10.1200/JCO.21.02538. Epub 2022 Jan 5.',
    '',
    'Adjuvant Therapy for Stage II Colon Cancer: ASCO Guideline Update.',
    '',
    'Baxter NN(1)(2), Kennedy EB(3), Bergsland E(4), Berlin J(5).',
    '',
    'Author information:',
    '(1)Dalla Lana School of Public Health, University of Toronto.',
    '',
    'PURPOSE: To develop recommendations for adjuvant therapy for stage II colon cancer.',
    '',
    'DOI: 10.1200/JCO.21.02538',
    'PMID: 34995109 [Indexed for MEDLINE]',
  ].join('\n');

  it('extracts title, authors, year, and venue from a PMID efetch record', async () => {
    const { fetch } = stubFetch([{ match: () => true, response: ok(PMID_ABSTRACT_RICH) }]);
    const v = new LiveFetchVerifier({ fetch });

    const { metadata } = await v.verifyExternalRef(PMID_REF);

    expect(metadata).toEqual({
      title: 'Adjuvant Therapy for Stage II Colon Cancer: ASCO Guideline Update.',
      authors: ['Baxter NN', 'Kennedy EB', 'Bergsland E', 'Berlin J'],
      year: 2022,
      container_title: 'J Clin Oncol',
    });
  });

  it('extracts title, authors, year, and venue from a Crossref record', async () => {
    const crossrefBody = {
      message: {
        title: ['ESMO recommendations on the use of circulating tumour DNA assays'],
        abstract: '<jats:p>Body.</jats:p>',
        author: [
          { given: 'J', family: 'Pascual' },
          { given: 'G', family: 'Attard' },
          { name: 'ESMO Precision Medicine Working Group' },
        ],
        'container-title': ['Annals of Oncology'],
        issued: { 'date-parts': [[2022, 8]] },
      },
    };
    const { fetch } = stubFetch([{ match: () => true, response: ok(crossrefBody) }]);
    const v = new LiveFetchVerifier({ fetch });

    const { metadata } = await v.verifyExternalRef(DOI_REF);

    expect(metadata).toEqual({
      title: 'ESMO recommendations on the use of circulating tumour DNA assays',
      authors: ['J Pascual', 'G Attard', 'ESMO Precision Medicine Working Group'],
      year: 2022,
      container_title: 'Annals of Oncology',
    });
  });

  it('returns partial metadata for a title-only Crossref record (authors empty)', async () => {
    const { fetch } = stubFetch([
      { match: () => true, response: ok({ message: { title: ['Title-only paper'] } }) },
    ]);
    const v = new LiveFetchVerifier({ fetch });

    const { metadata } = await v.verifyExternalRef(DOI_REF);

    expect(metadata).toEqual({ title: 'Title-only paper', authors: [] });
  });

  it('attaches no metadata to a URL anchor (no structured record to mine)', async () => {
    const { fetch } = stubFetch([{ match: () => true, response: ok('raw page text') }]);
    const v = new LiveFetchVerifier({ fetch, reject_url: false });

    const { metadata } = await v.verifyExternalRef(URL_REF);

    expect(metadata).toBeUndefined();
  });

  it('does not mistake an interleaved non-bibliographic block for authors', async () => {
    // A record whose third block is an erratum notice, not an author list.
    const oddRecord = [
      '1. J Foo. 2020;2(2):3-4. doi: 10.0/x.',
      '',
      'A short report.',
      '',
      'Erratum in: J Foo. 2020;2(3):9-9.',
      '',
      'The body of the report.',
    ].join('\n');
    const { fetch } = stubFetch([{ match: () => true, response: ok(oddRecord) }]);
    const v = new LiveFetchVerifier({ fetch });

    const { metadata } = await v.verifyExternalRef(PMID_REF);

    // Title and venue/year still parse; authors are correctly empty.
    expect(metadata).toEqual({
      title: 'A short report.',
      authors: [],
      year: 2020,
      container_title: 'J Foo',
    });
  });
});

describe('LiveFetchVerifier.verifySpan', () => {
  it('accepts a span that is a verbatim substring of the fetched PMID source', async () => {
    const { fetch, calls } = stubFetch([{ match: () => true, response: ok(PMID_ABSTRACT) }]);
    const v = new LiveFetchVerifier({ fetch });

    await v.verifyExternalRef(PMID_REF); // populates the cache
    await v.verifySpan(PMID_REF, {
      text: 'ctDNA detected after surgery identified a high-risk group',
      offset: 0,
    });

    expect(calls).toHaveLength(1); // span verification reused the cache
  });

  it('falls back to a fresh fetch when the cache is cold (re-verification path)', async () => {
    const { fetch, calls } = stubFetch([{ match: () => true, response: ok(PMID_ABSTRACT) }]);
    const v = new LiveFetchVerifier({ fetch });

    // No prior verifyExternalRef call — cache is empty.
    await v.verifySpan(PMID_REF, { text: 'high-risk group', offset: 0 });
    expect(calls).toHaveLength(1);
  });

  it('rejects a span that does not appear in the source', async () => {
    const { fetch } = stubFetch([{ match: () => true, response: ok(PMID_ABSTRACT) }]);
    const v = new LiveFetchVerifier({ fetch });

    await v.verifyExternalRef(PMID_REF);
    await expect(
      v.verifySpan(PMID_REF, { text: 'a finding that is not in the source', offset: 0 }),
    ).rejects.toBeInstanceOf(ServerError);
  });

  it('accepts a span whose typography differs from the source (normalization is load-bearing)', async () => {
    const sourceWithSmartQuotes =
      '... reports that “ctDNA-positive” patients—a high-risk subset—had worse outcomes.';
    const { fetch } = stubFetch([{ match: () => true, response: ok(sourceWithSmartQuotes) }]);
    const v = new LiveFetchVerifier({ fetch });

    await v.verifyExternalRef(PMID_REF);
    // Quote rendered straight, em-dash as ASCII hyphen — should still match.
    await v.verifySpan(PMID_REF, {
      text: '"ctDNA-positive" patients-a high-risk subset-had worse outcomes',
      offset: 0,
    });
  });

  it('accepts a span quoted from a JATS-tagged Crossref abstract (tag stripping is load-bearing)', async () => {
    const crossrefBody = {
      message: {
        title: ['Title'],
        abstract:
          '<jats:p>The cohort showed <italic>significant</italic> reduction in recurrence.</jats:p>',
      },
    };
    const { fetch } = stubFetch([{ match: () => true, response: ok(crossrefBody) }]);
    const v = new LiveFetchVerifier({ fetch });

    await v.verifyExternalRef(DOI_REF);
    await v.verifySpan(DOI_REF, {
      text: 'The cohort showed significant reduction in recurrence',
      offset: 0,
    });
  });
});

describe('LiveFetchVerifier bounded LRU caches', () => {
  const makePmidRef = (id: string): ExternalRef => ({ kind: 'pmid', value: id });
  const makeAbstract = (id: string): string =>
    `1. J Test. 2025;1(1):1-2.\n\nTitle ${id}.\n\nAuthor A.\n\nAbstract body for paper ${id}.\n\nPMID: ${id}`;

  it('validates max_cache_entries is a positive integer when provided', () => {
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new LiveFetchVerifier({ max_cache_entries: invalid })).toThrow(RangeError);
    }
  });

  it('evicts the least-recently-used canonical source entry when max_cache_entries is exceeded', async () => {
    const { fetch, calls } = stubFetch([
      { match: (u) => u.includes('id=1001'), response: ok(makeAbstract('1001')) },
      { match: (u) => u.includes('id=1002'), response: ok(makeAbstract('1002')) },
      { match: (u) => u.includes('id=1003'), response: ok(makeAbstract('1003')) },
    ]);
    const v = new LiveFetchVerifier({ fetch, max_cache_entries: 2 });

    await v.verifyExternalRef(makePmidRef('1001'));
    await v.verifyExternalRef(makePmidRef('1002'));
    await v.verifyExternalRef(makePmidRef('1003')); // evicts 1001
    expect(calls).toHaveLength(3);

    // 1002 and 1003 are still cached -> zero new fetches.
    await v.verifySpan(makePmidRef('1002'), { text: 'Abstract body for paper 1002', offset: 0 });
    await v.verifySpan(makePmidRef('1003'), { text: 'Abstract body for paper 1003', offset: 0 });
    expect(calls).toHaveLength(3);

    // 1001 was evicted -> triggers a fresh fetch.
    await v.verifySpan(makePmidRef('1001'), { text: 'Abstract body for paper 1001', offset: 0 });
    expect(calls).toHaveLength(4);
  });

  it('promotes an entry to most-recently-used on cache hit so it survives eviction', async () => {
    const { fetch, calls } = stubFetch([
      { match: (u) => u.includes('id=2001'), response: ok(makeAbstract('2001')) },
      { match: (u) => u.includes('id=2002'), response: ok(makeAbstract('2002')) },
      { match: (u) => u.includes('id=2003'), response: ok(makeAbstract('2003')) },
    ]);
    const v = new LiveFetchVerifier({ fetch, max_cache_entries: 2 });

    await v.verifyExternalRef(makePmidRef('2001'));
    await v.verifyExternalRef(makePmidRef('2002'));
    // Hit 2001 -> promotes 2001 ahead of 2002.
    await v.verifySpan(makePmidRef('2001'), { text: 'Abstract body for paper 2001', offset: 0 });
    expect(calls).toHaveLength(2);

    // Inserting 2003 evicts 2002 (now least-recently-used), keeping 2001 and 2003.
    await v.verifyExternalRef(makePmidRef('2003'));
    expect(calls).toHaveLength(3);

    // 2001 is still cached -> no fetch.
    await v.verifySpan(makePmidRef('2001'), { text: 'Abstract body for paper 2001', offset: 0 });
    expect(calls).toHaveLength(3);

    // 2002 was evicted -> requires a fresh fetch.
    await v.verifySpan(makePmidRef('2002'), { text: 'Abstract body for paper 2002', offset: 0 });
    expect(calls).toHaveLength(4);
  });

  it('enforces LRU eviction and promotion on the Europe PMC full-text cache', async () => {
    const { fetch, calls } = stubFetch([
      { match: (u) => u.includes('id=3001'), response: ok(makeAbstract('3001')) },
      { match: (u) => u.includes('id=3002'), response: ok(makeAbstract('3002')) },
      { match: (u) => u.includes('id=3003'), response: ok(makeAbstract('3003')) },
      {
        match: (u) => u.includes('/search?') && u.includes('3001'),
        response: ok({ resultList: { result: [{ isOpenAccess: 'Y', pmcid: 'PMC3001' }] } }),
      },
      {
        match: (u) => u.includes('/search?') && u.includes('3002'),
        response: ok({ resultList: { result: [{ isOpenAccess: 'Y', pmcid: 'PMC3002' }] } }),
      },
      {
        match: (u) => u.includes('/search?') && u.includes('3003'),
        response: ok({ resultList: { result: [{ isOpenAccess: 'Y', pmcid: 'PMC3003' }] } }),
      },
      {
        match: (u) => u.endsWith('/PMC3001/fullTextXML'),
        response: ok('<article><body><p>Full text alpha 3001.</p></body></article>'),
      },
      {
        match: (u) => u.endsWith('/PMC3002/fullTextXML'),
        response: ok('<article><body><p>Full text beta 3002.</p></body></article>'),
      },
      {
        match: (u) => u.endsWith('/PMC3003/fullTextXML'),
        response: ok('<article><body><p>Full text gamma 3003.</p></body></article>'),
      },
    ]);
    const v = new LiveFetchVerifier({ fetch, max_cache_entries: 2 });

    // Populate fullTextCache with 3001 and 3002.
    await v.verifySpan(makePmidRef('3001'), { text: 'Full text alpha 3001', offset: 0 });
    await v.verifySpan(makePmidRef('3002'), { text: 'Full text beta 3002', offset: 0 });
    // Promote 3001 in both caches.
    await v.verifySpan(makePmidRef('3001'), { text: 'Full text alpha 3001', offset: 0 });
    // Insert 3003 -> evicts 3002 from fullTextCache.
    await v.verifySpan(makePmidRef('3003'), { text: 'Full text gamma 3003', offset: 0 });

    const europePmcCallsBefore = calls.filter((c) => c.url.includes('europepmc')).length;
    expect(europePmcCallsBefore).toBe(6); // 2 calls (search + XML) per distinct ref

    // 3001 is still in fullTextCache -> zero new Europe PMC calls.
    await v.verifySpan(makePmidRef('3001'), { text: 'Full text alpha 3001', offset: 0 });
    expect(calls.filter((c) => c.url.includes('europepmc')).length).toBe(6);

    // 3002 was evicted -> re-fetches Europe PMC search + fullTextXML.
    await v.verifySpan(makePmidRef('3002'), { text: 'Full text beta 3002', offset: 0 });
    expect(calls.filter((c) => c.url.includes('europepmc')).length).toBe(8);
  });
});

describe('LiveFetchVerifier Europe PMC Open Access full-text fallback', () => {
  const EPMC_SEARCH_PREFIX = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search?';
  const EPMC_FULLTEXT_XML = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<article><body><sec><title>Results</title>',
    '<p>Among 180 stage III patients, 3-year recurrence-free survival was 86.4% in the ctDNA-negative arm.</p>',
    '<p>Subgroup analysis confirmed benefit in older adults across all participating sites.</p>',
    '</sec></body></article>',
  ].join('');

  it('matches a PMID span from Europe PMC OA fullTextXML when abstract misses, and caches it', async () => {
    const { fetch, calls } = stubFetch([
      {
        match: (u) => u.startsWith('https://eutils.ncbi.nlm.nih.gov/'),
        response: ok(PMID_ABSTRACT),
      },
      {
        match: (u) => u.startsWith(EPMC_SEARCH_PREFIX),
        response: ok({
          resultList: {
            result: [{ id: '40010001', isOpenAccess: 'Y', pmcid: 'PMC9876543' }],
          },
        }),
      },
      {
        match: (u) =>
          u === 'https://www.ebi.ac.uk/europepmc/webservices/rest/PMC9876543/fullTextXML',
        response: ok(EPMC_FULLTEXT_XML),
      },
    ]);
    const v = new LiveFetchVerifier({ fetch });

    await v.verifyExternalRef(PMID_REF);
    expect(calls).toHaveLength(1); // verifyExternalRef never hits Europe PMC

    await v.verifySpan(PMID_REF, {
      text: '3-year recurrence-free survival was 86.4% in the ctDNA-negative arm',
      offset: 0,
    });
    expect(calls).toHaveLength(3); // efetch + Europe PMC search + fullTextXML

    const searchCall = calls[1]!;
    const searchParams = new URL(searchCall.url).searchParams;
    expect(searchParams.get('query')).toBe('EXT_ID:40010001 AND SRC:MED');
    expect(searchParams.get('format')).toBe('json');
    expect(searchParams.get('resultType')).toBe('lite');
    expect(searchCall.init?.headers?.['User-Agent']).toMatch(/anchorage/);

    const xmlCall = calls[2]!;
    expect(xmlCall.url).toBe(
      'https://www.ebi.ac.uk/europepmc/webservices/rest/PMC9876543/fullTextXML',
    );
    expect(xmlCall.init?.headers?.['User-Agent']).toMatch(/anchorage/);

    // Second span from the same paper hits fullTextCache with zero extra fetches.
    await v.verifySpan(PMID_REF, {
      text: 'Subgroup analysis confirmed benefit in older adults across all participating sites',
      offset: 0,
    });
    expect(calls).toHaveLength(3);

    // A span absent from both abstract and OA full text still fails with a clear message
    // and zero extra fetches.
    await expect(
      v.verifySpan(PMID_REF, { text: 'fabrications absent from paper', offset: 0 }),
    ).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringMatching(/abstract or Open Access full text.*pmid:40010001/),
    });
    expect(calls).toHaveLength(3);
  });

  it('matches a DOI span from Europe PMC OA fullTextXML when Crossref has no abstract', async () => {
    const { fetch, calls } = stubFetch([
      {
        match: (u) => u.startsWith('https://api.crossref.org/'),
        response: ok({ message: { title: ['Title-only Crossref paper'] } }),
      },
      {
        match: (u) => u.startsWith(EPMC_SEARCH_PREFIX),
        response: ok({
          resultList: {
            result: [{ isOpenAccess: 'Y', pmcid: 'PMC7654321' }],
          },
        }),
      },
      {
        match: (u) =>
          u === 'https://www.ebi.ac.uk/europepmc/webservices/rest/PMC7654321/fullTextXML',
        response: ok(EPMC_FULLTEXT_XML),
      },
    ]);
    const v = new LiveFetchVerifier({ fetch });

    await v.verifyExternalRef(DOI_REF);
    await v.verifySpan(DOI_REF, {
      text: 'Among 180 stage III patients, 3-year recurrence-free survival was 86.4%',
      offset: 0,
    });

    const searchCall = calls[1]!;
    const searchParams = new URL(searchCall.url).searchParams;
    expect(searchParams.get('query')).toBe('DOI:"10.1234/example"');
    expect(searchParams.get('format')).toBe('json');
    expect(searchParams.get('resultType')).toBe('lite');
    expect(calls).toHaveLength(3);
  });

  it('negatively caches non-OA papers (isOpenAccess=N or missing pmcid) and throws invalid_input', async () => {
    const { fetch, calls } = stubFetch([
      {
        match: (u) => u.startsWith('https://eutils.ncbi.nlm.nih.gov/'),
        response: ok(PMID_ABSTRACT),
      },
      {
        match: (u) => u.startsWith(EPMC_SEARCH_PREFIX) && u.includes('40010001'),
        response: ok({
          resultList: {
            result: [{ isOpenAccess: 'N', pmcid: 'PMC1111111' }],
          },
        }),
      },
      {
        match: (u) => u.startsWith(EPMC_SEARCH_PREFIX) && u.includes('40010002'),
        response: ok({
          resultList: {
            result: [{ isOpenAccess: 'Y' }],
          },
        }),
      },
    ]);
    const v = new LiveFetchVerifier({ fetch });

    // Case 1: isOpenAccess === 'N' -> never fetches fullTextXML, negatively cached.
    await v.verifyExternalRef(PMID_REF);
    await expect(
      v.verifySpan(PMID_REF, { text: 'quote only in paywalled methods section', offset: 0 }),
    ).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringMatching(/no Open Access full text available via Europe PMC/),
    });
    expect(calls).toHaveLength(2); // efetch + Europe PMC search only

    // Second attempt reuses negative cache without re-querying Europe PMC.
    await expect(
      v.verifySpan(PMID_REF, { text: 'another missing quote', offset: 0 }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(calls).toHaveLength(2);

    // Case 2: isOpenAccess === 'Y' but no pmcid -> also negatively cached.
    const secondRef: ExternalRef = { kind: 'pmid', value: '40010002' };
    await v.verifyExternalRef(secondRef);
    await expect(
      v.verifySpan(secondRef, { text: 'quote not in abstract', offset: 0 }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(calls).toHaveLength(4);

    await expect(
      v.verifySpan(secondRef, { text: 'second quote not in abstract', offset: 0 }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(calls).toHaveLength(4);
  });

  it('negatively caches 404 on fullTextXML and throws invalid_input', async () => {
    const { fetch, calls } = stubFetch([
      {
        match: (u) => u.startsWith('https://eutils.ncbi.nlm.nih.gov/'),
        response: ok(PMID_ABSTRACT),
      },
      {
        match: (u) => u.startsWith(EPMC_SEARCH_PREFIX),
        response: ok({
          resultList: { result: [{ isOpenAccess: 'Y', pmcid: 'PMC4040404' }] },
        }),
      },
      {
        match: (u) => u.endsWith('/PMC4040404/fullTextXML'),
        response: notOk(404, 'Not Found'),
      },
    ]);
    const v = new LiveFetchVerifier({ fetch });

    await v.verifyExternalRef(PMID_REF);
    await expect(
      v.verifySpan(PMID_REF, { text: 'quote absent from abstract', offset: 0 }),
    ).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringMatching(/no Open Access full text available via Europe PMC/),
    });
    expect(calls).toHaveLength(3);

    // Cached negatively -> second miss skips Europe PMC.
    await expect(v.verifySpan(PMID_REF, { text: 'still absent', offset: 0 })).rejects.toMatchObject(
      { code: 'invalid_input' },
    );
    expect(calls).toHaveLength(3);
  });

  it('bubbles TransientFetchError on Europe PMC 429 search and does not negatively cache', async () => {
    let epmcSearchAttempts = 0;
    const fetch: VerifierFetch = async (url) => {
      if (url.startsWith('https://eutils.ncbi.nlm.nih.gov/')) {
        return ok(PMID_ABSTRACT);
      }
      if (url.startsWith(EPMC_SEARCH_PREFIX)) {
        epmcSearchAttempts += 1;
        if (epmcSearchAttempts === 1) return notOk(429, 'rate limited');
        return ok({ resultList: { result: [{ isOpenAccess: 'Y', pmcid: 'PMC9990001' }] } });
      }
      if (url.endsWith('/PMC9990001/fullTextXML')) {
        return ok(EPMC_FULLTEXT_XML);
      }
      throw new Error(`unexpected url: ${url}`);
    };
    const v = new LiveFetchVerifier({ fetch });

    await v.verifyExternalRef(PMID_REF);

    const err = await v
      .verifySpan(PMID_REF, { text: '3-year recurrence-free survival was 86.4%', offset: 0 })
      .then(
        () => {
          throw new Error('expected rejection');
        },
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(TransientFetchError);
    expect((err as TransientFetchError).status).toBe(429);

    // Retry succeeds because the transient 429 did NOT cache null.
    await v.verifySpan(PMID_REF, {
      text: '3-year recurrence-free survival was 86.4%',
      offset: 0,
    });
    expect(epmcSearchAttempts).toBe(2);
  });

  it('bubbles TransientFetchError on Europe PMC 503 fullTextXML and does not negatively cache', async () => {
    let xmlAttempts = 0;
    const fetch: VerifierFetch = async (url) => {
      if (url.startsWith('https://eutils.ncbi.nlm.nih.gov/')) {
        return ok(PMID_ABSTRACT);
      }
      if (url.startsWith(EPMC_SEARCH_PREFIX)) {
        return ok({ resultList: { result: [{ isOpenAccess: 'Y', pmcid: 'PMC9990002' }] } });
      }
      if (url.endsWith('/PMC9990002/fullTextXML')) {
        xmlAttempts += 1;
        if (xmlAttempts === 1) return notOk(503, 'service unavailable');
        return ok(EPMC_FULLTEXT_XML);
      }
      throw new Error(`unexpected url: ${url}`);
    };
    const v = new LiveFetchVerifier({ fetch });

    await v.verifyExternalRef(PMID_REF);

    const err = await v
      .verifySpan(PMID_REF, { text: '3-year recurrence-free survival was 86.4%', offset: 0 })
      .then(
        () => {
          throw new Error('expected rejection');
        },
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(TransientFetchError);
    expect((err as TransientFetchError).status).toBe(503);

    // Retry succeeds because the transient 503 did NOT cache null.
    await v.verifySpan(PMID_REF, {
      text: '3-year recurrence-free survival was 86.4%',
      offset: 0,
    });
    expect(xmlAttempts).toBe(2);
  });

  it('skips Europe PMC entirely when full_text_fallback is false', async () => {
    const { fetch, calls } = stubFetch([
      {
        match: (u) => u.startsWith('https://eutils.ncbi.nlm.nih.gov/'),
        response: ok(PMID_ABSTRACT),
      },
    ]);
    const v = new LiveFetchVerifier({ fetch, full_text_fallback: false });

    await v.verifyExternalRef(PMID_REF);
    await expect(
      v.verifySpan(PMID_REF, { text: 'quote only in full text', offset: 0 }),
    ).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringMatching(/Open Access full-text fallback disabled/),
    });
    expect(calls).toHaveLength(1);
    expect(calls.some((c) => c.url.includes('europepmc'))).toBe(false);
  });

  it('keeps verifyExternalRef content_hash identical regardless of Europe PMC support', async () => {
    const crossrefWithEntities = {
      message: {
        title: ['KRAS & BRAF outcomes'],
        abstract: '<jats:p>Hazard ratio &lt; 0.50 (95% CI 0.30&#x2013;0.80).</jats:p>',
      },
    };
    const { fetch: fetchWithFallback, calls: callsWithFallback } = stubFetch([
      {
        match: (u) => u.startsWith('https://eutils.ncbi.nlm.nih.gov/'),
        response: ok(PMID_ABSTRACT),
      },
      {
        match: (u) => u.startsWith('https://api.crossref.org/'),
        response: ok(crossrefWithEntities),
      },
      {
        match: (u) => u.startsWith(EPMC_SEARCH_PREFIX),
        response: ok({ resultList: { result: [{ isOpenAccess: 'Y', pmcid: 'PMC9876543' }] } }),
      },
      {
        match: (u) => u.endsWith('/PMC9876543/fullTextXML'),
        response: ok(EPMC_FULLTEXT_XML),
      },
    ]);
    const { fetch: fetchNoFallback, calls: callsNoFallback } = stubFetch([
      {
        match: (u) => u.startsWith('https://eutils.ncbi.nlm.nih.gov/'),
        response: ok(PMID_ABSTRACT),
      },
      {
        match: (u) => u.startsWith('https://api.crossref.org/'),
        response: ok(crossrefWithEntities),
      },
    ]);

    const vEnabled = new LiveFetchVerifier({ fetch: fetchWithFallback, full_text_fallback: true });
    const vDisabled = new LiveFetchVerifier({ fetch: fetchNoFallback, full_text_fallback: false });

    const pmidEnabled = await vEnabled.verifyExternalRef(PMID_REF);
    const pmidDisabled = await vDisabled.verifyExternalRef(PMID_REF);
    const expectedPmidHash = createHash('sha256')
      .update(normalizeForSpanMatch(PMID_ABSTRACT))
      .digest('hex');
    expect(pmidEnabled.content_hash).toBe(expectedPmidHash);
    expect(pmidDisabled.content_hash).toBe(expectedPmidHash);

    const doiEnabled = await vEnabled.verifyExternalRef(DOI_REF);
    const doiDisabled = await vDisabled.verifyExternalRef(DOI_REF);
    const expectedDoiComposed =
      'KRAS & BRAF outcomes\n\nHazard ratio &lt; 0.50 (95% CI 0.30&#x2013;0.80).';
    const expectedDoiHash = createHash('sha256')
      .update(normalizeForSpanMatch(expectedDoiComposed))
      .digest('hex');
    expect(doiEnabled.content_hash).toBe(expectedDoiHash);
    expect(doiDisabled.content_hash).toBe(expectedDoiHash);

    // Neither verifier queried Europe PMC during verifyExternalRef.
    expect(callsWithFallback).toHaveLength(2);
    expect(callsNoFallback).toHaveLength(2);
  });

  it('decodes named and numeric XML entities and strips inline JATS tags in fullTextXML', async () => {
    const entityRichXml = [
      '<article><body><sec><title>Statistical Findings</title>',
      '<p>In <italic>KRAS</italic>-mutant tumors, &quot;high-risk&quot; &amp; &apos;stage III&apos; ',
      'subgroups showed HR &gt; 2.0 (<italic>P</italic> &lt; 0.001; 95% CI 1.4&#x2013;3.1; ',
      'follow-up 12&#8211;36 months).</p>',
      '</sec></body></article>',
    ].join('');

    const { fetch } = stubFetch([
      {
        match: (u) => u.startsWith('https://eutils.ncbi.nlm.nih.gov/'),
        response: ok(PMID_ABSTRACT),
      },
      {
        match: (u) => u.startsWith(EPMC_SEARCH_PREFIX),
        response: ok({ resultList: { result: [{ isOpenAccess: 'Y', pmcid: 'PMC5551234' }] } }),
      },
      {
        match: (u) => u.endsWith('/PMC5551234/fullTextXML'),
        response: ok(entityRichXml),
      },
    ]);
    const v = new LiveFetchVerifier({ fetch });

    await v.verifyExternalRef(PMID_REF);
    await v.verifySpan(PMID_REF, {
      text: 'In KRAS-mutant tumors, "high-risk" & \'stage III\' subgroups showed HR > 2.0 (P < 0.001; 95% CI 1.4-3.1; follow-up 12-36 months).',
      offset: 0,
    });
  });

  it('matches decoded XML entities in Crossref JATS abstracts on verifySpan without hitting Europe PMC or altering content_hash', async () => {
    const crossrefJats = {
      message: {
        title: ['Final analysis of the BESPOKE CRC sub-cohort'],
        abstract:
          '<jats:p>A significant association between ctDNA positivity and inferior DFS was observed in stage II (HR=10.4; p&lt;0.0001; 95% CI 4.2&#x2013;25.6) &amp; stage III pts.</jats:p>',
      },
    };
    const { fetch, calls } = stubFetch([
      {
        match: (u) => u.startsWith('https://api.crossref.org/works/'),
        response: ok(crossrefJats),
      },
    ]);
    const v = new LiveFetchVerifier({ fetch, full_text_fallback: true });

    const verified = await v.verifyExternalRef(DOI_REF);
    const expectedRaw =
      'Final analysis of the BESPOKE CRC sub-cohort\n\nA significant association between ctDNA positivity and inferior DFS was observed in stage II (HR=10.4; p&lt;0.0001; 95% CI 4.2&#x2013;25.6) &amp; stage III pts.';
    expect(verified.content_hash).toBe(
      createHash('sha256').update(normalizeForSpanMatch(expectedRaw)).digest('hex'),
    );

    // Human-readable quote with `<`, `-`, and `&` matches directly via entity decode
    // without issuing any Europe PMC fallback request.
    await v.verifySpan(DOI_REF, {
      text: 'stage II (HR=10.4; p<0.0001; 95% CI 4.2-25.6) & stage III pts.',
      offset: 0,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain('api.crossref.org');
  });
});
