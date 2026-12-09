import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  RotateCw,
  Square,
  Play,
  Cpu,
  ShieldAlert,
  Activity,
  Terminal as TerminalIcon,
  PlayCircle,
  Sliders,
  Copy,
  Check,
  AlertOctagon,
  RotateCcw,
} from 'lucide-react';
import { api } from '../api/client.js';
import { useNodeStore } from '../store/nodeStore.js';
import { usePageVisibility } from '../hooks/usePageVisibility.js';
import { StatusBadge } from '../components/ui/StatusBadge.js';
import { LiveTerminal } from '../components/terminal/LiveTerminal.js';
import { Modal } from '../components/ui/Modal.js';
import { ProcessOverviewTab } from './process-detail/ProcessOverviewTab.js';
import { ProcessProbesTab } from './process-detail/ProcessProbesTab.js';
import { ProcessErrorsTab } from './process-detail/ProcessErrorsTab.js';
import { ProcessActionsTab } from './process-detail/ProcessActionsTab.js';
import { ProcessEnvTab } from './process-detail/ProcessEnvTab.js';

interface ProcessDetailPageProps {
  processName: string;
  onBack: () => void;
}

export const ProcessDetailPage: React.FC<ProcessDetailPageProps> = ({ processName, onBack }) => {
  const { selectedNodeId, nodes } = useNodeStore();
  const isVisible = usePageVisibility();
  const [processInfo, setProcessInfo] = useState<any | null>(null);
  const [activeTab, setActiveTab] = useState<
    'overview' | 'probes' | 'errors' | 'actions' | 'terminal' | 'env'
  >('overview');
  const [envVars, setEnvVars] = useState<Record<string, string>>({});
  const [revealedKeys, setRevealedKeys] = useState<Record<string, string>>({});
  const [actionOutput, setActionOutput] = useState<string | null>(null);
  const [scaleModalOpen, setScaleModalOpen] = useState(false);
  const [targetInstances, setTargetInstances] = useState(1);
  const currentNode = nodes.find((n) => n.id === selectedNodeId);
  const maxCores = Math.max(processInfo?.cpuCores || currentNode?.cpuCores || 1, 1);
  const halfCores = Math.max(Math.floor(maxCores / 2), 1);
  const [loading, setLoading] = useState(true);

  // Live streaming time-series history for charts
  const [procMetricsHistory, setProcMetricsHistory] = useState<any[]>([]);
  // Process-specific Error Traces & Crash Dumps
  const [procErrors, setProcErrors] = useState<any[]>([]);
  const [procCrashes, setProcCrashes] = useState<any[]>([]);
  const [selectedErrorTrace, setSelectedErrorTrace] = useState<any | null>(null);
  const [copiedStack, setCopiedStack] = useState(false);

  // Process Git Management & Deployments
  const [gitTracked, setGitTracked] = useState(false);
  const [, setGitApp] = useState<any | null>(null);
  const [trackingLoading, setTrackingLoading] = useState(false);
  const [gitPullLoading, setGitPullLoading] = useState(false);
  const [rollbackModalOpen, setRollbackModalOpen] = useState(false);
  const [rollbackLoading, setRollbackLoading] = useState(false);
  const [commitsList, setCommitsList] = useState<any[]>([]);
  const [commitsLoading, setCommitsLoading] = useState(false);
  const [selectedCommitHash, setSelectedCommitHash] = useState('');
  const [customCommitHash, setCustomCommitHash] = useState('');
  const [gitFeedback, setGitFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadHistoricalMetrics = async () => {
    if (!selectedNodeId) return;
    try {
      const now = Date.now();
      const past24h = now - 24 * 60 * 60 * 1000;
      const resp = await api.getProcessMetrics(selectedNodeId, processName, past24h, now, 500);
      const data = Array.isArray(resp) ? resp : (resp?.history || []);
      if (Array.isArray(data) && data.length > 0) {
        const formatted = data.map((m: any) => {
          const d = new Date(m.timestamp);
          return {
            time: d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            rawTimestamp: m.timestamp,
            cpu: m.cpu ?? m.cpuPercent ?? 0,
            memory: Math.round((m.memoryBytes || 0) / (1024 * 1024)),
            heapUsed: m.heapUsedMb ?? (m.heapUsed ? Math.round(m.heapUsed / (1024 * 1024)) : undefined),
            heapTotal: m.heapTotalMb ?? (m.heapTotal ? Math.round(m.heapTotal / (1024 * 1024)) : undefined),
            eventLoop: m.eventLoopDelayMs ?? 0,
            rps: m.rps ?? 0,
            latency: m.latencyMs ?? 0,
          };
        });
        setProcMetricsHistory(formatted);
      }
    } catch (err) {
      console.error('Failed to load historical process metrics', err);
    }
  };

  const loadProcessObservability = async () => {
    if (!selectedNodeId) return;
    try {
      const [errs, crs] = await Promise.all([
        api.getErrorTraces(selectedNodeId, { processName, limit: 50 }).catch(() => []),
        api.getCrashes(selectedNodeId, processName, 20).catch(() => []),
      ]);
      setProcErrors(Array.isArray(errs) ? errs : []);
      setProcCrashes(Array.isArray(crs) ? crs : []);
    } catch (e) {
      console.error('Failed to load process errors/crashes', e);
    }
  };

  const handleResolveProcessError = async (errorId: string) => {
    if (!selectedNodeId) return;
    try {
      await api.resolveErrorTrace(selectedNodeId, errorId);
      setProcErrors((prev) =>
        prev.map((t) => (t.id === errorId ? { ...t, status: 'resolved', resolved: true, resolvedAt: Date.now() } : t)),
      );
      if (selectedErrorTrace?.id === errorId) {
        setSelectedErrorTrace((prev: any) => ({ ...prev, status: 'resolved', resolved: true, resolvedAt: Date.now() }));
      }
    } catch (err: any) {
      alert(`Failed to resolve error: ${err.message}`);
    }
  };

  const loadDetails = async () => {
    if (!selectedNodeId) return;
    try {
      const procs = await api.getProcesses(selectedNodeId);
      const found = procs.find((p: any) => p.name === processName);
      if (found) {
        setProcessInfo(found);
        setTargetInstances(found.instances || 2);

        const nowStr = new Date().toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
        const memMb = Math.round((found.monit?.memory || 0) / (1024 * 1024));

        setProcMetricsHistory((prev) => {
          const point = {
            time: nowStr,
            rawTimestamp: Date.now(),
            cpu: found.monit?.cpu || 0,
            memory: memMb,
            heapUsed: found.heapUsedMb,
            heapTotal: found.heapTotalMb,
            rps: found.rps || 0,
            eventLoop: found.eventLoopDelayMs ?? 0,
          };

          if (prev.length === 0) {
            return [{ ...point, time: 'Start' }, point];
          }
          return [...prev, point].slice(-60);
        });
      }

      const envData = await api
        .getProcessEnv(selectedNodeId, processName)
        .catch(() => ({ env: {} }));
      setEnvVars(envData.env || {});
    } catch (err) {
      console.error('Failed to load process details', err);
    } finally {
      setLoading(false);
    }
  };

  const checkGitStatus = async () => {
    if (!selectedNodeId) return;
    try {
      const res = await api.getProcessGitStatus(selectedNodeId, processName);
      setGitTracked(Boolean(res.isTracked));
      setGitApp(res.gitApp || null);
    } catch {
      // Ignored
    }
  };

  const handleTrackInDeployments = async () => {
    if (!selectedNodeId) return;
    setTrackingLoading(true);
    setGitFeedback(null);
    try {
      const res = await api.trackProcessInDeployments(selectedNodeId, processName);
      setGitTracked(true);
      setGitApp(res.app);
      setGitFeedback({
        type: 'success',
        text: res.alreadyTracked
          ? 'Process is already tracked in Git Deployments.'
          : 'Process successfully linked to Git Deployments!',
      });
    } catch (err: any) {
      setGitFeedback({ type: 'error', text: `Failed to link deployments: ${err.message}` });
    } finally {
      setTrackingLoading(false);
    }
  };

  const handleProcessGitPull = async () => {
    if (!selectedNodeId) return;
    setGitPullLoading(true);
    setGitFeedback(null);
    try {
      await api.processGitPull(selectedNodeId, processName, true);
      setGitFeedback({
        type: 'success',
        text: 'Git pull & rebase completed. Process reloaded with latest code.',
      });
      await loadDetails();
      await checkGitStatus();
    } catch (err: any) {
      setGitFeedback({ type: 'error', text: `Git pull failed: ${err.message}` });
    } finally {
      setGitPullLoading(false);
    }
  };

  const handleOpenRollbackModal = async () => {
    if (!selectedNodeId) return;
    setRollbackModalOpen(true);
    setCommitsLoading(true);
    setSelectedCommitHash('');
    setCustomCommitHash('');
    try {
      const res = await api.getProcessGitCommits(selectedNodeId, processName, 20);
      const commits = res.commits || [];
      setCommitsList(commits);
      if (commits.length > 1) {
        setSelectedCommitHash(commits[1].hash);
      }
    } catch {
      setCommitsList([]);
    } finally {
      setCommitsLoading(false);
    }
  };

  const handleExecuteRollback = async () => {
    if (!selectedNodeId) return;
    const targetHash = (customCommitHash || selectedCommitHash).trim();
    if (!targetHash) return;

    setRollbackLoading(true);
    try {
      await api.processGitRollback(selectedNodeId, processName, targetHash);
      setRollbackModalOpen(false);
      setGitFeedback({
        type: 'success',
        text: `Rollback to ${targetHash.slice(0, 7)} successful. Process reloaded.`,
      });
      await loadDetails();
      await checkGitStatus();
    } catch (err: any) {
      alert(`Rollback failed: ${err.message}`);
    } finally {
      setRollbackLoading(false);
    }
  };

  useEffect(() => {
    loadHistoricalMetrics();
    loadProcessObservability();
    checkGitStatus();
  }, [selectedNodeId, processName]);

  useEffect(() => {
    if (!isVisible) return;
    loadDetails();
    const interval = setInterval(loadDetails, 4000);
    return () => clearInterval(interval);
  }, [selectedNodeId, processName, isVisible]);

  const handleRevealKey = async (key: string) => {
    if (!selectedNodeId) return;
    try {
      const res = await api.revealProcessEnvKey(selectedNodeId, processName, key);
      setRevealedKeys((prev) => ({ ...prev, [key]: res.value }));
    } catch (err: any) {
      alert(`Failed to reveal secret: ${err.message}`);
    }
  };

  const handleMaskKey = (key: string) => {
    setRevealedKeys((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleAction = async (action: string) => {
    if (!selectedNodeId || !processInfo) return;
    try {
      await api.executeProcessAction(selectedNodeId, action, processInfo.pmId);
      await loadDetails();
    } catch (err: any) {
      alert(`Action failed: ${err.message}`);
    }
  };

  const handleTriggerCustomAction = async (actionName: string) => {
    if (!selectedNodeId || !processInfo) return;
    try {
      const res = await api.triggerProcessAction(selectedNodeId, processInfo.pmId, actionName);
      setActionOutput(`Action '${actionName}' completed: ${JSON.stringify(res.result || res)}`);
    } catch (err: any) {
      setActionOutput(`Action '${actionName}' failed: ${err.message}`);
    }
  };

  const handleScale = async () => {
    if (!selectedNodeId) return;
    try {
      await api.scaleProcess(selectedNodeId, processName, targetInstances);
      setScaleModalOpen(false);
      await loadDetails();
    } catch (err: any) {
      alert(`Scale failed: ${err.message}`);
    }
  };

  if (!processInfo && !loading) {
    return (
      <div className="space-y-4">
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200"
        >
          <ArrowLeft size={14} /> Back to Processes
        </button>
        <div className="p-8 text-center text-zinc-500 text-sm">
          Process '{processName}' not found.
        </div>
      </div>
    );
  }

  return (
    <div className="w-full space-y-4 sm:space-y-6">
      {/* Top Breadcrumb & Action Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-1 border-b border-zinc-200/60 dark:border-zinc-800/60">
        <div className="flex items-center gap-3">
          <button
            onClick={onBack}
            className="p-1.5 rounded-lg bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200 transition-colors shadow-2xs"
          >
            <ArrowLeft size={16} />
          </button>
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-xl font-bold text-zinc-900 dark:text-zinc-100 tracking-tight">
                {processName}
              </h1>
              {processInfo && <StatusBadge status={processInfo.status} />}
            </div>
            <span className="text-xs text-zinc-500 font-mono">
              PM_ID: #{processInfo?.pmId} • PID: {processInfo?.pid || '-'} • Mode:{' '}
              {processInfo?.execMode || 'fork_mode'}
            </span>
          </div>
        </div>

        {/* Action Controls */}
        {processInfo && (
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                setTargetInstances(Math.min(processInfo.instances || 1, maxCores));
                setScaleModalOpen(true);
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-800 dark:text-zinc-200 transition-colors shadow-sm"
            >
              <Sliders size={13} /> Scale ({processInfo.instances || 1}x)
            </button>
            <button
              onClick={() => handleAction('restart')}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-800 dark:text-zinc-200 transition-colors shadow-sm"
            >
              <RotateCw size={13} /> Restart
            </button>
            {processInfo.status === 'online' ? (
              <button
                onClick={() => handleAction('stop')}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-amber-600 dark:text-amber-300 transition-colors shadow-sm"
              >
                <Square size={13} /> Stop
              </button>
            ) : (
              <button
                onClick={() => handleAction('start')}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-emerald-600 dark:text-emerald-300 transition-colors shadow-sm"
              >
                <Play size={13} /> Start
              </button>
            )}
          </div>
        )}
      </div>

      {/* Tab Navigation Bar */}
      <div className="flex items-center gap-1 border-b border-zinc-200 dark:border-zinc-800 pb-2 overflow-x-auto">
        {[
          { id: 'overview', label: 'Resource Overview', icon: Cpu },
          { id: 'probes', label: 'Telemetry & Probes', icon: Activity },
          { id: 'errors', label: 'Errors & Crashes', icon: AlertOctagon },
          { id: 'actions', label: 'Custom PM2 Actions', icon: PlayCircle },
          { id: 'terminal', label: 'Live Console Stream', icon: TerminalIcon },
          { id: 'env', label: 'Environment & Secrets', icon: ShieldAlert },
        ].map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as any)}
              className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                isActive
                  ? 'bg-zinc-200 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-semibold shadow-sm'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'
              }`}
            >
              <Icon size={14} />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab 1: Overview */}
      {activeTab === 'overview' && (
        <ProcessOverviewTab
          processInfo={processInfo}
          procMetricsHistory={procMetricsHistory}
          gitTracked={gitTracked}
          trackingLoading={trackingLoading}
          gitPullLoading={gitPullLoading}
          gitFeedback={gitFeedback}
          onTrackInDeployments={handleTrackInDeployments}
          onProcessGitPull={handleProcessGitPull}
          onOpenRollbackModal={handleOpenRollbackModal}
          onClearGitFeedback={() => setGitFeedback(null)}
        />
      )}

      {/* Tab 2: Custom Probes & Metrics */}
      {activeTab === 'probes' && (
        <ProcessProbesTab
          processInfo={processInfo}
          procMetricsHistory={procMetricsHistory}
        />
      )}

      {/* Tab 3: Process Errors & Crashes */}
      {activeTab === 'errors' && (
        <ProcessErrorsTab
          processName={processName}
          procErrors={procErrors}
          procCrashes={procCrashes}
          onRefreshObservability={loadProcessObservability}
          onSelectErrorTrace={(err) => setSelectedErrorTrace(err)}
          onResolveProcessError={handleResolveProcessError}
        />
      )}

      {/* Tab 4: Custom Actions */}
      {activeTab === 'actions' && (
        <ProcessActionsTab
          processInfo={processInfo}
          actionOutput={actionOutput}
          onTriggerCustomAction={handleTriggerCustomAction}
        />
      )}

      {/* Tab 5: Live Terminal */}
      {activeTab === 'terminal' && selectedNodeId && (
        <LiveTerminal nodeId={selectedNodeId} processName={processName} height="h-[28rem]" />
      )}

      {/* Tab 6: Environment & Secrets */}
      {activeTab === 'env' && (
        <ProcessEnvTab
          envVars={envVars}
          revealedKeys={revealedKeys}
          onRevealKey={handleRevealKey}
          onMaskKey={handleMaskKey}
        />
      )}

      {/* Scale Modal */}
      {scaleModalOpen && (
        <Modal
          isOpen={true}
          onClose={() => setScaleModalOpen(false)}
          title={`Scale '${processName}' Cluster Instances`}
        >
          <div className="space-y-4 text-xs">
            <p className="text-zinc-600 dark:text-zinc-400">
              Zero-downtime cluster scaling adjusts parallel PM2 worker instances. To maximize throughput and avoid CPU thread contention, scaling is bounded by the host's available physical CPU cores.
            </p>

            {/* Host Hardware Capacity Indicator */}
            <div className="flex items-center justify-between p-2.5 bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 rounded-lg text-sky-800 dark:text-sky-300">
              <div className="flex items-center gap-2">
                <Cpu size={15} className="text-sky-600 dark:text-sky-400" />
                <span className="font-medium">Host CPU Core Limit</span>
              </div>
              <span className="font-mono font-bold text-xs bg-sky-100 dark:bg-sky-900/60 px-2 py-0.5 rounded text-sky-900 dark:text-sky-200">
                {maxCores} {maxCores === 1 ? 'core' : 'cores'} available
              </span>
            </div>

            <div className="p-4 bg-zinc-100 dark:bg-zinc-950 rounded-lg border border-zinc-200 dark:border-zinc-800 space-y-3">
              <div className="flex items-center justify-between font-medium">
                <span className="text-zinc-700 dark:text-zinc-300">Target Instances:</span>
                <span className="text-base font-bold font-mono text-sky-600 dark:text-sky-400">
                  {targetInstances} / {maxCores} {maxCores === 1 ? 'instance' : 'instances'}
                </span>
              </div>
              <input
                type="range"
                min="1"
                max={maxCores}
                value={Math.min(targetInstances, maxCores)}
                onChange={(e) => setTargetInstances(Number(e.target.value))}
                className="w-full accent-sky-500 cursor-pointer"
                disabled={maxCores <= 1}
              />

              {/* Quick Preset Buttons */}
              <div className="flex items-center gap-2 pt-1">
                <span className="text-[10px] text-zinc-500 uppercase tracking-wider font-semibold">Presets:</span>
                <button
                  type="button"
                  onClick={() => setTargetInstances(1)}
                  className={`px-2.5 py-1 text-xs rounded border transition-colors ${
                    targetInstances === 1
                      ? 'bg-sky-500 text-white border-sky-600 font-medium'
                      : 'border-zinc-300 dark:border-zinc-700 hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300'
                  }`}
                >
                  1 (Single)
                </button>
                {maxCores > 2 && (
                  <button
                    type="button"
                    onClick={() => setTargetInstances(halfCores)}
                    className={`px-2.5 py-1 text-xs rounded border transition-colors ${
                      targetInstances === halfCores
                        ? 'bg-sky-500 text-white border-sky-600 font-medium'
                        : 'border-zinc-300 dark:border-zinc-700 hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300'
                    }`}
                  >
                    Half ({halfCores} cores)
                  </button>
                )}
                {maxCores > 1 && (
                  <button
                    type="button"
                    onClick={() => setTargetInstances(maxCores)}
                    className={`px-2.5 py-1 text-xs rounded border transition-colors ${
                      targetInstances === maxCores
                        ? 'bg-sky-500 text-white border-sky-600 font-medium'
                        : 'border-zinc-300 dark:border-zinc-700 hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300'
                    }`}
                  >
                    Max ({maxCores} cores)
                  </button>
                )}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                onClick={() => setScaleModalOpen(false)}
                className="px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 text-xs font-medium"
              >
                Cancel
              </button>
              <button
                onClick={handleScale}
                className="px-4 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium shadow-sm"
              >
                Apply Scale
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Error Trace Detail Modal */}
      {selectedErrorTrace && (
        <Modal
          isOpen={Boolean(selectedErrorTrace)}
          onClose={() => setSelectedErrorTrace(null)}
          title={`Error Details: ${selectedErrorTrace.errorName || 'Unhandled Exception'}`}
          maxWidth="max-w-3xl"
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 p-3 bg-zinc-50 dark:bg-zinc-950/60 rounded-lg border border-zinc-200 dark:border-zinc-800">
              <div className="space-y-1 font-mono text-xs">
                <div>
                  <span className="text-zinc-400">Process:</span>{' '}
                  <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                    {selectedErrorTrace.processName} (#{selectedErrorTrace.pmId})
                  </span>
                </div>
                <div>
                  <span className="text-zinc-400">Fingerprint:</span>{' '}
                  <span className="text-zinc-600 dark:text-zinc-400">
                    {selectedErrorTrace.fingerprint || selectedErrorTrace.id}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/20 font-mono">
                  {selectedErrorTrace.occurrenceCount || 1} Occurrences
                </span>
                {selectedErrorTrace.status !== 'resolved' && !selectedErrorTrace.resolved && (
                  <button
                    onClick={() => handleResolveProcessError(selectedErrorTrace.id)}
                    className="px-3 py-1 rounded-lg bg-emerald-600 text-white hover:bg-emerald-500 text-xs font-medium transition-colors"
                  >
                    Mark Resolved
                  </button>
                )}
              </div>
            </div>

            <div className="space-y-1">
              <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                Exception Message:
              </span>
              <div className="p-3 bg-rose-500/5 dark:bg-rose-500/10 border border-rose-500/20 rounded-lg font-mono text-xs text-rose-700 dark:text-rose-300 select-text">
                {selectedErrorTrace.message}
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Stack Trace:
                </span>
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(selectedErrorTrace.stackTrace || '');
                    setCopiedStack(true);
                    setTimeout(() => setCopiedStack(false), 2000);
                  }}
                  className="flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200"
                >
                  {copiedStack ? (
                    <Check size={12} className="text-emerald-500" />
                  ) : (
                    <Copy size={12} />
                  )}
                  <span>{copiedStack ? 'Copied' : 'Copy Stack Trace'}</span>
                </button>
              </div>
              <pre className="p-4 bg-zinc-950 text-zinc-300 rounded-lg font-mono text-xs overflow-x-auto max-h-72 select-text border border-zinc-800">
                {selectedErrorTrace.stackTrace || 'No stack trace available.'}
              </pre>
            </div>

            {selectedErrorTrace.contextLogs && selectedErrorTrace.contextLogs.length > 0 && (
              <div className="space-y-1">
                <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Surrounding Context Logs:
                </span>
                <div className="p-3 bg-zinc-950 rounded-lg font-mono text-[11px] text-zinc-300 max-h-48 overflow-y-auto space-y-1 border border-zinc-800">
                  {selectedErrorTrace.contextLogs.map((log: any, idx: number) => (
                    <div key={idx} className="flex gap-2">
                      <span className="text-zinc-500 select-none">
                        {new Date(log.timestamp).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                        })}
                      </span>
                      <span
                        className={log.stream === 'stderr' ? 'text-rose-400' : 'text-zinc-300'}
                      >
                        {log.message}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {/* Git Rollback Modal */}
      {rollbackModalOpen && (
        <Modal
          isOpen={true}
          onClose={() => setRollbackModalOpen(false)}
          title={`Rollback "${processName}" to a Commit`}
        >
          <div className="space-y-4 text-xs">
            <p className="text-zinc-600 dark:text-zinc-400">
              Select a previous commit from Git history to hard-reset the process working directory and restart it.
            </p>

            {commitsLoading ? (
              <div className="p-8 text-center text-zinc-400 flex flex-col items-center gap-2">
                <RotateCw size={18} className="animate-spin" />
                <span>Fetching commit history...</span>
              </div>
            ) : commitsList.length === 0 ? (
              <div className="p-4 bg-zinc-50 dark:bg-zinc-950 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-500 text-center">
                No commit history found via git log.
              </div>
            ) : (
              <div className="max-h-60 overflow-y-auto space-y-2 pr-1 divide-y divide-zinc-100 dark:divide-zinc-800/60 border border-zinc-200 dark:border-zinc-800 rounded-lg p-2 bg-zinc-50/50 dark:bg-zinc-950/40">
                {commitsList.map((c, index) => {
                  const isCurrent = index === 0;
                  const isSelected = selectedCommitHash === c.hash;
                  return (
                    <div
                      key={c.hash}
                      onClick={() => {
                        setSelectedCommitHash(c.hash);
                        setCustomCommitHash('');
                      }}
                      className={`pt-2 first:pt-0 pb-2 cursor-pointer flex items-start gap-2.5 transition-colors rounded px-2 ${
                        isSelected
                          ? 'bg-amber-500/15 border-amber-500/30'
                          : 'hover:bg-zinc-100 dark:hover:bg-zinc-800/40'
                      }`}
                    >
                      <input
                        type="radio"
                        name="selectedCommit"
                        checked={isSelected}
                        onChange={() => {
                          setSelectedCommitHash(c.hash);
                          setCustomCommitHash('');
                        }}
                        className="mt-1 text-amber-500 focus:ring-amber-400"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-bold text-zinc-900 dark:text-zinc-100 bg-zinc-200 dark:bg-zinc-800 px-1.5 py-0.5 rounded text-[11px]">
                            {c.shortHash}
                          </span>
                          {isCurrent && (
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-sky-500/20 text-sky-600 dark:text-sky-300">
                              Current HEAD
                            </span>
                          )}
                          <span className="text-zinc-400 text-[10px]">
                            {new Date(c.date).toLocaleString([], {
                              dateStyle: 'short',
                              timeStyle: 'short',
                            })}
                          </span>
                        </div>
                        <p className="text-zinc-800 dark:text-zinc-200 font-medium truncate mt-1">
                          {c.message}
                        </p>
                        <span className="text-[10px] text-zinc-400">By {c.author}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Custom Commit Input */}
            <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 space-y-1">
              <label className="text-[11px] font-medium text-zinc-700 dark:text-zinc-300 block">
                Or specify target commit hash / tag manually:
              </label>
              <input
                type="text"
                value={customCommitHash}
                onChange={(e) => {
                  setCustomCommitHash(e.target.value);
                  setSelectedCommitHash('');
                }}
                placeholder="e.g. 9f4a12c or full 40-char SHA"
                className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs font-mono text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-zinc-200 dark:border-zinc-800">
              <button
                onClick={() => setRollbackModalOpen(false)}
                disabled={rollbackLoading}
                className="px-3 py-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300 text-xs font-medium transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleExecuteRollback}
                disabled={rollbackLoading || (!selectedCommitHash && !customCommitHash.trim())}
                className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white text-xs font-medium transition-colors flex items-center gap-1.5 shadow-sm"
              >
                {rollbackLoading ? <RotateCw size={13} className="animate-spin" /> : <RotateCcw size={13} />}
                Confirm Rollback
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};
