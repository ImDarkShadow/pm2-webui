import { ProcessInfo, HostMetrics, NodeState } from '@pm2-webui/shared';

export interface PrometheusExportInput {
  readonly nodes: readonly NodeState[];
  readonly nodeMetrics: ReadonlyMap<string, { host?: HostMetrics; processes?: readonly ProcessInfo[] }>;
}

const escLabel = (val: unknown): string =>
  String(val).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');

export const formatPrometheusMetrics = (input: PrometheusExportInput): string => {
  const lines: string[] = [];
  const append = (line: string) => lines.push(line);

  append('# HELP pm2_up Master control plane health status (1 = up)');
  append('# TYPE pm2_up gauge');
  append('pm2_up 1');
  append('');

  append('# HELP pm2_node_status Node connectivity status (1 = online, 0 = offline/pending)');
  append('# TYPE pm2_node_status gauge');
  for (const node of input.nodes) {
    const isOnline = node.status === 'online' ? 1 : 0;
    append(
      `pm2_node_status{node_id="${escLabel(node.id)}",hostname="${escLabel(node.hostname)}",ip="${escLabel(node.ipAddress)}",mode="${escLabel(node.connectivityMode)}"} ${isOnline}`,
    );
  }
  append('');

  const emitProcessGauge = (
    metricName: string,
    help: string,
    type: 'gauge' | 'counter',
    valueOf: (p: ProcessInfo) => number | undefined,
    extraLabels?: (p: ProcessInfo) => string,
  ) => {
    append(`# HELP ${metricName} ${help}`);
    append(`# TYPE ${metricName} ${type}`);
    for (const node of input.nodes) {
      const procs = input.nodeMetrics.get(node.id)?.processes || [];
      for (const p of procs) {
        const val = valueOf(p);
        if (val === undefined) continue;
        const extra = extraLabels ? `,${extraLabels(p)}` : '';
        append(
          `${metricName}{node_id="${escLabel(node.id)}",hostname="${escLabel(node.hostname)}",process="${escLabel(p.name)}",pm_id="${escLabel(p.pmId)}"${extra}} ${val}`,
        );
      }
    }
    append('');
  };

  emitProcessGauge(
    'pm2_process_status',
    'PM2 process status (1 = online, 0 = stopped/errored)',
    'gauge',
    (p) => (p.status === 'online' ? 1 : 0),
    (p) => `exec_mode="${escLabel(p.execMode)}"`,
  );
  emitProcessGauge(
    'pm2_process_cpu_percent',
    'PM2 process CPU utilization percentage',
    'gauge',
    (p) => p.monit?.cpu ?? p.cpu ?? 0,
  );
  emitProcessGauge(
    'pm2_process_memory_bytes',
    'PM2 process Resident Set Size (RSS) memory in bytes',
    'gauge',
    (p) => p.monit?.memory ?? p.memory ?? 0,
  );
  emitProcessGauge(
    'pm2_process_restarts_total',
    'Total number of restarts for process',
    'counter',
    (p) => p.restarts ?? 0,
  );
  emitProcessGauge(
    'pm2_process_event_loop_delay_seconds',
    'Node.js event loop delay in seconds',
    'gauge',
    (p) =>
      p.eventLoopDelayMs !== undefined && Number.isFinite(p.eventLoopDelayMs)
        ? Number((p.eventLoopDelayMs / 1000).toFixed(4))
        : undefined,
  );

  const emitNodeGauge = (metricName: string, help: string, valueOf: (h: HostMetrics) => number) => {
    append(`# HELP ${metricName} ${help}`);
    append(`# TYPE ${metricName} gauge`);
    for (const node of input.nodes) {
      const host = input.nodeMetrics.get(node.id)?.host;
      if (host) {
        append(
          `${metricName}{node_id="${escLabel(node.id)}",hostname="${escLabel(node.hostname)}"} ${valueOf(host)}`,
        );
      }
    }
    append('');
  };

  emitNodeGauge('pm2_node_cpu_utilization_percent', 'Host CPU utilization percentage', (h) => h.cpu.usagePercent);
  emitNodeGauge('pm2_node_memory_used_bytes', 'Host RAM used in bytes', (h) => h.memory.used);
  emitNodeGauge('pm2_node_disk_used_bytes', 'Host disk space used in bytes', (h) => h.disk.used);

  return lines.join('\n') + '\n';
};
