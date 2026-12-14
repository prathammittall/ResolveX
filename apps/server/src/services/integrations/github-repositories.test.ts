import { afterEach, expect, it, vi } from 'vitest';
import { listGithubRepositories, verifyGithubRepository } from './github-repositories.js';

const repo = { id: 1, full_name: 'Acme/Payments', private: false, default_branch: 'trunk' };
afterEach(() => vi.unstubAllGlobals());

it('lists the authorized account repositories and supports the next page', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json([{ ...repo, private: true }], {
    headers: { link: '<https://api.github.com/user/repos?page=3>; rel="next"' },
  }));
  vi.stubGlobal('fetch', fetch);
  await expect(listGithubRepositories('oauth-token', 2)).resolves.toEqual({
    repositories: [{ id: 1, fullName: 'Acme/Payments', private: true, defaultBranch: 'trunk' }],
    hasNextPage: true,
  });
  expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/user\/repos\?.*page=2/), expect.objectContaining({
    headers: expect.objectContaining({ authorization: 'Bearer oauth-token' }),
  }));
});

it('uses the canonical repository name and validates public links without OAuth', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json(repo));
  vi.stubGlobal('fetch', fetch);
  await expect(verifyGithubRepository('acme/payments')).resolves.toMatchObject({ fullName: 'Acme/Payments', defaultBranch: 'trunk' });
  expect(fetch.mock.calls[0]?.[1].headers).not.toHaveProperty('authorization');
});

it.each([404, 403, 401, 429, 500])('rejects verification when GitHub returns %s', async status => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));
  await expect(verifyGithubRepository('acme/payments', 'oauth-token')).rejects.toThrow();
});

it('rejects path segments and malformed responses', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({}));
  vi.stubGlobal('fetch', fetch);
  await expect(verifyGithubRepository('acme/..')).rejects.toThrow('Invalid GitHub repository name');
  expect(fetch).not.toHaveBeenCalled();
  await expect(verifyGithubRepository('acme/payments')).rejects.toThrow('invalid repository data');
});
