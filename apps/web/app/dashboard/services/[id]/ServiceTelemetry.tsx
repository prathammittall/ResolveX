import { useEffect, useEffectEvent } from 'react';
import { Activity, ExternalLink, Globe, Plug, Timer } from 'lucide-react';
import { Button, Pill, Skeleton, useApi } from '../../_components/kit';
import { ErrorBanner, HealthBadge, SectionCard } from '../../_components/ui';

type Traffic = { requests: number; failures: number; p95Ms: number | null; ageSeconds: number };
type Probe = {
  location: string;
  target: string;
  success: boolean;
  ageSeconds: number;
  phasesMs: Record<string, number>;
  statusCode: number | null;
};
type TelemetryResponse = {
  telemetry: { enabled: boolean; traffic: Traffic | null; probes: Probe[]; errors: string[] };
  assessment: { state: 'unknown' | 'healthy' | 'degraded' | 'down'; reasons: string[]; staleSeconds: number };
  traceUrl: string | null;
};

const REFRESH_MS = 60_000;
const count = new Intl.NumberFormat();
const latency = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const phaseLabels: Record<string, string> = {
  resolve: 'DNS',
  connect: 'Connect',
  tls: 'TLS',
  processing: 'Processing',
  transfer: 'Transfer',
  total: 'Total',
};

export function ServiceTelemetry({ serviceId }: { serviceId: number }) {
  const { data, error, loading, reload } = useApi<TelemetryResponse>(`/api/services/${serviceId}/telemetry`);
  const enabled = data?.telemetry.enabled === true;
  const poll = useEffectEvent(() => {
    if (!loading) reload();
  });

  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => poll(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [enabled]);

  const traceUrl = enabled ? externalTraceUrl(data?.traceUrl) : null;

  return (
    <SectionCard
      title="Service telemetry"
      subtitle="Live request metrics and external checks"
      action={traceUrl && (
        <a href={traceUrl} target="_blank" rel="noopener noreferrer" className="ml-3 inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold text-[#177a43] hover:underline">
          <ExternalLink aria-hidden="true" className="size-3.5" /> View traces
        </a>
      )}
    >
      <div className="space-y-4">
        {error && (
          <div className="space-y-2">
            <ErrorBanner message={`Could not refresh service telemetry: ${error}${data ? '. Showing the last retrieved data.' : ''}`} />
            <Button variant="secondary" size="sm" loading={loading} onClick={reload}>Retry</Button>
          </div>
        )}
        {!data && loading && <Skeleton className="h-28" />}
        {data && (enabled ? <TelemetryDetails data={data} /> : (
          <div className="flex items-start gap-3 rounded-xl border border-dashed border-[#dfdbcc] bg-[#fbfaf6] p-4 text-sm">
            <Plug aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[#177a43]" />
            <div>
              <p className="font-semibold text-[#14201a]">Telemetry is disabled</p>
              <p className="mt-1 text-[#5f6b64]">Ask your ResolveX administrator to set <code className="break-all">PROMETHEUS_URL</code> on the server and label request metrics and probes with <code className="break-all">resolvex_company_id</code> and <code className="break-all">resolvex_service_id</code>.</p>
            </div>
          </div>
        ))}
      </div>
    </SectionCard>
  );
}

function TelemetryDetails({ data }: { data: TelemetryResponse }) {
  const { telemetry: { traffic, probes, errors }, assessment } = data;

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-[#dfdbcc] bg-[#fbfaf6] px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-sm font-semibold text-[#14201a]">Telemetry assessment</h4>
          <HealthBadge status={assessment.state} />
        </div>
        {assessment.reasons.length > 0 && (
          <ul className="mt-2 list-disc space-y-1 pl-4 text-sm text-[#5f6b64]">
            {assessment.reasons.map((reason, index) => <li key={`${index}-${reason}`}>{reason}</li>)}
          </ul>
        )}
      </div>
      {errors.length > 0 && <ErrorBanner message={`Some telemetry is unavailable: ${errors.join(' · ')}`} />}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)]">
        <div className="min-w-0 space-y-2">
          <h4 className="flex items-center gap-2 text-sm font-semibold text-[#14201a]"><Activity aria-hidden="true" className="size-4 text-[#177a43]" /> Request metrics <span className="text-xs font-normal text-[#5f6b64]">Last 5 minutes</span></h4>
          {traffic ? (
            <div className="rounded-xl border border-[#dfdbcc] p-3">
              <dl className="grid grid-cols-2 gap-3">
                <div>
                  <dt className="text-xs font-semibold text-[#5f6b64]">5xx failures / requests</dt>
                  <dd className="mt-1 break-words text-base font-bold tabular-nums text-[#14201a]">{count.format(traffic.failures)} / {count.format(traffic.requests)}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-[#5f6b64]">p95 latency</dt>
                  <dd className="mt-1 text-base font-bold tabular-nums text-[#14201a]">{traffic.p95Ms === null ? <span className="text-sm font-medium text-[#5f6b64]">No data</span> : `${latency.format(traffic.p95Ms)} ms`}</dd>
                </div>
              </dl>
              <div className="mt-3 border-t border-[#dfdbcc] pt-2">
                <Freshness age={traffic.ageSeconds} staleAfter={assessment.staleSeconds} />
              </div>
            </div>
          ) : <p className="rounded-xl border border-dashed border-[#dfdbcc] p-3 text-sm text-[#5f6b64]">No request metrics available.</p>}
        </div>
        <div className="min-w-0 space-y-2">
          <h4 className="flex items-center gap-2 text-sm font-semibold text-[#14201a]"><Globe aria-hidden="true" className="size-4 text-[#177a43]" /> External probes</h4>
          {probes.length > 0 ? (
            <ul className="space-y-2">
              {probes.map((probe) => <ProbeResult key={JSON.stringify([probe.location, probe.target])} probe={probe} staleAfter={assessment.staleSeconds} />)}
            </ul>
          ) : <p className="rounded-xl border border-dashed border-[#dfdbcc] p-3 text-sm text-[#5f6b64]">No external probe results available.</p>}
        </div>
      </div>
    </div>
  );
}

