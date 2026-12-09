import React, { useState, useEffect } from 'react';
import { ShieldAlert, Eye, EyeOff, Clock } from 'lucide-react';

export interface ProcessEnvTabProps {
  readonly envVars: Record<string, string>;
  readonly revealedKeys: Record<string, string>;
  readonly onRevealKey: (key: string) => Promise<void>;
  readonly onMaskKey: (key: string) => void;
}

export const ProcessEnvTab: React.FC<ProcessEnvTabProps> = ({
  envVars,
  revealedKeys,
  onRevealKey,
  onMaskKey,
}) => {
  // 60-second countdown timer for each revealed key
  const [countdowns, setCountdowns] = useState<Record<string, number>>({});
  const expiredKeysRef = React.useRef<string[]>([]);

  // Countdown tick effect (invoke onMaskKey outside the state updater)
  useEffect(() => {
    const interval = setInterval(() => {
      const expired: string[] = [];
      setCountdowns((prev) => {
        if (Object.keys(prev).length === 0) return prev;
        const next: Record<string, number> = {};
        for (const [key, seconds] of Object.entries(prev)) {
          if (seconds <= 1) {
            expired.push(key);
          } else {
            next[key] = seconds - 1;
          }
        }
        expiredKeysRef.current = expired;
        return next;
      });
      if (expiredKeysRef.current.length > 0) {
        const toMask = expiredKeysRef.current;
        expiredKeysRef.current = [];
        toMask.forEach((key) => onMaskKey(key));
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [onMaskKey]);

  const handleReveal = async (key: string) => {
    await onRevealKey(key);
    setCountdowns((prev) => ({ ...prev, [key]: 60 }));
  };

  const handleMask = (key: string) => {
    setCountdowns((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    onMaskKey(key);
  };

  return (
    <div className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-xl p-5 shadow-sm">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
            <ShieldAlert size={15} className="text-amber-500" /> Environment Variables & Secrets
          </h2>
          <p className="text-[11px] text-zinc-500 mt-0.5">
            Secret values are masked by default. Revealing any key requires operator permission, is logged to the Audit Trail, and automatically re-masks after 60 seconds.
          </p>
        </div>
      </div>

      <div className="border border-zinc-200 dark:border-zinc-800/80 rounded-lg overflow-hidden">
        <table className="w-full text-left text-xs border-collapse font-mono">
          <thead>
            <tr className="border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-500 dark:text-zinc-400">
              <th className="py-2.5 px-4 w-1/3">Key</th>
              <th className="py-2.5 px-4">Value</th>
              <th className="py-2.5 px-4 text-right w-40">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800/50">
            {Object.keys(envVars).length === 0 ? (
              <tr>
                <td colSpan={3} className="py-4 text-center text-zinc-400 dark:text-zinc-500">
                  No custom environment variables found.
                </td>
              </tr>
            ) : (
              Object.entries(envVars).map(([k, maskedVal]) => {
                const isRevealed = Object.hasOwn(revealedKeys, k) && revealedKeys[k] !== undefined;
                const secondsLeft = Object.hasOwn(countdowns, k) ? countdowns[k] : undefined;

                return (
                  <tr key={k} className="hover:bg-zinc-50 dark:hover:bg-zinc-800/20">
                    <td className="py-2 px-4 font-semibold text-zinc-800 dark:text-zinc-300">
                      {k}
                    </td>
                    <td className="py-2 px-4 text-zinc-600 dark:text-zinc-400 break-all">
                      {isRevealed ? (
                        <span className="text-emerald-600 dark:text-emerald-300 font-bold">
                          {revealedKeys[k]}
                        </span>
                      ) : (
                        <span className="text-zinc-400 dark:text-zinc-600 tracking-widest">
                          {maskedVal}
                        </span>
                      )}
                    </td>
                    <td className="py-2 px-4 text-right">
                      {isRevealed ? (
                        <div className="flex items-center justify-end gap-2">
                          {secondsLeft !== undefined && (
                            <span className="flex items-center gap-1 text-[10px] text-amber-500 dark:text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded font-mono">
                              <Clock size={10} /> {secondsLeft}s
                            </span>
                          )}
                          <button
                            onClick={() => handleMask(k)}
                            className="p-1 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                            title="Mask Key Immediately"
                          >
                            <EyeOff size={13} />
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => handleReveal(k)}
                          className="px-2 py-1 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300 rounded text-[11px] flex items-center gap-1 ml-auto border border-zinc-300 dark:border-zinc-700"
                          title="Reveal value (Audit Logged - Auto-masks in 60s)"
                        >
                          <Eye size={11} /> Reveal
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
