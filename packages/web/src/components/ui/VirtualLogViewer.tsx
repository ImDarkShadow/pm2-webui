import React, { useRef, useEffect, useCallback, useMemo } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';

export interface LogItem {
  readonly timestamp?: number | string;
  readonly stream?: string;
  readonly message: string;
}

export interface VirtualLogViewerProps {
  readonly logs: readonly (LogItem | string)[];
  readonly autoScroll?: boolean;
  readonly onAutoScrollChange?: (autoScroll: boolean) => void;
  readonly emptyMessage?: string;
  readonly className?: string;
}

// Regex to strip ANSI escape sequences safely
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

const cleanAnsi = (text: string): string => {
  return text.replace(ANSI_REGEX, '');
};

const normalizeLogItem = (item: LogItem | string): LogItem => {
  if (typeof item === 'string') {
    return { message: cleanAnsi(item) };
  }
  return {
    ...item,
    message: cleanAnsi(item.message || ''),
  };
};

export const VirtualLogViewer: React.FC<VirtualLogViewerProps> = ({
  logs,
  autoScroll = true,
  onAutoScrollChange,
  emptyMessage = 'No logs available.',
  className = '',
}) => {
  const parentRef = useRef<HTMLDivElement>(null);

  const normalizedLogs = useMemo(() => logs.map(normalizeLogItem), [logs]);

  const rowVirtualizer = useVirtualizer({
    count: normalizedLogs.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 24,
    overscan: 25,
  });

  // Auto-scroll to bottom when new logs arrive (if autoScroll enabled)
  useEffect(() => {
    if (autoScroll && normalizedLogs.length > 0 && parentRef.current) {
      rowVirtualizer.scrollToIndex(normalizedLogs.length - 1, { align: 'end' });
    }
  }, [normalizedLogs.length, autoScroll, rowVirtualizer]);

  // Handle scroll events: pause auto-scroll when user scrolls upward
  const handleScroll = useCallback(() => {
    if (!parentRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = parentRef.current;
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight;

    const isAtBottom = distanceFromBottom < 40;

    if (isAtBottom && !autoScroll) {
      onAutoScrollChange?.(true);
    } else if (!isAtBottom && autoScroll) {
      onAutoScrollChange?.(false);
    }
  }, [autoScroll, onAutoScrollChange]);

  return (
    <div
      ref={parentRef}
      role="log"
      onScroll={handleScroll}
      className={`w-full flex-1 bg-zinc-950 font-mono text-xs overflow-y-auto select-text relative ${className}`}
    >
      {normalizedLogs.length === 0 ? (
        <div className="flex items-center justify-center h-full text-zinc-500 py-16 text-center select-none">
          {emptyMessage}
        </div>
      ) : (
        <div
          style={{
            height: `${rowVirtualizer.getTotalSize()}px`,
            width: '100%',
            position: 'relative',
          }}
        >
          {rowVirtualizer.getVirtualItems().map((virtualRow) => {
            const item = normalizedLogs[virtualRow.index];
            if (!item) return null;

            const isErr =
              item.stream === 'stderr' ||
              /\b(error|fatal|exception|crash|fail|uncaught)\b/i.test(item.message);
            const isWarn = /\b(warn|warning)\b/i.test(item.message);

            let colorClass = 'text-zinc-300';
            if (isErr) colorClass = 'text-rose-400 font-medium';
            else if (isWarn) colorClass = 'text-amber-300 font-medium';

            const timeStr = item.timestamp
              ? new Date(item.timestamp).toLocaleTimeString()
              : null;

            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                ref={rowVirtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start}px)`,
                }}
                className="flex items-start gap-2.5 px-3 py-0.5 hover:bg-zinc-900/80 leading-relaxed transition-colors border-b border-zinc-900/30"
              >
                {timeStr && (
                  <span className="text-[10px] text-zinc-500 shrink-0 select-none">
                    {timeStr}
                  </span>
                )}
                {item.stream && (
                  <span
                    className={`text-[10px] uppercase font-bold shrink-0 select-none ${
                      item.stream === 'stderr' ? 'text-rose-400' : 'text-zinc-500'
                    }`}
                  >
                    [{item.stream}]
                  </span>
                )}
                <span className={`break-all ${colorClass}`}>{item.message}</span>
              </div>
            );
          })}
        </div>
      )}

      {/* Floating Resume Auto-Scroll Button */}
      {!autoScroll && normalizedLogs.length > 0 && (
        <button
          type="button"
          onClick={() => onAutoScrollChange?.(true)}
          className="absolute bottom-3 right-4 px-2.5 py-1 rounded bg-zinc-800/90 hover:bg-zinc-700 text-xs text-zinc-200 border border-zinc-700 shadow-md backdrop-blur-xs transition-colors flex items-center gap-1.5"
        >
          <span>Resume Auto-Scroll</span>
        </button>
      )}
    </div>
  );
};
