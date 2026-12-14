import { afterEach, expect, it, vi } from 'vitest';
import { githubActions, template } from './actions.js';
import { encryptSecret, hmacSha256Hex } from '../../lib/crypto.js';
import { handleGithubWebhook } from './github.js';

const { events, notify } = vi.hoisted(() => ({ events: new Map<string, any>(), notify: vi.fn() }));
vi.mock('../notify/index.js', () => ({ notifyUsers: notify }));
vi.mock('../api/modules/ops.js', () => ({ recordDeployment: vi.fn() }));
vi.mock('../../prisma/db.js', () => ({
  db: {
    orm: {
      public: {
        RepositoryLink: {
          select() { return this; },
          where: () => ({ all: async () => [{ companyId: 2, webhookSecretEncrypted: encryptSecret('test-secret') }] }),
        },
        GitHubConnection: { where: () => ({ first: async () => ({ connectedById: 7 }) }) },
        GitHubEvent: {
          where: ({ externalId }: { externalId: string }) => ({
            first: async () => events.get(externalId),
            update: vi.fn(),
          }),
          create: async (row: { externalId: string }) => events.set(row.externalId, row),
        },
      },
    },
  },
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  events.clear();
  notify.mockClear();
});

it('verifies signatures and separates retries from redeliveries', async () => {
  vi.stubEnv('SECRETS_ENCRYPTION_KEY', 'a'.repeat(32));
  async function send(attempt: number, secret = 'test-secret') {
    const body = JSON.stringify({
      repository: { full_name: 'org/repo' },
      workflow_run: {
        id: 42,
        name: 'Build',
        run_number: 4,
        run_attempt: attempt,
        conclusion: 'failure',
        head_branch: 'PAY-42',
      },
    });
    return handleGithubWebhook(body, {
      event: 'workflow_run',
      delivery: 'test',
      signature: 'sha256=' + hmacSha256Hex(secret, body),
    });
  }
  expect((await send(1, 'invalid')).status).toBe(401);
  expect(events.size).toBe(0);
  await send(1);
  await send(1);
  await send(2);
  expect(events.size).toBe(2);
  expect([...events.values()][0].taskRefs).toEqual(['PAY-42']);
  expect(new Set(notify.mock.calls.map((c) => c[2].dedupeKey)).size).toBe(2);
});

it('installs a missing scan on a branch and opens a PR against the detected default', async () => {
  const responses = [
    { default_branch: 'trunk' },
    { workflows: [] },
    [],
    { object: { sha: 'abc' } },
    [],
    {},
    {},
    { html_url: 'https://github.com/org/repo/pull/3' },
  ];
  const fetcher = vi.fn(async (_url: string, _opts: RequestInit) => Response.json(responses.shift()));
  vi.stubGlobal('fetch', fetcher);
  expect((await githubActions('org/repo', 'token').install('dependencies')).url).toContain('/pull/3');
  const writes = fetcher.mock.calls.slice(5).map((c) => JSON.parse(String(c[1].body)));
  expect(writes[1].branch).toBe('resolvex/add-dependencies');
  expect(Buffer.from(writes[1].content, 'base64').toString()).toContain('HIGH,CRITICAL');
  expect(writes[2].base).toBe('trunk');
});

it('returns an existing setup PR without writing', async () => {
  const responses = [{ default_branch: 'main' }, { workflows: [] }, [{ html_url: 'existing' }]];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(responses.shift())),
  );
  expect(await githubActions('org/repo', 'token').install('quality')).toEqual({ url: 'existing' });
});

it('lists every workflow page and reports denied changes', async () => {
  const responses = [{ workflows: Array(100).fill({ id: 1 }) }, { workflows: [{ id: 2 }] }];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      responses.length ? Response.json(responses.shift()) : Response.json({ message: 'Forbidden' }, { status: 403 }),
    ),
  );
  const actions = githubActions('org/repo', 'token');
  expect(await actions.workflows()).toHaveLength(101);
  await expect(actions.toggle(2, false)).rejects.toThrow('403');
  expect(template('ci')).toContain('test build');
  expect(template('quality')).toContain('lint check-types');
});

it('separates live Dependabot findings from unavailable security data', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json([{
    number: 42, html_url: 'https://github.com/org/repo/security/dependabot/42',
    dependency: {package:{name:'sample'},manifest_path:'package-lock.json'},
    security_advisory: {cve_id:null,ghsa_id:'GHSA-example',severity:'high',summary:'Example'},
    security_vulnerability: {first_patched_version:{identifier:'1.2.3'}},
  }])).mockResolvedValueOnce(Response.json({message:'Unavailable'},{status:403}));
  vi.stubGlobal('fetch',request);
  const actions = githubActions('org/repo','token');
  expect(await actions.vulnerabilities('cursor')).toMatchObject({alerts:[{advisory:'GHSA-example',package:'sample',fix:'1.2.3'}]});
  expect(request.mock.calls[0]?.[0]).toContain('state=open&per_page=25&after=cursor');
  await expect(actions.vulnerabilities()).rejects.toThrow('403');
});

it('reports connection and malformed Dependabot responses as upstream errors', async () => {
  const request = vi.fn()
    .mockRejectedValueOnce(new TypeError('fetch failed'))
    .mockResolvedValueOnce(new Response('<html>proxy response</html>'))
    .mockResolvedValueOnce(Response.json({ unexpected: true }));
  vi.stubGlobal('fetch', request);
  const actions = githubActions('org/repo', 'token');
  await expect(actions.vulnerabilities()).rejects.toMatchObject({ code: 'GITHUB_UNREACHABLE', status: 502 });
  await expect(actions.vulnerabilities()).rejects.toMatchObject({ code: 'GITHUB_INVALID_RESPONSE', status: 502 });
  await expect(actions.vulnerabilities()).rejects.toMatchObject({ code: 'GITHUB_INVALID_RESPONSE', status: 502 });
});
