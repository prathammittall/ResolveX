import { badRequest, conflict, HttpError } from '../../lib/http.js';

export const subscriptions = [
  'push',
  'pull_request',
  'deployment_status',
  'workflow_run',
  'workflow_job',
  'check_run',
  'check_suite',
  'dependabot_alert',
  'code_scanning_alert',
];
export const checks = ['dependencies', 'quality', 'ci'] as const;
export type Check = (typeof checks)[number];

export function template(check: Check) {
  const scan = check === 'dependencies';
  const name = { dependencies: 'Dependency CVEs', quality: 'Code quality', ci: 'Build and test' }[check];
  const steps = scan
    ? `      - name: Scan supported manifests and lockfiles
        uses: aquasecurity/trivy-action@a9c7b0f06e461e9d4b4d1711f154ee024b8d7ab8 # v0.36.0
        with:
          scan-type: fs
          scan-ref: .
          scanners: vuln
          severity: HIGH,CRITICAL
          exit-code: '1'`
    : `      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm ci
      - name: Run configured npm scripts
        run: |
          ran=0
          for script in ${check === 'quality' ? 'lint check-types typecheck' : 'test build'}; do
            if node -e 'process.exit(require("./package.json").scripts?.[process.argv[1]] ? 0 : 1)' "$script"; then
              npm run "$script"
              ran=1
            fi
          done
          if [ "$ran" = 0 ]; then
            echo "::error::No matching root npm scripts configured"
            exit 1
          fi`;
  return `name: ResolveX · ${name}
on:
  push:
  pull_request:
  workflow_dispatch:
${scan ? "  schedule:\n    - cron: '17 4 * * 1'\n" : ''}permissions:
  contents: read
jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
${steps}
`;
}

