import crypto from 'node:crypto';
import { FastifyRequest, FastifyReply } from 'fastify';
import {
  BoundedMetricsQuerySchema,
  ErrorTraceQuerySchema,
  OperationsTimelineEvent,
} from '@pm2-webui/shared';
import { formatPrometheusMetrics } from '../../metrics/prometheus.js';
import { ApiContext } from '../types.js';

export const registerObservabilityRoutes = (ctx: ApiContext): void => {
  const { fastify, authenticate, authorizeUser, sseBroadcastManager, ticketStore } = ctx;
  const { nodeRegistry, relayProxy, auditRepo, deploymentsRepo, localAgentCore } = ctx.deps;

  const resolveMetricsWindow = (data: { from?: number; to?: number; bucketMs?: number }) => {
    const now = Date.now();
    const maxRangeMs = 30 * 24 * 60 * 60 * 1000; // 30 days max
    const fromTs = Math.max(data.from ?? now - 24 * 60 * 60 * 1000, now - maxRangeMs);
    const toTs = Math.min(data.to ?? now, now);
    const rangeSpan = toTs - fromTs;
    let effectiveBucketMs = data.bucketMs;
    if (!effectiveBucketMs) {
      if (rangeSpan > 7 * 24 * 60 * 60 * 1000) effectiveBucketMs = 2 * 60 * 60 * 1000;
      else if (rangeSpan > 24 * 60 * 60 * 1000) effectiveBucketMs = 30 * 60 * 1000;
      else if (rangeSpan > 6 * 60 * 60 * 1000) effectiveBucketMs = 5 * 60 * 1000;
      else if (rangeSpan > 60 * 60 * 1000) effectiveBucketMs = 2 * 60 * 1000;
    }
    return { now, fromTs, toTs, effectiveBucketMs };
  };

  // 3.2 Operations Timeline Feed
  fastify.get('/api/v1/timeline', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'audit:view');
    if (!user) return;

    const auditsRes = auditRepo.list({ limit: 40 });
    const deploymentsRes = deploymentsRepo.listRecent(20);

    const events: OperationsTimelineEvent[] = [];

    if (auditsRes.ok) {
      for (const log of auditsRes.value.logs) {
        let type: OperationsTimelineEvent['type'] = 'process_restart';
        let title = log.action;
        let status: OperationsTimelineEvent['status'] =
          log.status === 'success' ? 'success' : 'error';

        if (log.action.includes('deploy')) {
          type = log.status === 'success' ? 'deploy_success' : 'deploy_failure';
          title = `Deployment ${log.status === 'success' ? 'Succeeded' : 'Failed'}`;
        } else if (log.action.includes('reload')) {
          type = 'process_reload';
          title = `Process '${log.processName || 'service'}' Graceful Reloaded`;
        } else if (log.action.includes('restart')) {
          type = 'process_restart';
          title = `Process '${log.processName || 'service'}' Restarted`;
        } else if (log.action.includes('crash')) {
          type = 'process_crash';
          status = 'error';
          title = `Process '${log.processName || 'service'}' Crashed`;
        } else if (log.action.includes('approve') || log.action.includes('online')) {
          type = 'node_online';
          title = `Node ${log.nodeId || 'Worker'} Online`;
        } else if (log.action.includes('auth') || log.action.includes('lockout')) {
          type = 'security_alert';
          status = 'warning';
          title = `Security Event: ${log.action}`;
        }

        events.push({
          id: `audit-${log.id}`,
          timestamp: log.timestamp,
          type,
          title,
          description: log.detailsJson
            ? log.detailsJson
            : `Action executed by ${log.username || 'system'}`,
          nodeId: log.nodeId,
          processName: log.processName,
          status,
        });
      }
    }

    if (deploymentsRes.ok) {
      for (const dep of deploymentsRes.value) {
        events.push({
          id: `dep-${dep.id}`,
          timestamp: dep.finishedAt || dep.startedAt,
          type:
            dep.status === 'success'
              ? 'deploy_success'
              : dep.status === 'failed'
                ? 'deploy_failure'
                : 'deploy_start',
          title: `Deploy '${dep.branch || 'main'}' (${dep.releaseId})`,
          description: dep.commitMessage || `Deployment status: ${dep.status}`,
          nodeId: dep.nodeId,
          appId: dep.appId,
          status: dep.status === 'success' ? 'success' : dep.status === 'failed' ? 'error' : 'info',
        });
      }
    }

    // Sort descending
    events.sort((a, b) => b.timestamp - a.timestamp);
    return reply.send(events.slice(0, 30));
  });

  // POST /api/v1/stream/ticket - Issue single-use 30-second stream ticket
  fastify.post('/api/v1/stream/ticket', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;

    const ticket = crypto.randomBytes(24).toString('hex');
    ticketStore.set(ticket, {
      userId: user.id,
      expiresAt: Date.now() + 30_000, // 30 seconds TTL
    });

    return reply.send({ ticket });
  });

  // GET /api/v1/stream - Server-Sent Events stream (validates & consumes single-use ticket)
  fastify.get('/api/v1/stream', async (req, reply) => {
    const { ticket } = (req.query || {}) as { ticket?: string };
    if (!ticket) {
      return reply
        .status(401)
        .send({ code: 'UNAUTHORIZED', message: 'Missing stream ticket parameter' });
    }

    const entry = ticketStore.get(ticket);
    ticketStore.delete(ticket); // Single use!

    if (!entry || entry.expiresAt < Date.now()) {
      return reply
        .status(401)
        .send({ code: 'INVALID_STREAM_TICKET', message: 'Stream ticket is invalid or expired' });
    }

    // Set SSE headers & take ownership of raw response stream from Fastify
    reply.hijack();
    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache, no-transform');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.setHeader('X-Accel-Buffering', 'no');
    reply.raw.flushHeaders?.();

    // Initial connected event
    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ timestamp: Date.now() })}\n\n`);

    if ((req.query as any)?.testClose === 'true') {
      reply.raw.end();
      return;
    }

    // Subscribe to SSE broadcast manager
    const unsubscribe = sseBroadcastManager.subscribe((event, data) => {
      try {
        if (reply.raw.destroyed || reply.raw.writableNeedDrain) return;
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        // Socket closed
      }
    });

    // Keepalive heartbeat ping every 15s
    const pingInterval = setInterval(() => {
      try {
        if (reply.raw.destroyed || reply.raw.writableNeedDrain) return;
        reply.raw.write(`event: ping\ndata: ${JSON.stringify({ timestamp: Date.now() })}\n\n`);
      } catch {
        // Socket closed
      }
    }, 15000);

    req.raw.on('close', () => {
      clearInterval(pingInterval);
      unsubscribe();
    });
  });

  // 5. Extended Bounded Metrics Endpoint (with Recharts time-series history)
  // Prometheus Metrics Exposition Endpoint (/metrics and /api/v1/metrics/prometheus)
  const prometheusHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await authorizeUser(req, reply, 'metrics:view');
    if (!user) return;

    const nodesRes = nodeRegistry.listNodes();
    const nodes = nodesRes.ok ? nodesRes.value : [];
    const nodeMetrics = new Map<string, { host?: any; processes?: readonly any[] }>();

    for (const node of nodes) {
      if (node.id === localAgentCore.agentId) {
        const latest = localAgentCore.metricsCollector.getLatestFrame();
        if (latest) {
          nodeMetrics.set(node.id, { host: latest.host, processes: latest.processes });
        } else {
          const cur = await localAgentCore.metricsCollector.collectCurrentMetrics();
          if (cur.ok) {
            nodeMetrics.set(node.id, { host: cur.value.host, processes: cur.value.processes });
          }
        }
      } else {
        const latest = relayProxy.getLatestMetricsForNode(node.id);
        if (latest) {
          nodeMetrics.set(node.id, { host: latest.host, processes: latest.processes });
        }
      }
    }

    const text = formatPrometheusMetrics({ nodes, nodeMetrics });
    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(text);
  };

  fastify.get('/metrics', prometheusHandler);
  fastify.get('/api/v1/metrics/prometheus', prometheusHandler);

  // 5. Extended Bounded Metrics Endpoint (with Recharts time-series history and dynamic SQL downsampling)
  fastify.get('/api/v1/nodes/:nodeId/metrics', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'metrics:view', `node:${nodeId}`);
    if (!user) return;

    const parsed = BoundedMetricsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const { now, fromTs, toTs, effectiveBucketMs } = resolveMetricsWindow(parsed.data);

    if (nodeId === localAgentCore.agentId) {
      const cachedFrame = localAgentCore.metricsCollector.getLatestFrame();
      const currentRes = cachedFrame
        ? { ok: true as const, value: cachedFrame }
        : await localAgentCore.metricsCollector.collectCurrentMetrics();
      const historyRes = localAgentCore.metricsRepo.queryRange(fromTs, toTs, effectiveBucketMs);
      const dbHistory = historyRes.ok ? historyRes.value : [];
      const recentSamples = localAgentCore.metricsCollector.getRecentSamples();

      // Combine DB history with live rolling samples
      const map = new Map<number, any>();
      for (const item of dbHistory) {
        map.set(item.timestamp, item);
      }
      if (toTs >= now - 15 * 60 * 1000 && !effectiveBucketMs) {
        for (const item of recentSamples) {
          map.set(item.timestamp, item);
        }
      }

      let combined = Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
      if (!effectiveBucketMs && combined.length > parsed.data.limit) {
        combined = combined.slice(-parsed.data.limit);
      }

      return reply.send({
        current: currentRes.ok ? currentRes.value : null,
        history: combined,
      });
    }

    // Remote node tunnel
    const tunnelRes = await relayProxy.executeTunnelRequest(nodeId, '/metrics', 'GET', {
      from: fromTs,
      to: toTs,
      bucketMs: effectiveBucketMs,
      limit: parsed.data.limit,
    });
    if (!tunnelRes.ok) {
      const latest = relayProxy.getLatestMetricsForNode(nodeId);
      if (latest) {
        return reply.send({
          current: latest,
          history: [],
        });
      }
      return reply
        .status(502)
        .send({ code: tunnelRes.error.code, message: tunnelRes.error.message });
    }
    return reply.send(tunnelRes.value);
  });

  // Per-Process Time-Series Metrics History
  fastify.get('/api/v1/nodes/:nodeId/processes/:processName/metrics', async (req, reply) => {
    const { nodeId, processName } = req.params as { nodeId: string; processName: string };
    const user = await authorizeUser(req, reply, 'metrics:view', `node:${nodeId}`);
    if (!user) return;

    const parsed = BoundedMetricsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const { now, fromTs, toTs, effectiveBucketMs } = resolveMetricsWindow(parsed.data);

    if (nodeId === localAgentCore.agentId) {
      const historyRes = localAgentCore.metricsRepo.queryProcessMetricsRange(
        processName,
        fromTs,
        toTs,
        effectiveBucketMs,
      );
      let history = historyRes.ok ? [...historyRes.value] : [];
      const recent = localAgentCore.metricsCollector.getRecentProcessSamples(processName);

      if (toTs >= now - 15 * 60 * 1000 && !effectiveBucketMs) {
        const map = new Map<number, any>();
        for (const item of history) map.set(item.timestamp, item);
        for (const item of recent) map.set(item.timestamp, item);
        history = Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
      }

      if (!effectiveBucketMs && history.length > parsed.data.limit) {
        history = history.slice(-parsed.data.limit);
      }

      return reply.send({ history });
    }

    // Remote node tunnel
    const tunnelRes = await relayProxy.executeTunnelRequest(
      nodeId,
      `/processes/${encodeURIComponent(processName)}/metrics`,
      'GET',
      {
        from: fromTs,
        to: toTs,
        bucketMs: effectiveBucketMs,
        limit: parsed.data.limit,
      },
    );
    if (!tunnelRes.ok) {
      return reply.send({ history: [] });
    }
    return reply.send({ history: tunnelRes.value || [] });
  });

  // Error Traces Query Endpoint
  fastify.get('/api/v1/nodes/:nodeId/errors', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'log:view', `node:${nodeId}`);
    if (!user) return;

    const parsed = ErrorTraceQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    if (nodeId === localAgentCore.agentId) {
      const tracesRes = localAgentCore.errorTraceRepo.list(parsed.data);
      return reply.send(tracesRes.ok ? tracesRes.value : []);
    }

    // Remote node tunnel
    const tunnelRes = await relayProxy.executeTunnelRequest(nodeId, '/errors', 'GET', parsed.data);
    if (!tunnelRes.ok) {
      return reply.send([]);
    }
    return reply.send(tunnelRes.value || []);
  });

  // Error Trace Resolve Endpoint
  fastify.post('/api/v1/nodes/:nodeId/errors/:errorId/resolve', async (req, reply) => {
    const { nodeId, errorId } = req.params as { nodeId: string; errorId: string };
    const user = await authorizeUser(req, reply, 'process:manage', `node:${nodeId}`);
    if (!user) return;

    if (nodeId === localAgentCore.agentId) {
      const res = localAgentCore.errorTraceRepo.resolve(errorId);
      if (!res.ok) {
        return reply.status(500).send({ code: res.error.code, message: res.error.message });
      }
      return reply.send({ success: true });
    }

    // Remote node tunnel
    const tunnelRes = await relayProxy.executeTunnelRequest(
      nodeId,
      `/errors/${encodeURIComponent(errorId)}/resolve`,
      'POST',
    );
    if (!tunnelRes.ok) {
      return reply.status(502).send({ code: tunnelRes.error.code, message: tunnelRes.error.message });
    }
    return reply.send({ success: true });
  });

  // Process Crashes Query Endpoint
  fastify.get('/api/v1/nodes/:nodeId/crashes', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'process:view', `node:${nodeId}`);
    if (!user) return;

    const { processName, limit } = req.query as { processName?: string; limit?: string };
    const rawLimit = limit ? parseInt(limit, 10) : 50;
    const parsedLimit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 50;

    if (nodeId === localAgentCore.agentId) {
      const crashRes = localAgentCore.crashRepo.list(processName, parsedLimit);
      return reply.send(crashRes.ok ? crashRes.value : []);
    }

    // Remote node tunnel
    const tunnelRes = await relayProxy.executeTunnelRequest(nodeId, '/crashes', 'GET', {
      processName,
      limit: parsedLimit,
    });
    if (!tunnelRes.ok) {
      return reply.send([]);
    }
    return reply.send(tunnelRes.value || []);
  });

};
