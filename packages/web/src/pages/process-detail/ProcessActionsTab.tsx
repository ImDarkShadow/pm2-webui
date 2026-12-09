import React from 'react';
import { PlayCircle } from 'lucide-react';

export interface ProcessActionsTabProps {
  readonly processInfo: any;
  readonly actionOutput: string | null;
  readonly onTriggerCustomAction: (actionName: string) => void;
}

export const ProcessActionsTab: React.FC<ProcessActionsTabProps> = ({
  processInfo,
  actionOutput,
  onTriggerCustomAction,
}) => {
  return (
    <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-5 shadow-sm space-y-4">
      <div>
        <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
          <PlayCircle size={16} className="text-sky-500" /> Actions
        </h2>
        <p className="text-xs text-zinc-500 mt-0.5">
          Execute runtime functions exposed by the application via PM2 action triggers.
        </p>
      </div>

      {actionOutput && (
        <div className="p-3 rounded-lg bg-zinc-100 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-800 font-mono text-xs text-zinc-800 dark:text-zinc-200">
          {actionOutput}
        </div>
      )}

      <div className="space-y-2">
        {processInfo?.availableActions && processInfo.availableActions.length > 0 ? (
          processInfo.availableActions.map((actionName: string) => (
            <div
              key={actionName}
              className="flex items-center justify-between p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-800"
            >
              <span className="font-mono text-xs font-semibold text-zinc-900 dark:text-zinc-200">
                {actionName}
              </span>
              <button
                onClick={() => onTriggerCustomAction(actionName)}
                className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium transition-colors shadow-sm cursor-pointer"
              >
                Trigger Action
              </button>
            </div>
          ))
        ) : (
          <div className="text-xs text-zinc-500 py-8 text-center">
            No custom axm actions advertised by this process.
          </div>
        )}
      </div>
    </div>
  );
};
