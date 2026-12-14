import { z } from 'zod';
import { badRequest, HttpError } from '../../lib/http.js';

export const repositoryName = z.string().regex(/^[a-z0-9-]+\/[a-z0-9_.-]+$/i)
  .refine(name => !/\/(\.|\.\.)$/.test(name), 'Invalid GitHub repository name');

const repository = z.object({
  id: z.number().int().positive(),
  full_name: repositoryName,
  private: z.boolean(),
  default_branch: z.string().nullable(),
}).transform(repo => ({
  id: repo.id, fullName: repo.full_name, private: repo.private, defaultBranch: repo.default_branch,
}));

async function githubMetadata(path: string, token?: string) {
  let response: Response;
  try {
    response = await fetch('https://api.github.com' + path, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'ResolveX',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    throw new HttpError('GITHUB_UNAVAILABLE', 'Could not reach GitHub. Try again shortly.', 502);
  }
  if (response.status === 401) throw badRequest('Reauthorize GitHub and try again.');
  if (response.status === 429 || response.headers.get('x-ratelimit-remaining') === '0' && !response.ok) {
    throw new HttpError('GITHUB_RATE_LIMITED', 'GitHub rate limit reached. Try again later.', 429);
  }
  if (response.status === 404 || response.status === 403) {
    throw badRequest(token
      ? 'GitHub could not find this repository or the connected account lacks access.'
      : 'GitHub could not verify this public repository. Connect GitHub to link a private repository.');
  }
  if (!response.ok) throw new HttpError('GITHUB_UNAVAILABLE', 'GitHub could not verify repository access. Try again shortly.', 502);
  return response;
}

async function parseMetadata<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  try {
    return schema.parse(await response.json());
  } catch {
    throw new HttpError('GITHUB_UNAVAILABLE', 'GitHub returned invalid repository data. Try again shortly.', 502);
  }
}

export async function verifyGithubRepository(fullName: string, token?: string) {
  const name = repositoryName.safeParse(fullName);
  if (!name.success) throw badRequest('Invalid GitHub repository name');
  const response = await githubMetadata('/repos/' + name.data, token);
  return parseMetadata(response, repository);
}

export async function listGithubRepositories(token: string, page: number) {
  const params = new URLSearchParams({ per_page: '100', page: String(page), sort: 'full_name', direction: 'asc' });
  const response = await githubMetadata('/user/repos?' + params, token);
  return {
    repositories: await parseMetadata(response, z.array(repository)),
    hasNextPage: /rel="next"/.test(response.headers.get('link') ?? ''),
  };
}
