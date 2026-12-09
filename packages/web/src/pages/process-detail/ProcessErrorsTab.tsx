import React from 'react';
import { AlertOctagon, RotateCw, CheckCircle2, Flame } from 'lucide-react';

export interface ProcessErrorsTabProps {
  readonly processName: string;
  readonly procErrors: any[];
  readonly procCrashes: any[];
  readonly onRefreshObservability: () => void;
  readonly onSelectErrorTrace: (err: any) => void;
  readonly onResolveProcessError: (errId: string) => void;
}

export const ProcessErrorsTab: React.FC<ProcessErrorsTabProps> = ({
  processName,
  procErrors,
  procCrashes,
  onRefreshObservability,
  onSelectErrorTrace,
  onResolveProcessError,
}) => {
  return (
    <div className="space-y-6">
      {/* 1. Error Traces Table */}
      <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-5 shadow-sm space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
              <AlertOctagon size={16} className="text-rose-500" />
              Exception Groups & Stack Traces ({procErrors.length})
            </h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              Fingerprinted unhandled exceptions detected in {processName}'s logs.
            </p>
          </div>
          <button
            onClick={onRefreshObservability}
            className="p-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 text-xs flex items-center gap-1.5 transition-colors"
          >
            <RotateCw size={13} /> Refresh
          </button>
        </div>

        {procErrors.length === 0 ? (
          <div className="p-8 text-center text-xs text-zinc-400">
            <CheckCircle2 size={24} className="mx-auto text-emerald-500 mb-1.5" />
            No unhandled error traces recorded for {processName}.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-zinc-800 text-zinc-500 dark:text-zinc-400 font-medium">
                  <th className="py-2.5 px-3">Error</th>
                  <th className="py-2.5 px-3">Message</th>
                  <th className="py-2.5 px-3 text-center">Occurrences</th>
                  <th className="py-2.5 px-3">Last Seen</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800/50">
                {procErrors.map((err) => (
                  <tr key={err.id} className="hover:bg-zinc-50/50 dark:hover:bg-zinc-800/20">
                    <td className="py-2.5 px-3 font-mono font-semibold text-rose-600 dark:text-rose-400">
                      {err.errorName || 'Error'}
                      <span className="block text-[10px] text-zinc-400 font-normal">
                        #{(err.fingerprint || err.id)?.slice(0, 8)}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 max-w-sm truncate font-mono text-zinc-700 dark:text-zinc-300">
                      {err.message}
                    </td>
                    <td className="py-2.5 px-3 text-center">
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/20 font-mono">
                        {err.occurrenceCount || 1}x
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-zinc-500 font-mono text-[11px]">
                      {new Date(err.lastSeenAt).toLocaleString([], {
                        dateStyle: 'short',
                        timeStyle: 'short',
                      })}
                    </td>
                    <td className="py-2.5 px-3">
                      {err.status === 'resolved' || err.resolved ? (
                        <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-600">
                          <CheckCircle2 size={11} /> Resolved
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-600">
                          <AlertOctagon size={11} /> Active
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right space-x-2 whitespace-nowrap">
                      <button
                        onClick={() => onSelectErrorTrace(err)}
                        className="px-2 py-1 rounded bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300 font-medium text-xs transition-colors"
                      >
                        Trace
                      </button>
                      {err.status !== 'resolved' && !err.resolved && (
                        <button
                          onClick={() => onResolveProcessError(err.id)}
                          className="px-2 py-1 rounded bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 font-medium text-xs transition-colors"
                        >
                          Resolve
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 2. Process Crash History */}
      <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-5 shadow-sm space-y-4">
        <div>
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
            <Flame size={16} className="text-amber-500" />
            Crash History & Post-Mortems ({procCrashes.length})
          </h2>
          <p className="text-xs text-zinc-500 mt-0.5">
            Sudden exits, SIGSEGV/SIGTERM signals, and surrounding output buffer logs.
          </p>
        </div>

        {procCrashes.length === 0 ? (
          <div className="p-8 text-center text-xs text-zinc-400">
            <CheckCircle2 size={24} className="mx-auto text-emerald-500 mb-1.5" />
            No crash events recorded for {processName}. Process is stable.
          </div>
        ) : (
          <div className="space-y-3">
            {procCrashes.map((crash) => (
              <div
                key={crash.id}
                className="p-4 bg-zinc-50 dark:bg-zinc-950/60 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-3"
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-mono text-zinc-500">
                    {new Date(crash.crashedAt).toLocaleString([], {
                      dateStyle: 'medium',
                      timeStyle: 'medium',
                    })}
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 rounded text-[11px] font-mono bg-rose-500/10 text-rose-600 font-semibold border border-rose-500/20">
                      Exit: {crash.exitCode ?? 'N/A'}
                    </span>
                    {crash.signal && (
                      <span className="px-2 py-0.5 rounded text-[11px] font-mono bg-amber-500/10 text-amber-600 border border-amber-500/20">
                        Signal: {crash.signal}
                      </span>
                    )}
                  </div>
                </div>

                {crash.logsBefore && crash.logsBefore.length > 0 && (
                  <div className="p-2.5 bg-zinc-950 rounded-lg font-mono text-[11px] text-zinc-300 max-h-36 overflow-y-auto space-y-0.5">
                    {crash.logsBefore.map((l: any, i: number) => (
                      <div key={i} className="flex gap-2">
                        <span className="text-zinc-600 select-none shrink-0">{l.stream}</span>
                        <span className={l.stream === 'stderr' ? 'text-rose-400' : 'text-zinc-300'}>
                          {l.message}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
