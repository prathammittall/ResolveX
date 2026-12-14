'use client';
import Link from 'next/link';
import { useState } from 'react';
import { ActionsModal } from '../../integrations/_actions';
import { ActivityModal } from '../../integrations/_github';
import { Vulnerabilities } from '../../integrations/_vulnerabilities';
import { Button, Tabs, useApi } from '../../_components/kit';
import { ErrorBanner, SectionCard, formatDateTime } from '../../_components/ui';

type Repo = { id: number; fullName: string; defaultBranch: string | null };
type Event = {
  id: number;
  repository: string;
  kind: string;
  title: string;
  state: string;
  url: string;
  branch: string | null;
  occurredAt: string;
};
type Feed = 'runs' | 'security' | 'checks';
type Summary = Record<Feed, Event[]> & { repositories: Repo[]; connected: boolean };

export function ServiceGithub({ serviceId, admin, tick }: { serviceId: number; admin: boolean; tick: number }) {
  const { data, error, reload } = useApi<Summary>('/api/services/' + serviceId + '/github', [tick]);
  const [view, setView] = useState<Feed>('runs');
  const [modal, setModal] = useState<{ repo: Repo; kind: 'actions' | 'cves' | 'activity' } | null>(null);
  const close = () => setModal(null);
  return (
    <div id="github" className="scroll-mt-20">
      <SectionCard
        title="GitHub Actions & security"
        action={
          <Button size="sm" variant="secondary" onClick={reload}>
            Refresh
          </Button>
        }
      >
        {data?.repositories.length ? <Link className="mb-3 inline-block text-sm text-[#177a43] underline"
        href={`/dashboard/alerts?tab=cves&serviceId=${serviceId}`}>View service CVEs</Link> : null}
      {error && <ErrorBanner message={error} />}
        {!data && !error && <p>Loading repository links…</p>}
        {data?.repositories.length === 0 && (
          <p className="text-sm">
            No repository linked.{' '}
            {admin && (
              <Link className="font-semibold text-green-800 underline" href="/dashboard/integrations?github=actions">
                Link a repository to this service
              </Link>
            )}
          </p>
        )}
        {data && data.repositories.length > 0 && (
          <div className="space-y-4 text-sm">
            {data.repositories.map((repo) => (
              <div key={repo.id} className="flex flex-wrap items-center gap-2">
                <a
                  target="_blank"
                  rel="noreferrer"
                  href={'https://github.com/' + repo.fullName}
                  className="mr-auto break-all font-semibold hover:underline"
                >
                  {repo.fullName} ↗
                </a>
                <Button size="sm" variant="secondary" onClick={() => setModal({ repo, kind: 'activity' })}>
                  Activity
                </Button>
                {data.connected && (
                  <>
                    <Button size="sm" variant="secondary" onClick={() => setModal({ repo, kind: 'cves' })}>
                      Open CVEs
                    </Button>
                    <Button size="sm" onClick={() => setModal({ repo, kind: 'actions' })}>
                      Actions
                    </Button>
                  </>
                )}
              </div>
            ))}
            {!data.connected && (
              <Link href="/dashboard/integrations?github=actions" className="block underline">
                Connect GitHub for live workflow runs and Dependabot alerts
              </Link>
            )}
            <Tabs<Feed>
              value={view}
              onChange={setView}
              tabs={[
                { id: 'runs', label: 'Workflows' },
                { id: 'security', label: 'Security' },
                { id: 'checks', label: 'Jobs & checks' },
              ]}
            />
            <p className="text-xs text-[#5f6b64]">
              Recent webhook activity across linked repositories. Default-branch builds, production deployments and high
              or critical security alerts can open incidents.
            </p>
            {!data[view].length && (
              <p>
                No webhook events in this category yet.{' '}
                {admin && data.connected && 'In Actions, choose “Set up tracking and alerts”.'}
              </p>
            )}
            <div className="max-h-72 divide-y divide-[#dfdbcc] overflow-auto">
              {data[view].map((e) => (
                <a
                  key={e.id}
                  href={e.url}
                  target="_blank"
                  rel="noreferrer"
                  className="block break-words py-2 hover:underline"
                >
                  <strong
                    className={
                      ['success', 'fixed', 'resolved'].includes(e.state)
                        ? 'text-green-800'
                        : ['failure', 'error', 'timed_out', 'open', 'reopened'].includes(e.state)
                          ? 'text-red-700'
                          : 'text-amber-800'
                    }
                  >
                    {e.state}
                  </strong>{' '}
                  · {e.title}
                  <p className="text-xs text-[#5f6b64]">
                    {e.repository} · {e.kind.replaceAll('_', ' ')} · {e.branch && e.branch + ' · '}
                    {formatDateTime(e.occurredAt)}
                  </p>
                </a>
              ))}
            </div>
          </div>
        )}
        {modal?.kind === 'actions' && <ActionsModal repo={modal.repo} admin={admin} onClose={close} />}
        {modal?.kind === 'cves' && <Vulnerabilities repo={modal.repo} onClose={close} />}
        {modal?.kind === 'activity' && <ActivityModal repo={modal.repo} onClose={close} />}
      </SectionCard>
    </div>
  );
}
