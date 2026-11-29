export const formatUptime = (value?: number): string => {
  if (!value || !Number.isFinite(value) || value <= 0) return '0s';
  // PM2 pm_uptime is a Unix epoch timestamp in milliseconds
  const seconds =
    value > 1_000_000_000_000
      ? Math.max(0, Math.floor((Date.now() - value) / 1000))
      : Math.max(0, Math.floor(value));
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${seconds}s`;
};
