'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { Button, Input, Pill, Select } from './kit';
import { ErrorBanner, formatDateTime } from './ui';

type Finding = {
  repositoryId: number;
  repository: string;
  serviceId: number | null;
  serviceName: string | null;
  incidentId: number | null;
  number: number;
  advisory: string;
  severity: string;
  state: string;
  package: string;
  manifest: string;
  summary: string;
  fix: string | null;
  url: string;
  updatedAt: string;
};

type CveResponse = {
  connected: boolean;
  repositories: Array<{ id: number; name: string; syncedAt: string | null; syncing: boolean; error: string | null }>;
  findings: Finding[];
};

const endpoint = '/api/vulnerabilities';

export function useCveFindings() {
  const [data, setData] = useState<CveResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);
  const [request, setRequest] = useState(0);
  const reload = useCallback(() => setRequest((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const read = async () => {
      try {
        const latest = await api.get<CveResponse>(endpoint);
        if (cancelled) return;
        setData(latest);
        setChecking(latest.repositories.some((repo) => repo.syncing));
        if (latest.repositories.some((repo) => repo.syncing)) timer = window.setTimeout(read, 5000);
      } catch (error) {
        if (!cancelled) {
          setChecking(false);
          setError(error instanceof Error ? error.message : 'Could not load CVEs.');
        }
      }
    };
    const start = async () => {
      setError(null);
      setChecking(true);
      try {
        await api.post(endpoint);
      } catch (error) {
        if (!cancelled) setError(error instanceof Error ? error.message : 'Could not start CVE refresh.');
      }
      if (!cancelled) await read();
    };
    void start();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [request]);

  return { data, error, checking, reload };
}

export function CveBadge() {
  return <Pill tone="violet">CVE</Pill>;
}

export function CveFindings({
  sync,
  serviceId,
  incidentId,
}: {
  sync: ReturnType<typeof useCveFindings>;
  serviceId?: string;
  incidentId?: string;
}) {
  const { data, error, checking, reload } = sync;
  const [query, setQuery] = useState('');
  const [state, setState] = useState(incidentId ? 'all' : 'open');
  const [page, setPage] = useState(0);
  const findings = (data?.findings ?? []).filter((f) => {
    if (serviceId && String(f.serviceId) !== serviceId) return false;
    if (incidentId && String(f.incidentId) !== incidentId) return false;
    const open = f.state === 'open' || f.state === 'reopened';
    return (
      (state === 'all' || open === (state === 'open')) &&
      [f.advisory, f.package, f.repository, f.serviceName, f.severity].some((value) =>
        value?.toLowerCase().includes(query.trim().toLowerCase()),
      )
    );
  });
  const lastPage = Math.max(0, Math.ceil(findings.length / 25) - 1);
  const current = Math.min(page, lastPage);

  return (
    <section className="space-y-3 rounded-2xl border border-[#dfdbcc] bg-white p-4" aria-label="Dependabot CVEs">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Search CVEs"
          placeholder="Search advisories, packages or services"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
          className="max-w-sm"
        />
        <Select
          aria-label="Vulnerability status"
          value={state}
          onChange={(e) => {
            setState(e.target.value);
            setPage(0);
          }}
        >
          <option value="open">Open</option>
          <option value="closed">Closed</option>
          <option value="all">All statuses</option>
        </Select>
        <Button size="sm" variant="secondary" loading={checking} onClick={reload}>
          Refresh
        </Button>
      </div>
      {error && <ErrorBanner message={error} />}
      {data && (!data.connected || !data.repositories.length) && (
        <p className="text-sm">
          Connect GitHub and link a repository to sync Dependabot advisories.{' '}
          <Link className="underline" href="/dashboard/integrations?github=actions">
            GitHub integrations
          </Link>
        </p>
      )}
      {data?.repositories
        .filter((repo) => repo.error)
        .map((repo) => (
          <ErrorBanner
            key={repo.id}
            message={
              repo.name +
              ' · ' +
              repo.error +
              (repo.syncedAt ? ' · Saved results from ' + formatDateTime(repo.syncedAt) : ' · No successful sync yet')
            }
          />
        ))}
      <p role="status" className="text-xs text-[#5f6b64]">
        {checking ? 'Checking GitHub for updates…' : data && <>{findings.length} matching Dependabot advisories</>}
      </p>
      {findings.slice(current * 25, current * 25 + 25).map((f) => (
        <article key={f.repositoryId + ':' + f.number} className="space-y-1 border-t border-[#dfdbcc] pt-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <a href={f.url} target="_blank" rel="noreferrer" className="font-semibold hover:underline">
              {f.advisory} ↗
            </a>
            <Pill tone={f.severity === 'critical' || f.severity === 'high' ? 'red' : 'slate'}>{f.severity}</Pill>
            <Pill tone="slate">{f.state.replaceAll('_', ' ')}</Pill>
            {f.incidentId && (
              <Link
                className="font-medium text-[#177a43] hover:underline"
                href={'/dashboard/incidents/' + f.incidentId}
              >
                Incident #{f.incidentId}
              </Link>
            )}
          </div>
          <p>{f.summary}</p>
          <p className="break-words text-xs text-[#5f6b64]">
            {f.repository} · {f.package} · {f.manifest}
            {f.serviceName && (
              <>
                {' '}
                ·{' '}
                <Link className="underline" href={'/dashboard/services/' + f.serviceId}>
                  {f.serviceName}
                </Link>
              </>
            )}
            {f.fix && ' · First patched in ' + f.fix}
          </p>
        </article>
      ))}
      {lastPage > 0 && (
        <div className="flex items-center justify-between">
          <Button size="sm" disabled={current === 0} onClick={() => setPage(current - 1)}>
            Previous
          </Button>
          <span className="text-xs">
            Page {current + 1} of {lastPage + 1}
          </span>
          <Button size="sm" disabled={current === lastPage} onClick={() => setPage(current + 1)}>
            Next
          </Button>
        </div>
      )}
    </section>
  );
}
