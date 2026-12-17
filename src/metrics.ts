// /metrics, in the Prometheus text format: gauges read from the monitors when scraped.

export type Labels = Record<string, string>;

export interface Gauge {
  /** without the streamer_events_ prefix */
  name: string;
  help: string;
  samples: [Labels, number | boolean][];
}

/** Renders the gauges, merging those of the same name (one per platform) under one HELP and TYPE. */
export function renderMetrics(gauges: Gauge[]): string {
  const byName = new Map<string, Gauge>();
  for (const g of gauges) {
    const seen = byName.get(g.name);
    if (seen) seen.samples.push(...g.samples);
    else byName.set(g.name, { ...g, samples: [...g.samples] });
  }
  const lines: string[] = [];
  for (const g of byName.values()) {
    const name = `streamer_events_${g.name}`;
    lines.push(`# HELP ${name} ${g.help}`, `# TYPE ${name} gauge`);
    for (const [labels, value] of g.samples) {
      const l = Object.entries(labels).map(([k, v]) => `${k}="${v.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')}"`);
      lines.push(`${name}${l.length ? `{${l.join(',')}}` : ''} ${Number(value)}`);
    }
  }
  return lines.join('\n') + '\n';
}
