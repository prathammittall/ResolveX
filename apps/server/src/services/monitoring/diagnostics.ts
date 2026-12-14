import { z } from 'zod';

export const runtimeLimits = {
  maxCpuPercent: z.number().min(0).max(100).optional(),
  minDiskFreeMiB: z.number().nonnegative().max(10_000_000).optional(),
  maxPoolPending: z.number().int().nonnegative().max(10_000).optional(),
};
const limitSchema = z.object(runtimeLimits);
export type RuntimeLimits = z.infer<typeof limitSchema>;

export type DiagnosticEvidence = {
  source?: 'diagnostics' | 'nestjs' | 'dotnet';
  primary: { status: string; components: Array<{ path: string; status: string }> } | null;
  groups: Array<{ name: string; status: string | null }>;
  build: { artifact?: string; version?: string; commit?: string } | null;
  metrics: Array<{ name: string; label: string; unit: string; value: number | null }>;
};

export function runtimeFailures(metrics: DiagnosticEvidence['metrics'], settings: RuntimeLimits, poolMeter: string) {
  const rules = [
    { name: poolMeter, label: 'DB waiting threads', limit: settings.maxPoolPending, direction: 'max', factor: 1, unit: 'threads' },
    { name: 'process.cpu.usage', label: 'Process CPU', limit: settings.maxCpuPercent, direction: 'max', factor: 100, unit: '%' },
    { name: 'disk.free', label: 'Free disk space', limit: settings.minDiskFreeMiB, direction: 'min', factor: 1 / 1024 ** 2, unit: 'MiB' },
  ];
  const breaches: string[] = [];
  for (const rule of rules) {
    if (rule.limit === undefined) continue;
    const reading = metrics.find(metric => metric.name === rule.name)?.value;
    if (reading == null) {
      breaches.push(`${rule.label} unavailable for configured threshold`);
    } else if (rule.direction === 'max' ? reading * rule.factor > rule.limit : reading * rule.factor < rule.limit) {
      const direction = rule.direction === 'max' ? 'above' : 'below';
      breaches.push(`${rule.label} ${direction} ${rule.limit} ${rule.unit}`);
    }
  }
  return breaches;
}
