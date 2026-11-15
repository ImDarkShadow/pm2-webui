import { LogQuerySchema, LogTreeQuerySchema } from '@pm2-webui/shared';
import { ApiContext } from '../types.js';

export const registerLogsRoutes = (ctx: ApiContext): void => {
  const { fastify, authorizeUser } = ctx;
  const { localAgentCore, relayProxy } = ctx.deps;

  // 4. Progressive Log Endpoints
  fastify.get('/api/v1/nodes/:nodeId/logs/tree', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'log:view', `node:${nodeId}`);
    if (!user) return;

    const parsed = LogTreeQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    if (nodeId === localAgentCore.agentId) {
      const summariesRes = localAgentCore.logEngine.querySummaries(
        parsed.data.processName,
        parsed.data.granularity,
        parsed.data.from,
        parsed.data.to,
      );
      return reply.send(summariesRes.ok ? summariesRes.value : []);
    }

    const tunnelRes = await relayProxy.executeTunnelRequest(nodeId, '/logs/tree', 'GET', parsed.data);
    if (!tunnelRes.ok) {
      return reply
        .status(502)
        .send({ code: tunnelRes.error.code, message: tunnelRes.error.message });
    }
    return reply.send(tunnelRes.value || []);
  });

  fastify.get('/api/v1/nodes/:nodeId/logs/raw', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'log:view', `node:${nodeId}`);
    if (!user) return;

    const parsed = LogQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    if (nodeId === localAgentCore.agentId) {
      const rawRes = localAgentCore.logEngine.queryRawLogs(parsed.data);
      return reply.send(rawRes.ok ? rawRes.value : { lines: [], total: 0 });
    }

    // Remote node tunnel
    const tunnelRes = await relayProxy.executeTunnelRequest(nodeId, '/logs', 'GET', parsed.data);
    if (!tunnelRes.ok) {
      return reply
        .status(502)
        .send({ code: tunnelRes.error.code, message: tunnelRes.error.message });
    }
    const val = tunnelRes.value;
    return reply.send(
      Array.isArray(val) ? { lines: val, total: val.length } : val || { lines: [], total: 0 },
    );
  });
};
