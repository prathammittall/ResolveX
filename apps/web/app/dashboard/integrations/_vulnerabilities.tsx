'use client';
import { useState } from 'react';
import { Button, Modal, useApi } from '../_components/kit';
import { ErrorBanner } from '../_components/ui';

type Advisory = {
  number: number;
  url: string;
  advisory: string;
  severity: string;
  package: string;
  manifest: string;
  summary: string;
  fix: string | null;
};
export function Vulnerabilities({ repo, onClose }: { repo: { id: number; fullName: string }; onClose: () => void }) {
  const [cursors, setCursors] = useState<string[]>(['']);
  const cursor = cursors[cursors.length - 1];
  const { data, error, loading, reload } = useApi<{ alerts: Advisory[]; next: string | null }>(
    `/api/integrations/github/repositories/${repo.id}/actions/vulnerabilities${cursor ? '?after=' + encodeURIComponent(cursor) : ''}`,
  );
  return (
    <Modal open wide onClose={onClose} title={'Open Dependabot alerts · ' + repo.fullName}>
      <div className="space-y-3 text-sm">
        <p>These advisories come from GitHub Dependabot. For Trivy results, open the dependency scan run in Actions.</p>
        {loading ? (
          <p>Checking GitHub…</p>
        ) : error ? (
          <>
            <ErrorBanner message={error} />
            <p>Check that Dependabot alerts are enabled and the connected account has security alert access.</p>
          </>
        ) : data?.alerts.length === 0 ? (
          <p>No open alerts on this page.</p>
        ) : (
          data?.alerts.map((a) => (
            <a
              className="block break-words border-b pb-3 hover:underline"
              key={a.number}
              href={a.url}
              target="_blank"
              rel="noreferrer"
            >
              <strong>
                {a.advisory} · {a.severity} · {a.package}
              </strong>
              <p>{a.summary}</p>
              <p className="text-xs text-gray-600">
                {a.manifest} · {a.fix ? 'First patched in ' + a.fix : 'No patch listed'}
              </p>
            </a>
          ))
        )}
        <div className="flex items-center justify-between">
          <Button size="sm" disabled={loading || cursors.length === 1} onClick={() => setCursors(cursors.slice(0, -1))}>
            Previous
          </Button>
          <Button size="sm" variant="secondary" onClick={reload}>
            Refresh
          </Button>
          <Button
            size="sm"
            disabled={loading || !!error || !data?.next}
            onClick={() => data?.next && setCursors([...cursors, data.next])}
          >
            Next
          </Button>
        </div>
      </div>
    </Modal>
  );
}
