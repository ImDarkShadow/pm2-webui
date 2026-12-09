import React from 'react';
import { Zap, Clock, Activity } from 'lucide-react';
import { MetricsAreaChart } from '../../components/charts/MetricsAreaChart.js';

export interface ProcessProbesTabProps {
  readonly processInfo: any;
  readonly procMetricsHistory: any[];
}

export const ProcessProbesTab: React.FC<ProcessProbesTabProps> = ({
  processInfo,
  procMetricsHistory,
}) => {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-4 shadow-sm">
          <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
            <Zap size={14} className="text-sky-500" /> HTTP Throughput
          </span>
          <div className="mt-3 text-2xl font-bold text-zinc-900 dark:text-zinc-100">
            {processInfo?.rps ? `${processInfo.rps} req/min` : '0 req/min'}
          </div>
        </div>

        <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-4 shadow-sm">
          <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
            <Clock size={14} className="text-rose-500" /> Mean Latency
          </span>
          <div className="mt-3 text-2xl font-bold text-zinc-900 dark:text-zinc-100">
            {processInfo?.latencyMs != null ? `${processInfo.latencyMs} ms` : '—'}
          </div>
        </div>

        <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-4 shadow-sm">
          <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
            <Activity size={14} className="text-amber-500" /> Event Loop Delay
          </span>
          <div className="mt-3 text-2xl font-bold text-zinc-900 dark:text-zinc-100">
            {processInfo?.eventLoopDelayMs != null ? `${processInfo.eventLoopDelayMs} ms` : '—'}
          </div>
        </div>

        <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-4 shadow-sm">
          <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
            Active Handles / Reqs
          </span>
          <div className="mt-3 text-2xl font-bold text-zinc-900 dark:text-zinc-100">
            {processInfo?.activeHandles != null ? processInfo.activeHandles : '—'} /{' '}
            {processInfo?.activeRequests != null ? processInfo.activeRequests : '—'}
          </div>
        </div>
      </div>

      {/* Custom Probes Table */}
      <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-5 shadow-sm">
        <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 mb-3">
          Application Probes
        </h2>
        {processInfo?.customProbes && Object.keys(processInfo.customProbes).length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 font-mono text-xs">
            {Object.entries(processInfo.customProbes).map(([k, v]: any) => (
              <div
                key={k}
                className="p-3 bg-zinc-50 dark:bg-zinc-950/60 rounded-lg border border-zinc-200 dark:border-zinc-800 flex justify-between items-center"
              >
                <span className="text-zinc-600 dark:text-zinc-400">{k}</span>
                <span className="font-bold text-zinc-900 dark:text-zinc-100">
                  {v.value} {v.unit || ''}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-zinc-500 py-6 text-center">
            No custom @pm2/io probes detected for this process.
          </div>
        )}
      </div>

      {/* V8 Heap Memory Timeline */}
      <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-5 shadow-sm space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
            <Activity size={16} className="text-purple-500" />
            V8 Heap Allocation & Memory Timeline
          </h2>
          <span className="text-xs font-mono text-zinc-400">MB</span>
        </div>
        <MetricsAreaChart
          data={procMetricsHistory}
          series={[
            { key: 'memory', label: 'RAM RSS', color: '#a855f7', unit: 'MB' },
            { key: 'heapUsed', label: 'V8 Heap Used', color: '#ec4899', unit: 'MB' },
            { key: 'heapTotal', label: 'V8 Heap Total', color: '#38bdf8', unit: 'MB' },
          ]}
          height={200}
          yAxisUnit=" MB"
        />
      </div>
    </div>
  );
};
