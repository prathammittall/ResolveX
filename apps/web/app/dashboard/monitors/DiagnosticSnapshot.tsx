export type DiagnosticEvidence = {
  primary: { status: string; components: Array<{ path: string; status: string }> } | null;
  groups: Array<{ name: string; status: string | null }>;
  build: { artifact?: string; version?: string; commit?: string } | null;
  metrics: Array<{ name: string; label: string; unit: string; value: number | null }>;
};

function displayMetric(value: number | null, unit: string) {
  if (value === null) return 'Unavailable';
  if (unit === 'ratio') return new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(value);
  if (unit === 'bytes') return `${(value / 1024 ** 2).toLocaleString(undefined, { maximumFractionDigits: 1 })} MiB`;
  if (unit === 'uptime') return `${(value / 60).toLocaleString(undefined, { maximumFractionDigits: 1 })} min`;
  if (unit === 'seconds') return `${(value * 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} ms`;
  return value.toLocaleString();
}

export function DiagnosticSnapshot({ evidence }: { evidence: DiagnosticEvidence }) {
  const components = evidence.primary?.components ?? [];
  const build = [evidence.build?.artifact, evidence.build?.version, evidence.build?.commit].filter(Boolean);
  return (
    <div className="space-y-4 text-sm text-[#3d4a42]">
      <p>Selected health endpoint <strong>{evidence.primary?.status ?? 'Unavailable'}</strong></p>
      {evidence.groups.length > 0 && <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {evidence.groups.map(group => (
          <div key={group.name} className="rounded-lg bg-[#fbfaf6] p-2">
            <dt>{group.name === 'health' ? 'Overall health' : group.name.endsWith('liveness') ? 'Liveness' : 'Readiness'}</dt>
            <dd className="font-semibold">{group.status ?? 'Unavailable'}</dd>
          </div>
        ))}
      </dl>}
      <div>
        <h4 className="mb-1 font-semibold">Health components</h4>
        {components.length ? (
          <ul className="grid gap-1 sm:grid-cols-2">
            {components.map(component => (
              <li key={component.path} className="flex justify-between gap-2 break-all border-b border-[#edeae2] py-1">
                <span>{component.path}</span>
                <strong className={component.status === 'UP' ? 'text-[#17643e]' : 'text-[#991b1b]'}>{component.status}</strong>
              </li>
            ))}
          </ul>
        ) : <p>Component data is unavailable. Check the selected health group and its visibility settings.</p>}
      </div>
      {evidence.metrics.length > 0 && (
        <div>
          <h4 className="mb-1 font-semibold">Build and runtime</h4>
          <p className="mb-2 break-all">{build.length ? build.join(' · ') : 'Build info unavailable'}</p>
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {evidence.metrics.map(metric => (
              <div key={metric.name} className="rounded-lg bg-[#fbfaf6] p-2">
                <dt>{metric.label}</dt>
                <dd className="font-semibold">{displayMetric(metric.value, metric.unit)}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}
