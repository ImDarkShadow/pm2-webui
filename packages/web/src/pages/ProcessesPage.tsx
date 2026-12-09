import React, { useEffect, useState } from 'react';
import {
  Square,
  RotateCw,
  Zap,
  Search,
  ExternalLink,
  Layers,
  LayoutGrid,
  List,
  Server,
  Cpu,
  Trash2,
} from 'lucide-react';
import { api } from '../api/client.js';
import { useNodeStore } from '../store/nodeStore.js';
import { usePreferencesStore } from '../store/preferencesStore.js';
import { usePageVisibility } from '../hooks/usePageVisibility.js';
import { ClusterProcessInfo } from '@pm2-webui/shared';
import { ProcessCard } from '../components/processes/ProcessCard.js';
import { ProcessLogsDrawer } from '../components/processes/ProcessLogsDrawer.js';
import { Modal } from '../components/ui/Modal.js';
import { StatusBadge } from '../components/ui/StatusBadge.js';
import { NodeScopeBar } from '../components/ui/NodeScopeBar.js';
import { ConfirmDialog } from '../components/ui/ConfirmDialog.js';
import { formatUptime } from '../utils/format.js';

export interface ProcessesPageProps {
  readonly onSelectProcess: (procName: string) => void;
}

export const ProcessesPage: React.FC<ProcessesPageProps> = ({ onSelectProcess }) => {
  const { nodes, selectedNodeId, setSelectedNodeId } = useNodeStore();
  const {
    processViewMode,
    setProcessViewMode,
    selectedNodeFilter,
    setSelectedNodeFilter,
    density,
  } = usePreferencesStore();
  const isVisible = usePageVisibility();

  const [processes, setProcesses] = useState<ClusterProcessInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [namespaceFilter, setNamespaceFilter] = useState('all');
  const [confirmConfig, setConfirmConfig] = useState<{
    isOpen: boolean;
    title: string;
    message: string | React.ReactNode;
    confirmLabel?: string;
    variant?: 'danger' | 'warning' | 'info';
    onConfirm: () => void;
  }>({
    isOpen: false,
    title: '',
    message: '',
    onConfirm: () => {},
  });
  const [selectedTargets, setSelectedTargets] = useState<
    { nodeId: string; pmId: number | string }[]
  >([]);
  const [scalingProc, setScalingProc] = useState<ClusterProcessInfo | null>(null);
  const [targetInstances, setTargetInstances] = useState<number>(1);
  const scalingNode = scalingProc ? nodes.find((n) => n.id === scalingProc.nodeId) : undefined;
  const maxCores = Math.max(scalingProc?.cpuCores || scalingNode?.cpuCores || 1, 1);
  const halfCores = Math.max(Math.floor(maxCores / 2), 1);
  const [activeLogsProc, setActiveLogsProc] = useState<ClusterProcessInfo | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Pagination for high-scale clusters
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 48;

  const loadProcesses = async () => {
    // Optimization: Skip fetching if tab is hidden/minimized
    if (!isVisible) return;

    try {
      if (selectedNodeFilter === 'all' || !selectedNodeId) {
        const allProcs = await api.getAllProcesses();
        setProcesses(allProcs || []);
      } else {
        const nodeProcs = await api.getProcesses(selectedNodeId);
        const node = nodes.find((n) => n.id === selectedNodeId);
        const formatted: ClusterProcessInfo[] = (nodeProcs || []).map((p: any) => ({
          ...p,
          nodeId: selectedNodeId,
          nodeHostname: node?.hostname || 'local',
          nodeIp: node?.ipAddress || '127.0.0.1',
        }));
        setProcesses(formatted);
      }
    } catch (err: any) {
      console.error('Failed to load processes', err);
    }
  };

  useEffect(() => {
    setLoading(true);
    loadProcesses().finally(() => setLoading(false));

    const interval = setInterval(loadProcesses, 4000);
    return () => clearInterval(interval);
  }, [selectedNodeFilter, selectedNodeId, isVisible]);

  // Optimistic UI Action Dispatcher with Rollback
  const executeAction = async (
    action: 'start' | 'stop' | 'restart' | 'reload' | 'delete',
    target: string | number,
    nodeId: string,
  ) => {
    const previousProcesses = [...processes];

    // Optimistic Update
    setProcesses((prev) =>
      action === 'delete'
        ? prev.filter((p) => !(p.nodeId === nodeId && p.pmId === target))
        : prev.map((p) =>
            p.nodeId === nodeId && p.pmId === target
              ? { ...p, status: action === 'stop' ? 'stopped' : 'online' }
              : p,
          ),
    );

    try {
      await api.executeProcessAction(nodeId, action, target);
      setFeedback(`Action '${action}' executed successfully on ${target}`);
      await loadProcesses();
    } catch (err: any) {
      // Auto Rollback on Failure
      setProcesses(previousProcesses);
      setFeedback(`Failed to execute '${action}': ${err.message}`);
    }
  };

  const handleAction = async (
    action: 'start' | 'stop' | 'restart' | 'reload' | 'delete',
    target: string | number,
    nodeId: string,
  ) => {
    const proc = processes.find((p) => p.nodeId === nodeId && p.pmId === target);
    const procName = proc?.name || `Process #${target}`;

    if (action === 'delete') {
      setConfirmConfig({
        isOpen: true,
        title: `Delete '${procName}'`,
        message: `Are you sure you want to delete process #${target} (${procName}) from node ${nodeId}? This removes it from PM2 management.`,
        confirmLabel: 'Delete Process',
        variant: 'danger',
        onConfirm: () => {
          setConfirmConfig((prev) => ({ ...prev, isOpen: false }));
          executeAction('delete', target, nodeId);
        },
      });
      return;
    }

    if (action === 'stop') {
      setConfirmConfig({
        isOpen: true,
        title: `Stop '${procName}'`,
        message: `Are you sure you want to stop '${procName}'? It will halt execution and cease processing traffic until restarted.`,
        confirmLabel: 'Stop Process',
        variant: 'danger',
        onConfirm: () => {
          setConfirmConfig((prev) => ({ ...prev, isOpen: false }));
          executeAction('stop', target, nodeId);
        },
      });
      return;
    }

    await executeAction(action, target, nodeId);
  };

  // Cross-Node Batch Action Dispatcher
  const handleBatchAction = async (action: 'start' | 'stop' | 'restart' | 'reload' | 'delete') => {
    if (selectedTargets.length === 0) return;
    const previousProcesses = [...processes];

    try {
      const res = await api.batchProcessActionCrossNode(action, selectedTargets);
      setFeedback(
        `Batch action '${action}' completed: ${res.successful?.length || 0} successful, ${
          res.failed?.length || 0
        } failed`,
      );
      setSelectedTargets([]);
      await loadProcesses();
    } catch (err: any) {
      setProcesses(previousProcesses);
      setFeedback(`Batch action failed: ${err.message}`);
    }
  };

  const requestBatchAction = (action: 'start' | 'stop' | 'restart' | 'reload' | 'delete') => {
    if (selectedTargets.length === 0) return;

    if (action === 'delete' || action === 'stop') {
      setConfirmConfig({
        isOpen: true,
        title: `Batch ${action === 'delete' ? 'Delete' : 'Stop'} (${selectedTargets.length} processes)`,
        message: `Are you sure you want to ${action} ${selectedTargets.length} selected process(es) across the cluster?`,
        confirmLabel: `${action === 'delete' ? 'Delete' : 'Stop'} All`,
        variant: 'danger',
        onConfirm: () => {
          setConfirmConfig((prev) => ({ ...prev, isOpen: false }));
          handleBatchAction(action);
        },
      });
      return;
    }

    handleBatchAction(action);
  };

  const handleScale = async () => {
    if (!scalingProc) return;
    try {
      await api.scaleProcess(scalingProc.nodeId, scalingProc.name, targetInstances);
      setFeedback(`Scaled '${scalingProc.name}' to ${targetInstances} instances`);
      setScalingProc(null);
      await loadProcesses();
    } catch (err: any) {
      setFeedback(`Scale failed: ${err.message}`);
    }
  };

  const toggleSelectTarget = (nodeId: string, pmId: number | string) => {
    const exists = selectedTargets.some((t) => t.nodeId === nodeId && t.pmId === pmId);
    if (exists) {
      setSelectedTargets(selectedTargets.filter((t) => !(t.nodeId === nodeId && t.pmId === pmId)));
    } else {
      setSelectedTargets([...selectedTargets, { nodeId, pmId }]);
    }
  };

  // Unique namespaces across loaded processes
  const namespaces = Array.from(
    new Set(
      processes
        .map((p) => p.namespace || (p as any).pm2_env?.namespace || 'default')
        .filter(Boolean),
    ),
  ).sort();

  // Filtering
  const filteredProcesses = processes.filter((proc) => {
    const matchesSearch =
      proc.name.toLowerCase().includes(search.toLowerCase()) ||
      String(proc.pmId).includes(search) ||
      proc.nodeHostname?.toLowerCase().includes(search.toLowerCase()) ||
      proc.git?.branch?.toLowerCase().includes(search.toLowerCase());

    const matchesStatus = statusFilter === 'all' || proc.status === statusFilter;
    const procNs = proc.namespace || (proc as any).pm2_env?.namespace || 'default';
    const matchesNamespace = namespaceFilter === 'all' || procNs === namespaceFilter;
    return matchesSearch && matchesStatus && matchesNamespace;
  });

  // Reset pagination whenever filters change
  useEffect(() => {
    setCurrentPage(1);
  }, [search, statusFilter, namespaceFilter, selectedNodeFilter, selectedNodeId]);

  const totalPages = Math.ceil(filteredProcesses.length / pageSize) || 1;
  const paginatedProcesses = filteredProcesses.slice(
    (currentPage - 1) * pageSize,
    currentPage * pageSize,
  );

  const isAllSelected =
    filteredProcesses.length > 0 &&
    filteredProcesses.every((p) =>
      selectedTargets.some((t) => t.nodeId === p.nodeId && t.pmId === p.pmId),
    );

  const toggleSelectAll = () => {
    if (isAllSelected) {
      setSelectedTargets([]);
    } else {
      setSelectedTargets(filteredProcesses.map((p) => ({ nodeId: p.nodeId, pmId: p.pmId })));
    }
  };

  const isCompact = (density as any) === 'compact';

  return (
    <div className={`w-full ${isCompact ? 'space-y-3 sm:space-y-4' : 'space-y-5'}`}>
      {/* Cluster Node Scope Indicator */}
      <NodeScopeBar className="shadow-xs" />

      {/* Header & View Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-1 border-b border-zinc-200/60 dark:border-zinc-800/60">
        <div>
          <h1 className="text-lg sm:text-xl font-bold text-zinc-900 dark:text-zinc-100 tracking-tight flex items-center gap-2">
            <Layers size={18} className="text-emerald-500" /> Cluster Processes
          </h1>
          <p className="text-xs text-zinc-500 mt-0.5">
            {filteredProcesses.length} processes across{' '}
            {selectedNodeFilter === 'all' ? 'all cluster nodes' : 'selected node'}
          </p>
        </div>

        {/* View Mode & Node Filter Switches */}
        <div className="flex items-center gap-2">
          {/* Node Filter Selector */}
          <div className="flex items-center gap-1.5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg px-2.5 py-1 text-xs shadow-2xs">
            <Server size={13} className="text-zinc-400" />
            <select
              value={selectedNodeFilter}
              onChange={(e) => {
                const val = e.target.value;
                setSelectedNodeFilter(val);
                if (val !== 'all') setSelectedNodeId(val);
              }}
              className="bg-transparent text-xs text-zinc-800 dark:text-zinc-200 font-semibold focus:outline-none cursor-pointer"
            >
              <option value="all">All Nodes (Cluster-Wide)</option>
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.hostname} ({n.ipAddress})
                </option>
              ))}
            </select>
          </div>

          {/* Cards vs Table View Switcher */}
          <div className="flex p-0.5 bg-zinc-100 dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 shadow-2xs">
            <button
              onClick={() => setProcessViewMode('cards')}
              className={`p-1.5 rounded-md transition-colors ${
                processViewMode === 'cards'
                  ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                  : 'text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300'
              }`}
              title="Card Grid View"
            >
              <LayoutGrid size={14} />
            </button>
            <button
              onClick={() => setProcessViewMode('table')}
              className={`p-1.5 rounded-md transition-colors ${
                processViewMode === 'table'
                  ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                  : 'text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300'
              }`}
              title="Compact Table View"
            >
              <List size={14} />
            </button>
          </div>
        </div>
      </div>

      {feedback && (
        <div className="p-3 rounded-lg bg-zinc-100 dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 text-xs text-zinc-800 dark:text-zinc-200 flex items-center justify-between shadow-xs">
          <span>{feedback}</span>
          <button
            onClick={() => setFeedback(null)}
            className="text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300 font-bold"
          >
            &times;
          </button>
        </div>
      )}

      {/* Search & Batch Action Bar */}
      <div className="bg-white dark:bg-zinc-900/70 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-2.5 sm:p-3 flex flex-wrap items-center justify-between gap-2.5 shadow-2xs">
        <div className="flex items-center gap-2 flex-1 min-w-[240px]">
          <div className="relative flex-1">
            <Search size={14} className="absolute left-2.5 top-2.5 text-zinc-400" />
            <input
              type="text"
              placeholder="Filter by name, ID, host, or git branch..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-zinc-900 dark:text-zinc-100 placeholder-zinc-500 focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-600 font-medium"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-800 dark:text-zinc-200 font-medium cursor-pointer"
          >
            <option value="all">All Statuses</option>
            <option value="online">Online</option>
            <option value="stopped">Stopped</option>
            <option value="errored">Errored</option>
          </select>

          {namespaces.length > 1 && (
            <select
              value={namespaceFilter}
              onChange={(e) => setNamespaceFilter(e.target.value)}
              className="bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-800 dark:text-zinc-200 font-medium cursor-pointer font-mono"
            >
              <option value="all">All Namespaces</option>
              {namespaces.map((ns) => (
                <option key={ns} value={ns}>
                  ns: {ns}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Batch Actions */}
        {selectedTargets.length > 0 && (
          <div className="flex items-center gap-1.5 animate-in fade-in duration-150">
            <span className="text-xs text-zinc-500 font-semibold px-1">
              {selectedTargets.length} selected
            </span>

            {/* Batch Graceful Reload */}
            <button
              onClick={() => requestBatchAction('reload')}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 text-xs font-semibold hover:bg-amber-500/20 transition-colors"
              title="Graceful Reload all selected processes (Zero Downtime)"
            >
              <Zap size={13} /> Reload
            </button>

            {/* Batch Restart */}
            <button
              onClick={() => requestBatchAction('restart')}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20 text-xs font-semibold hover:bg-blue-500/20 transition-colors"
              title="Hard Restart all selected processes"
            >
              <RotateCw size={13} /> Restart
            </button>

            {/* Batch Stop */}
            <button
              onClick={() => requestBatchAction('stop')}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/20 text-xs font-semibold hover:bg-rose-500/20 transition-colors"
              title="Stop all selected processes"
            >
              <Square size={13} /> Stop
            </button>

            {/* Batch Delete */}
            <button
              onClick={() => requestBatchAction('delete')}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border border-zinc-500/20 text-xs font-semibold hover:bg-rose-500/20 hover:text-rose-600 dark:hover:text-rose-400 hover:border-rose-500/30 transition-colors"
              title="Delete all selected processes from PM2"
            >
              <Trash2 size={13} /> Delete
            </button>
          </div>
        )}
      </div>

      {/* Main Process List / Grid */}
      {loading && processes.length === 0 ? (
        <div className="py-20 text-center text-xs text-zinc-500">Loading cluster processes...</div>
      ) : paginatedProcesses.length === 0 ? (
        <div className="py-20 text-center text-xs text-zinc-500">
          No processes matching the current filter.
        </div>
      ) : processViewMode === 'cards' ? (
        /* Visual Cards Grid (Fluid Responsive Layout from 1 to 6 columns) */
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-6 gap-3 sm:gap-3.5">
          {paginatedProcesses.map((proc) => {
            const isSelected = selectedTargets.some(
              (t) => t.nodeId === proc.nodeId && t.pmId === proc.pmId,
            );
            return (
              <ProcessCard
                key={`${proc.nodeId}-${proc.pmId}`}
                process={proc}
                isSelected={isSelected}
                density={density as any}
                onToggleSelect={() => toggleSelectTarget(proc.nodeId, proc.pmId)}
                onAction={handleAction}
                onOpenLogs={(p) => setActiveLogsProc(p)}
                onOpenScale={(p) => {
                  setScalingProc(p);
                  const node = nodes.find((n) => n.id === p.nodeId);
                  const cores = Math.max(p.cpuCores || node?.cpuCores || 1, 1);
                  setTargetInstances(Math.min(p.instances || 1, cores));
                }}
                onClickName={() => onSelectProcess(proc.name)}
              />
            );
          })}
        </div>
      ) : (
        /* Compact High-Density Table View */
        <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl overflow-hidden shadow-2xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-zinc-50/90 dark:bg-zinc-950/90 border-b border-zinc-200 dark:border-zinc-800 text-[11px] text-zinc-500 font-semibold sticky top-0">
                <tr>
                  <th className={`w-8 ${isCompact ? 'p-2' : 'p-3'}`}>
                    <input
                      type="checkbox"
                      checked={isAllSelected}
                      onChange={toggleSelectAll}
                      className="rounded text-emerald-600 focus:ring-0 cursor-pointer"
                    />
                  </th>
                  <th className={isCompact ? 'p-2' : 'p-3'}>Process Name</th>
                  <th className={isCompact ? 'p-2' : 'p-3'}>Node / Host</th>
                  <th className={isCompact ? 'p-2' : 'p-3'}>Status</th>
                  <th className={isCompact ? 'p-2' : 'p-3'}>CPU</th>
                  <th className={isCompact ? 'p-2' : 'p-3'}>Memory</th>
                  <th className={isCompact ? 'p-2' : 'p-3'}>Restarts</th>
                  <th className={isCompact ? 'p-2' : 'p-3'}>Uptime</th>
                  <th className={`text-right ${isCompact ? 'p-2' : 'p-3'}`}>Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200/80 dark:divide-zinc-800/80 font-mono">
                {paginatedProcesses.map((proc) => {
                  const isSelected = selectedTargets.some(
                    (t) => t.nodeId === proc.nodeId && t.pmId === proc.pmId,
                  );
                  const padClass = isCompact ? 'py-2 px-2.5' : 'py-3 px-3.5';
                  return (
                    <tr
                      key={`${proc.nodeId}-${proc.pmId}`}
                      className="hover:bg-zinc-50/80 dark:hover:bg-zinc-800/40 transition-colors"
                    >
                      <td className={padClass}>
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelectTarget(proc.nodeId, proc.pmId)}
                          className="rounded text-emerald-600 focus:ring-0 cursor-pointer"
                        />
                      </td>
                      <td className={padClass}>
                        <button
                          type="button"
                          onClick={() => onSelectProcess(proc.name)}
                          className="font-bold text-zinc-900 dark:text-zinc-100 hover:text-emerald-500 text-left font-sans"
                        >
                          {proc.name}
                        </button>
                        <span className="text-[10px] text-zinc-500 ml-2">id: #{proc.pmId}</span>
                      </td>
                      <td className={`${padClass} text-zinc-600 dark:text-zinc-300 font-sans`}>
                        {proc.nodeHostname || 'local'}
                      </td>
                      <td className={padClass}>
                        <StatusBadge status={proc.status} />
                      </td>
                      <td className={padClass}>{proc.monit?.cpu ?? 0}%</td>
                      <td className={padClass}>
                        {(() => {
                          const bytes = proc.monit?.memory ?? (proc as any).memory ?? 0;
                          if (bytes <= 0) return '0 MB';
                          const mb = bytes / (1024 * 1024);
                          return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
                        })()}
                      </td>
                      <td className={padClass}>{proc.restarts ?? 0}</td>
                      <td className={padClass}>{formatUptime(proc.uptime)}</td>
                      <td className={`${padClass} text-right`}>
                        <div className="flex items-center justify-end gap-1">
                          <button
                            onClick={() => handleAction('reload', proc.pmId, proc.nodeId)}
                            className="p-1 text-zinc-400 hover:text-amber-500"
                            title="Graceful Reload"
                          >
                            <Zap size={13} />
                          </button>
                          <button
                            onClick={() => handleAction('restart', proc.pmId, proc.nodeId)}
                            className="p-1 text-zinc-400 hover:text-blue-500"
                            title="Hard Restart"
                          >
                            <RotateCw size={13} />
                          </button>
                          <button
                            onClick={() => setActiveLogsProc(proc)}
                            className="p-1 text-zinc-400 hover:text-zinc-200"
                            title="Quick Logs"
                          >
                            <ExternalLink size={13} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Pagination Footer */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between text-xs text-zinc-500 pt-2">
          <span>
            Page {currentPage} of {totalPages} ({filteredProcesses.length} total processes)
          </span>
          <div className="flex items-center gap-1">
            <button
              disabled={currentPage <= 1}
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              className="px-2.5 py-1 rounded bg-zinc-100 dark:bg-zinc-800 disabled:opacity-40"
            >
              Previous
            </button>
            <button
              disabled={currentPage >= totalPages}
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              className="px-2.5 py-1 rounded bg-zinc-100 dark:bg-zinc-800 disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </div>
      )}

      {/* Scaling Modal */}
      {scalingProc && (
        <Modal
          isOpen={true}
          onClose={() => setScalingProc(null)}
          title={`Scale Cluster Instances: ${scalingProc.name}`}
        >
          <div className="space-y-4 text-xs">
            <p className="text-zinc-600 dark:text-zinc-400">
              Set the number of parallel cluster worker processes for host <span className="font-medium text-zinc-800 dark:text-zinc-200">'{scalingProc.nodeHostname || scalingNode?.hostname || scalingProc.nodeId}'</span>. Scaling is dynamically capped at host CPU core capacity.
            </p>

            {/* Host Hardware Capacity Indicator */}
            <div className="flex items-center justify-between p-2.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg text-emerald-800 dark:text-emerald-300">
              <div className="flex items-center gap-2">
                <Cpu size={15} className="text-emerald-600 dark:text-emerald-400" />
                <span className="font-medium">Host CPU Core Limit</span>
              </div>
              <span className="font-mono font-bold text-xs bg-emerald-100 dark:bg-emerald-900/60 px-2 py-0.5 rounded text-emerald-900 dark:text-emerald-200">
                {maxCores} {maxCores === 1 ? 'core' : 'cores'} available
              </span>
            </div>

            <div className="p-4 bg-zinc-50 dark:bg-zinc-950 rounded-lg border border-zinc-200 dark:border-zinc-800 space-y-3">
              <div className="flex items-center justify-between font-medium">
                <span className="text-zinc-700 dark:text-zinc-300">Target Instances:</span>
                <span className="text-base font-bold font-mono text-emerald-600 dark:text-emerald-400">
                  {targetInstances} / {maxCores} {maxCores === 1 ? 'instance' : 'instances'}
                </span>
              </div>
              <input
                type="range"
                min={1}
                max={maxCores}
                value={Math.min(targetInstances, maxCores)}
                onChange={(e) => setTargetInstances(Number(e.target.value))}
                className="w-full accent-emerald-500 cursor-pointer"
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
                      ? 'bg-emerald-600 text-white border-emerald-700 font-medium'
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
                        ? 'bg-emerald-600 text-white border-emerald-700 font-medium'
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
                        ? 'bg-emerald-600 text-white border-emerald-700 font-medium'
                        : 'border-zinc-300 dark:border-zinc-700 hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300'
                    }`}
                  >
                    Max ({maxCores} cores)
                  </button>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-zinc-200 dark:border-zinc-800">
              <button
                onClick={() => setScalingProc(null)}
                className="px-3 py-1.5 text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300"
              >
                Cancel
              </button>
              <button
                onClick={handleScale}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg font-semibold"
              >
                Apply Scale
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Slide-out Terminal Logs Drawer */}
      <ProcessLogsDrawer
        process={activeLogsProc}
        isOpen={!!activeLogsProc}
        onClose={() => setActiveLogsProc(null)}
      />

      {/* Confirmation Modal */}
      <ConfirmDialog
        isOpen={confirmConfig.isOpen}
        title={confirmConfig.title}
        message={confirmConfig.message}
        confirmLabel={confirmConfig.confirmLabel}
        variant={confirmConfig.variant}
        onConfirm={confirmConfig.onConfirm}
        onCancel={() => setConfirmConfig((prev) => ({ ...prev, isOpen: false }))}
      />
    </div>
  );
};