function ProbeResult({ probe, staleAfter }: { probe: Probe; staleAfter: number }) {
  const phases = Object.entries(probe.phasesMs);

  return (
    <li className="rounded-xl border border-[#dfdbcc] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="break-all text-sm font-semibold text-[#14201a]">{probe.location}</span>
        <Pill tone={probe.success ? 'green' : 'red'}>{probe.success ? 'Passed' : 'Failed'}</Pill>
        {probe.statusCode !== null && <span className="text-xs tabular-nums text-[#5f6b64]">HTTP {probe.statusCode}</span>}
        <Freshness age={probe.ageSeconds} staleAfter={staleAfter} />
      </div>
      <p className="mt-1 break-all font-mono text-xs text-[#5f6b64]">{probe.target}</p>
      {phases.length > 0 ? (
        <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 border-t border-[#dfdbcc] pt-2 text-xs">
          {phases.map(([phase, ms]) => (
            <div key={phase} className="inline-flex items-baseline gap-1">
              <dt className="capitalize text-[#5f6b64]">{phaseLabels[phase] ?? phase}</dt>
              <dd className="font-semibold tabular-nums text-[#14201a]">{latency.format(ms)} ms</dd>
            </div>
          ))}
        </dl>
      ) : <p className="mt-2 border-t border-[#dfdbcc] pt-2 text-xs text-[#5f6b64]">No phase timings available.</p>}
    </li>
  );
}

function Freshness({ age, staleAfter }: { age: number; staleAfter: number }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-xs text-[#5f6b64]">
      <Timer aria-hidden="true" className="size-3.5" />
      {age < 60 ? `${Math.floor(age)}s ago` : `${Math.floor(age / 60)}m ago`}
      {age > staleAfter && <Pill tone="amber">Stale</Pill>}
    </span>
  );
}

function externalTraceUrl(value?: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}
