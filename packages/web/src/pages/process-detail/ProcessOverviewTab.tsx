import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Cpu,
  HardDrive,
  Activity,
  Clock,
  GitBranch,
  BookmarkCheck,
  BookmarkPlus,
  ArrowDownToLine,
  RotateCcw,
  Check,
  Copy,
  ExternalLink,
  User,
  Folder,
} from 'lucide-react';
import { MetricsAreaChart } from '../../components/charts/MetricsAreaChart.js';

export interface ProcessOverviewTabProps {
  readonly processInfo: any;
  readonly procMetricsHistory: any[];
  readonly gitTracked: boolean;
  readonly trackingLoading: boolean;
  readonly gitPullLoading: boolean;
  readonly gitFeedback: { type: 'success' | 'error'; text: string } | null;
  readonly onTrackInDeployments: () => void;
  readonly onProcessGitPull: () => void;
  readonly onOpenRollbackModal: () => void;
  readonly onClearGitFeedback: () => void;
}

export const ProcessOverviewTab: React.FC<ProcessOverviewTabProps> = ({
  processInfo,
  procMetricsHistory,
  gitTracked,
  trackingLoading,
  gitPullLoading,
  gitFeedback,
  onTrackInDeployments,
  onProcessGitPull,
  onOpenRollbackModal,
  onClearGitFeedback,
}) => {
  const [copiedCommit, setCopiedCommit] = useState(false);

  return (
    <div className="space-y-6">
      {/* Quick Metrics Cards */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-zinc-500 dark:text-zinc-400">
            <span>CPU Usage</span>
            <Cpu size={15} />
          </div>
          <div className="mt-3 text-2xl font-bold text-zinc-900 dark:text-zinc-100">
            {processInfo?.monit?.cpu || 0}%
          </div>
        </div>

        <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-zinc-500 dark:text-zinc-400">
            <span>Memory RSS</span>
            <HardDrive size={15} />
          </div>
          <div className="mt-3 text-2xl font-bold text-zinc-900 dark:text-zinc-100">
            {((processInfo?.monit?.memory || 0) / (1024 * 1024)).toFixed(1)} MB
          </div>
        </div>

        <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-zinc-500 dark:text-zinc-400">
            <span>V8 Heap Allocated</span>
            <Activity size={15} />
          </div>
          <div className="mt-3 text-2xl font-bold text-zinc-900 dark:text-zinc-100">
            {processInfo?.heapUsedMb !== undefined ? `${processInfo.heapUsedMb} MB` : 'N/A'}
          </div>
        </div>

        <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-zinc-500 dark:text-zinc-400">
            <span>Restarts & Stability</span>
            <Clock size={15} />
          </div>
          <div className="mt-3 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-zinc-900 dark:text-zinc-100">
              {processInfo?.restarts || 0}
            </span>
            <span className="text-xs text-zinc-500">restarts</span>
          </div>
        </div>
      </div>

      {/* Time Series Area Chart */}
      <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-5 shadow-sm space-y-3">
        <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          Process CPU & Memory Timeline
        </h2>
        <MetricsAreaChart
          data={procMetricsHistory}
          series={[
            { key: 'cpu', label: 'CPU %', color: '#38bdf8', unit: '%' },
            { key: 'memory', label: 'Memory (MB)', color: '#a855f7', unit: 'MB' },
          ]}
          height={220}
        />
      </div>

      {/* Git & Version Control Details (Auto-Detected) */}
      <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-5 shadow-sm space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <GitBranch size={16} className="text-sky-500" />
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Version Control & Git Information
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {processInfo?.git ? (
              <>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                    processInfo.git.isDirty
                      ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20'
                      : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20'
                  }`}
                >
                  {processInfo.git.isDirty ? 'Uncommitted Local Changes' : 'Clean Working Tree'}
                </span>

                {/* Track in Deployments Badge or Button */}
                {gitTracked ? (
                  <Link
                    to="/deployments"
                    className="px-2.5 py-1 rounded bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 text-xs font-semibold flex items-center gap-1.5 transition-colors"
                    title="View registered deployment application"
                  >
                    <BookmarkCheck size={13} />
                    <span>Tracked in Deployments</span>
                    <ExternalLink size={10} />
                  </Link>
                ) : (
                  <button
                    onClick={onTrackInDeployments}
                    disabled={trackingLoading}
                    className="px-2.5 py-1 rounded bg-sky-500/10 hover:bg-sky-500/20 text-sky-600 dark:text-sky-400 border border-sky-500/20 text-xs font-semibold flex items-center gap-1.5 transition-colors"
                    title="Register process into Git Deployments"
                  >
                    <BookmarkPlus size={13} />
                    <span>{trackingLoading ? 'Linking...' : 'Track in Deployments'}</span>
                  </button>
                )}

                {/* Git Pull & Rebase Button */}
                <button
                  onClick={onProcessGitPull}
                  disabled={gitPullLoading}
                  className="px-2.5 py-1 rounded bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 border border-zinc-200 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 transition-colors shadow-2xs"
                  title="Pull latest code from remote and reload process"
                >
                  <ArrowDownToLine
                    size={13}
                    className={gitPullLoading ? 'animate-bounce text-sky-500' : 'text-sky-500'}
                  />
                  <span>{gitPullLoading ? 'Pulling...' : 'Pull & Rebase'}</span>
                </button>

                {/* Rollback Button */}
                <button
                  onClick={onOpenRollbackModal}
                  className="px-2.5 py-1 rounded bg-zinc-100 dark:bg-zinc-800 hover:bg-amber-100 dark:hover:bg-amber-950/40 text-zinc-800 dark:text-zinc-200 hover:text-amber-600 dark:hover:text-amber-400 border border-zinc-200 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 transition-colors shadow-2xs"
                  title="Rollback process to a previous git commit"
                >
                  <RotateCcw size={13} className="text-amber-500" />
                  <span>Rollback...</span>
                </button>
              </>
            ) : (
              <span className="text-[11px] text-zinc-400 font-mono">
                No Git repository detected
              </span>
            )}
          </div>
        </div>

        {/* Git Feedback Alert */}
        {gitFeedback && (
          <div
            className={`p-2.5 rounded-lg text-xs flex items-center justify-between border ${
              gitFeedback.type === 'success'
                ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                : 'bg-rose-500/10 border-rose-500/20 text-rose-700 dark:text-rose-300'
            }`}
          >
            <span>{gitFeedback.text}</span>
            <button
              onClick={onClearGitFeedback}
              className="text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200 ml-2"
            >
              &times;
            </button>
          </div>
        )}

        {processInfo?.git ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div className="space-y-3">
              <div>
                <span className="text-zinc-500 text-[11px] block">Active Branch</span>
                <span className="font-mono font-bold text-zinc-900 dark:text-zinc-100 flex items-center gap-1.5 mt-0.5">
                  <GitBranch size={13} className="text-sky-500" /> {processInfo.git.branch}
                </span>
              </div>

              <div>
                <span className="text-zinc-500 text-[11px] block">Latest Commit Hash</span>
                <div className="flex items-center gap-2 mt-0.5">
                  <span className="font-mono text-zinc-800 dark:text-zinc-200 bg-zinc-100 dark:bg-zinc-800 px-2 py-0.5 rounded">
                    {processInfo.git.commitHash || 'N/A'}
                  </span>
                  {processInfo.git.commitHash && (
                    <button
                      onClick={() => {
                        navigator.clipboard.writeText(processInfo.git.commitHash);
                        setCopiedCommit(true);
                        setTimeout(() => setCopiedCommit(false), 2000);
                      }}
                      className="p-1 text-zinc-400 hover:text-zinc-200"
                      title="Copy Commit SHA"
                    >
                      {copiedCommit ? (
                        <Check size={12} className="text-emerald-500" />
                      ) : (
                        <Copy size={12} />
                      )}
                    </button>
                  )}
                </div>
              </div>

              {processInfo.git.remoteUrl && (() => {
                const candidate = processInfo.git.remoteUrl.replace(
                  /^git@github\.com:/,
                  'https://github.com/',
                );
                const isSafeHttpUrl = /^https?:\/\//i.test(candidate);
                return (
                  <div>
                    <span className="text-zinc-500 text-[11px] block">Remote Origin</span>
                    {isSafeHttpUrl ? (
                      <a
                        href={candidate}
                        target="_blank"
                        rel="noreferrer"
                        className="font-mono text-sky-600 dark:text-sky-400 hover:underline flex items-center gap-1 mt-0.5 truncate"
                      >
                        {processInfo.git.remoteUrl} <ExternalLink size={11} />
                      </a>
                    ) : (
                      <span className="font-mono text-zinc-600 dark:text-zinc-400 block mt-0.5 truncate">
                        {processInfo.git.remoteUrl}
                      </span>
                    )}
                  </div>
                );
              })()}
            </div>

            <div className="space-y-3">
              <div>
                <span className="text-zinc-500 text-[11px] block">Commit Message & Author</span>
                <p className="font-medium text-zinc-800 dark:text-zinc-200 mt-0.5">
                  "{processInfo.git.commitMessage || 'N/A'}"
                </p>
                {processInfo.git.commitAuthor && (
                  <span className="text-[11px] text-zinc-500 flex items-center gap-1 mt-1">
                    <User size={11} /> {processInfo.git.commitAuthor}
                    {processInfo.git.commitDate && (
                      <span className="text-zinc-400 ml-1">
                        •{' '}
                        {new Date(processInfo.git.commitDate).toLocaleString([], {
                          dateStyle: 'medium',
                          timeStyle: 'short',
                        })}
                      </span>
                    )}
                  </span>
                )}
              </div>

              <div>
                <span className="text-zinc-500 text-[11px] block">Working Directory (CWD)</span>
                <span className="font-mono text-[11px] text-zinc-700 dark:text-zinc-300 flex items-center gap-1.5 mt-0.5 truncate">
                  <Folder size={12} className="text-purple-500 shrink-0" />{' '}
                  {processInfo.cwd || processInfo.scriptPath}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="p-3 bg-zinc-50 dark:bg-zinc-950/60 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-500 text-xs flex items-center gap-2">
            <Folder size={14} className="text-zinc-400" />
            <span>
              Working Directory:{' '}
              <code className="font-mono">{processInfo?.cwd || processInfo?.scriptPath || 'Unknown'}</code>
            </span>
          </div>
        )}
      </div>
    </div>
  );
};
