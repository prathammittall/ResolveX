'use client';

import { useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { Button, Modal, useApi, useConfirm, useToast } from '../_components/kit';
import { ErrorBanner, formatDateTime } from '../_components/ui';

type Workflow = { id: number; name: string; path: string; state: string };
type Run = {
  id: number;
  name: string;
  state: string;
  url: string;
  attempt: number;
  event: string;
  sha: string;
  branch: string;
  updatedAt: string;
};
const checks = [
  [
    'dependencies',
    'Dependency CVEs',
    'Trivy scans supported manifests on push, PR and weekly. High or critical findings fail the check.',
  ],
  ['quality', 'Code quality', 'Runs available root npm lint, check-types and typecheck scripts on Node 24.'],
  ['ci', 'Build and test', 'Runs available root npm test and build scripts on Node 24.'],
] as const;

export function ActionsModal({
  repo,
  admin,
  onClose,
}: {
  repo: { id: number; fullName: string };
  admin: boolean;
  onClose: () => void;
}) {
  const path = '/api/integrations/github/repositories/' + repo.id + '/actions';
  const [page, setPage] = useState(1);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [url, setUrl] = useState('');
  const confirm = useConfirm();
  const toast = useToast();
  const workflows = useApi<{ workflows: Workflow[] }>(path + '/workflows');
  const history = useApi<{ runs: Run[]; total: number }>(path + '?page=' + page + '&failed=' + Number(failed));
  const { setData } = history;
  useEffect(() => {
    let active = true;
    const timer = window.setInterval(async () => {
      if (document.hidden || page !== 1) return;
      try {
        const latest = await api.get<{ runs: Run[]; total: number }>(path + '?page=1&failed=' + Number(failed));
        if (active) setData(latest);
      } catch (e) {
        if (active) console.warn('Actions refresh failed', e);
      }
    }, 30000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [path, failed, page, setData]);

  async function save(body: Record<string, unknown>, message: string) {
    if (!(await confirm({ title: repo.fullName, message, confirmLabel: 'Continue' }))) return;
    setSaving(true);
    setUrl('');
    try {
      const result = await api.post<{ url?: string }>(path, body);
      if (result.url) setUrl(result.url);
      else toast.success('GitHub settings updated');
      workflows.reload();
      history.reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Modal open wide onClose={onClose} title={'Actions · ' + repo.fullName}>
      <div className="space-y-5 text-sm">
        {admin && (
          <section className="space-y-3 rounded-xl border border-[#dfdbcc] p-4">
            <h3 className="font-bold">Repository checks</h3>
            <p>
              Merge the setup pull request to install a check. npm checks require a root lockfile and matching scripts.
            </p>
            {workflows.data &&
              checks.map(([check, label, description]) =>
                workflows.data?.workflows.some(
                  (w) => w.path === '.github/workflows/resolvex-' + check + '.yml',
                ) ? null : (
                  <div key={check} className="flex items-center justify-between gap-3">
                    <div>
                      <strong>{label}</strong>
                      <p className="text-xs">{description}</p>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={saving}
                      onClick={() =>
                        save(
                          { operation: 'install', check },
                          'Create a branch and pull request for ' +
                            label +
                            '? Push workflows can run on the setup branch.',
                        )
                      }
                    >
                      Create PR
                    </Button>
                  </div>
                ),
              )}
            {url && (
              <a className="block font-semibold text-green-800 underline" href={url} target="_blank" rel="noreferrer">
                Review setup pull request ↗
              </a>
            )}
            <Button
              size="sm"
              disabled={saving}
              onClick={() =>
                save(
                  { operation: 'subscribe' },
                  'Create or update the webhook at this ResolveX URL with this link’s signing secret and subscribe to workflow, job, check, security, deployment, push and PR events?',
                )
              }
            >
              Set up tracking and alerts
            </Button>
            <p className="text-xs">
              Failures go to the connected user and linked service owners. Manage email in Notifications.
            </p>
          </section>
        )}
        {workflows.error && <ErrorBanner message={workflows.error} />}
        <details>
          <summary className="cursor-pointer font-semibold">
            Manage workflows ({workflows.data?.workflows.length ?? 0})
          </summary>
          {workflows.data?.workflows.map((w) => (
            <div key={w.id} className="flex items-center justify-between gap-2 border-b py-2">
              <div className="break-all">
                {w.name} · {w.state}
                <div className="text-xs">{w.path}</div>
              </div>
              {admin && w.state !== 'deleted' && (
                <Button
                  size="sm"
                  disabled={saving}
                  variant="secondary"
                  onClick={() =>
                    save(
                      { operation: 'toggle', id: w.id, enabled: w.state !== 'active' },
                      (w.state === 'active' ? 'Disable ' : 'Enable ') + w.path + ' in GitHub Actions?',
                    )
                  }
                >
                  {w.state === 'active' ? 'Disable' : 'Enable'}
                </Button>
              )}
            </div>
          ))}
        </details>
        <section>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>Workflow runs</strong>
            <label>
              <input
                type="checkbox"
                checked={failed}
                onChange={(e) => {
                  setFailed(e.target.checked);
                  setPage(1);
                }}
              />{' '}
              Failures only
            </label>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                history.reload();
                workflows.reload();
              }}
            >
              Refresh
            </Button>
          </div>
          {history.error && <ErrorBanner message={history.error} />}
          {history.loading && <p>Loading runs…</p>}
          {history.data?.runs.length === 0 && <p className="py-3">No matching runs.</p>}
          {history.data?.runs.map((r) => (
            <a key={r.id} href={r.url} target="_blank" rel="noreferrer" className="block border-b py-3 hover:underline">
              <span
                className={
                  r.state === 'success' ? 'text-green-800' : r.state === 'failure' ? 'text-red-700' : 'text-amber-800'
                }
              >
                {r.state}
              </span>{' '}
              · {r.name} · attempt {r.attempt}
              <div className="break-all text-xs text-gray-600">
                {r.event} · {r.branch} · {r.sha?.slice(0, 7)} · {formatDateTime(r.updatedAt)}
              </div>
            </a>
          ))}
          <div className="mt-3 flex items-center justify-between">
            <Button size="sm" variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>
              Previous
            </Button>
            Page {page}
            <Button
              size="sm"
              variant="secondary"
              disabled={page * 25 >= (history.data?.total ?? 0)}
              onClick={() => setPage(page + 1)}
            >
              Next
            </Button>
          </div>
        </section>
      </div>
    </Modal>
  );
}
