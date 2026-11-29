import React from 'react';
import { Server, Globe, Cpu } from 'lucide-react';
import { useNodeStore } from '../../store/nodeStore.js';

export interface NodeScopeBarProps {
  readonly allowClusterWide?: boolean;
  readonly className?: string;
}

export const NodeScopeBar: React.FC<NodeScopeBarProps> = ({
  allowClusterWide = true,
  className = '',
}) => {
  const { selectedNodeId, setSelectedNodeId, nodes } = useNodeStore();

  const currentNode = nodes.find((n) => n.id === selectedNodeId);
  const onlineCount = nodes.filter((n) => n.status === 'online' || n.isOnline).length;

  return (
    <div
      className={`flex items-center justify-between gap-3 px-3 py-1.5 bg-zinc-100/80 dark:bg-zinc-900/80 border border-zinc-200/80 dark:border-zinc-800/80 rounded-xl text-xs backdrop-blur-xs shadow-2xs ${className}`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <span className="text-zinc-500 font-semibold uppercase tracking-wider text-[10px] shrink-0">
          Scope:
        </span>

        <div className="relative inline-flex items-center">
          <select
            value={selectedNodeId || 'cluster'}
            onChange={(e) => {
              const val = e.target.value;
              setSelectedNodeId(val === 'cluster' ? null : val);
            }}
            className="appearance-none bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg pl-7 pr-8 py-1 font-semibold text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-1 focus:ring-zinc-400 cursor-pointer shadow-xs text-xs"
          >
            {allowClusterWide && (
              <option value="cluster">
                🌐 Cluster-Wide View ({nodes.length} node{nodes.length === 1 ? '' : 's'})
              </option>
            )}
            {nodes.map((node) => (
              <option key={node.id} value={node.id}>
                {node.isMaster ? '👑' : '🖥️'} {node.hostname} ({node.ipAddress}) —{' '}
                {node.status || 'unknown'}
              </option>
            ))}
          </select>
          <div className="absolute left-2 pointer-events-none text-zinc-400">
            {selectedNodeId ? <Server size={13} /> : <Globe size={13} />}
          </div>
          <div className="absolute right-2.5 pointer-events-none text-[10px] text-zinc-400">▼</div>
        </div>
      </div>

      <div className="flex items-center gap-3 shrink-0 text-zinc-500 font-mono text-[11px]">
        <div className="flex items-center gap-1.5">
          <span
            className={`w-2 h-2 rounded-full ${
              onlineCount > 0 ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500'
            }`}
          />
          <span className="text-zinc-700 dark:text-zinc-300 font-bold">{onlineCount}</span>
          <span className="text-zinc-500">/ {nodes.length} Online</span>
        </div>

        {currentNode && currentNode.cpuCores && (
          <div className="hidden sm:flex items-center gap-1 text-zinc-600 dark:text-zinc-400">
            <Cpu size={12} className="text-zinc-400" />
            <span>{currentNode.cpuCores} cores</span>
          </div>
        )}
      </div>
    </div>
  );
};
