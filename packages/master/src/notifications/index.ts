import { SettingsRepo } from '../db/repos/settingsRepo.js';

export interface NotificationEngineDeps {
  readonly settingsRepo: SettingsRepo;
  readonly logger?: {
    readonly info: (msg: string, ...args: unknown[]) => void;
    readonly error: (msg: string, ...args: unknown[]) => void;
  };
}

export type AlertEventType = 'crash' | 'high_cpu' | 'offline';

export interface AlertPayload {
  readonly event: AlertEventType;
  readonly title: string;
  readonly message: string;
  readonly nodeId?: string;
  readonly processName?: string;
  readonly timestamp: number;
}

export interface NotificationEngine {
  readonly dispatchAlert: (alert: AlertPayload) => Promise<void>;
}

const isDisallowedIp = (host: string): boolean => {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host.startsWith('127.') ||
    host.startsWith('169.254.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    host.startsWith('fe80:') ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  );
};

const isDisallowedWebhookHost = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice(7);
      if (isDisallowedIp(mapped)) return true;
      // Handle hex-encoded IPv4-mapped IPv6 (e.g. ::ffff:7f00:1)
      const parts = mapped.split(':');
      if (parts.length === 2 && parts[0] && parts[1]) {
        const hi = parseInt(parts[0], 16);
        const lo = parseInt(parts[1], 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          if (isDisallowedIp(ipv4)) return true;
        }
      }
      return false;
    }
    return isDisallowedIp(host);
  } catch {
    return true;
  }
};

export const createNotificationEngine = (deps: NotificationEngineDeps): NotificationEngine => {
  const { settingsRepo, logger } = deps;

  const dispatchAlert = async (alert: AlertPayload): Promise<void> => {
    const settingsRes = settingsRepo.getGlobalSettings();
    if (!settingsRes.ok) return;

    const webhooks = settingsRes.value.alertWebhooks || [];
    if (webhooks.length === 0) return;

    for (const webhook of webhooks) {
      if (!webhook.events.includes(alert.event)) continue;
      if (isDisallowedWebhookHost(webhook.url)) {
        logger?.error(`Blocked disallowed webhook URL: ${webhook.url}`);
        continue;
      }

      try {
        let body: any;
        if (webhook.type === 'slack') {
          body = {
            text: `*[PM2 Alert - ${alert.event.toUpperCase()}]* ${alert.title}\n${alert.message}`,
          };
        } else if (webhook.type === 'discord') {
          body = {
            content: `🚨 **[PM2 Alert - ${alert.event.toUpperCase()}]** ${alert.title}\n${alert.message}`,
          };
        } else {
          body = alert;
        }

        const res = await fetch(webhook.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
          logger?.error(`Webhook ${webhook.url} responded with status ${res.status}`);
          continue;
        }

        logger?.info(`Dispatched alert ${alert.event} to webhook ${webhook.url}`);
      } catch (error) {
        logger?.error(`Failed to send alert to webhook ${webhook.url}`, error);
      }
    }
  };

  return {
    dispatchAlert,
  };
};