type Workflow = { id: number; path: string; name: string; state: string };
type Run = {
  id: number;
  name: string;
  head_branch: string;
  head_sha: string;
  event: string;
  run_attempt: number;
  status: string;
  conclusion: string | null;
  html_url: string;
  updated_at: string;
};
export function githubActions(fullName: string, token: string) {
  if (!/^[\w-]+\/[\w.-]+$/.test(fullName) || /\/(\.|\.\.)$/.test(fullName)) throw badRequest('Invalid repository');
  async function request<T>(path: string, method = 'GET', body?: unknown, onResponse?: (response: Response) => void): Promise<T> {
    const res = await fetch('https://api.github.com/repos/' + fullName + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        authorization: 'Bearer ' + token,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'ResolveX',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch(() => {
      throw new HttpError('GITHUB_UNREACHABLE', 'ResolveX could not reach the GitHub API. Check server connectivity and try again.', 502);
    });
    if (!res.ok) {
      const message = await res
        .json()
        .then((x) => x.message)
        .catch(() => null);
      throw new HttpError(
        'GITHUB_ERROR',
        `GitHub ${res.status} · ${String(message || 'Check repository access and OAuth permissions').slice(0, 200)}`,
        502,
      );
    }
    onResponse?.(res);
    if (res.status === 204) return undefined as T;
    return res.json().catch(() => {
      throw new HttpError('GITHUB_INVALID_RESPONSE', 'GitHub returned an unreadable response. Try again shortly.', 502);
    }) as Promise<T>;
  }

  async function workflows() {
    const rows: Workflow[] = [];
    for (let page = 1; ; page++) {
      const result = await request<{ workflows: Workflow[] }>(`/actions/workflows?per_page=100&page=${page}`);
      rows.push(...result.workflows.map(({ id, name, state, path }) => ({ id, name, state, path })));
      if (result.workflows.length < 100) return rows;
    }
  }

  async function install(check: Check) {
    const path = '.github/workflows/resolvex-' + check + '.yml';
    const branch = 'resolvex/add-' + check;
    const { default_branch: base } = await request<{ default_branch: string }>('');
    if ((await workflows()).some((w) => w.path === path)) throw conflict('Workflow already exists. Refresh the list.');
    const head = encodeURIComponent(fullName.split('/')[0] + ':' + branch);
    const open = await request<{ html_url: string }[]>('/pulls?state=open&head=' + head);
    if (open[0]) return { url: open[0].html_url };
    const ref = await request<{ object: { sha: string } }>('/git/ref/heads/' + encodeURIComponent(base));
    const refs = await request<{ ref: string; object: { sha: string } }[]>('/git/matching-refs/heads/' + branch);
    const existing = refs.find((r) => r.ref === 'refs/heads/' + branch);
    const content = Buffer.from(template(check)).toString('base64');
    if (!existing) await request('/git/refs', 'POST', { ref: 'refs/heads/' + branch, sha: ref.object.sha });
    if (existing && existing.object.sha !== ref.object.sha) {
      const file = await request<{ content: string }>('/contents/' + path + '?ref=' + branch);
      if (file.content.replace(/\s/g, '') !== content)
        throw conflict('Setup branch already contains other work. Review it on GitHub.');
    } else {
      await request('/contents/' + path, 'PUT', { branch, content, message: 'Add ResolveX ' + check + ' workflow' });
    }
    const pr = await request<{ html_url: string }>('/pulls', 'POST', {
      head: branch,
      base,
      title: 'Add ResolveX ' + check + ' workflow',
      body: 'Review the workflow and merge to install it. Runs on pushes, pull requests and manual dispatch.',
    });
    return { url: pr.html_url };
  }

  return {
    workflows,
    install,
    async vulnerabilities(after?: string, mode: 'live' | 'open' | 'closed' = 'live') {
      let next: string | null = null;
      const alerts = await request<Array<{
        state: string; updated_at: string;
        number: number; html_url: string; dependency: { package: { name: string }; manifest_path: string };
        security_advisory: { cve_id: string | null; ghsa_id: string; severity: string; summary: string };
        security_vulnerability?: { first_patched_version?: { identifier: string } | null };
      }>>('/dependabot/alerts?state=' + (mode === 'closed' ? 'fixed,dismissed,auto_dismissed' : 'open') + '&per_page=' + (mode === 'live' ? '25' : '100') + (after ? '&after=' + encodeURIComponent(after) : ''), 'GET', undefined, response => {
        const link = response.headers.get('link');
        const match = link?.split(',').find(part => /rel="next"/.test(part))?.match(/<([^>]+)>/);
        if (match?.[1]) { try { next = new URL(match[1]).searchParams.get('after'); } catch { next = null; } }
      });
      if (!Array.isArray(alerts) || alerts.some(alert => !alert?.security_advisory || !alert.dependency?.package)) {
        throw new HttpError('GITHUB_INVALID_RESPONSE', 'GitHub returned incomplete Dependabot alert data. Try again shortly.', 502);
      }
      return { alerts: alerts.map(a => ({
        state: a.state, updatedAt: a.updated_at,
        number: a.number, url: a.html_url, package: a.dependency.package.name, manifest: a.dependency.manifest_path,
        advisory: a.security_advisory.cve_id ?? a.security_advisory.ghsa_id, severity: a.security_advisory.severity,
        summary: a.security_advisory.summary, fix: a.security_vulnerability?.first_patched_version?.identifier ?? null,
      })), next };
    },
    async runs(page: number, failed: boolean) {
      const result = await request<{ workflow_runs: Run[]; total_count: number }>(
        `/actions/runs?per_page=25&page=${page}${failed ? '&status=failure' : ''}`,
      );
      return {
        total: result.total_count,
        runs: result.workflow_runs.map((r) => ({
          id: r.id,
          name: r.name,
          branch: r.head_branch,
          sha: r.head_sha,
          event: r.event,
          attempt: r.run_attempt,
          state: r.conclusion || r.status,
          url: r.html_url,
          updatedAt: r.updated_at,
        })),
      };
    },
    async toggle(id: number, enabled: boolean) {
      await request('/actions/workflows/' + id + (enabled ? '/enable' : '/disable'), 'PUT');
    },
    async subscribe(url: string, secret: string) {
      if (!url.startsWith('https://')) throw badRequest('Set PUBLIC_API_URL to your public HTTPS origin.');
      const hooks = await request<{ id: number; config: { url: string }; events: string[] }[]>('/hooks?per_page=100');
      const hook = hooks.find((h) => h.config.url === url);
      if (hook) {
        await request('/hooks/' + hook.id, 'PATCH', {
          active: true,
          add_events: subscriptions,
          config: { url, content_type: 'json', secret, insecure_ssl: '0' },
        });
      } else {
        await request('/hooks', 'POST', {
          name: 'web',
          active: true,
          events: subscriptions,
          config: { url, content_type: 'json', secret, insecure_ssl: '0' },
        });
      }
    },
  };
}
