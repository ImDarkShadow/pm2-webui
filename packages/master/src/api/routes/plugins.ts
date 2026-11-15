import {
  PluginInstallRequestSchema,
  PluginUninstallRequestSchema,
  AllowedPm2Plugin,
} from '@pm2-webui/shared';
import { ApiContext } from '../types.js';

export const registerPluginsRoutes = (ctx: ApiContext): void => {
  const { fastify, authorizeUser } = ctx;
  const { localAgentCore, relayProxy, auditRepo } = ctx.deps;

  // 6. PM2 Plugin Management (Strictly Allow-listed official plugins)
  fastify.get('/api/v1/nodes/:nodeId/plugins', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'node:view', `node:${nodeId}`);
    if (!user) return;

    if (nodeId === localAgentCore.agentId) {
      const pluginsRes = await localAgentCore.pm2Manager.listPlugins();
      return reply.send(pluginsRes.ok ? pluginsRes.value : []);
    }

    const tunnelRes = await relayProxy.executeTunnelRequest(nodeId, '/plugins', 'GET');
    return reply.send(tunnelRes.ok && Array.isArray(tunnelRes.value) ? tunnelRes.value : []);
  });

  fastify.post('/api/v1/nodes/:nodeId/plugins/install', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'plugin:manage', `node:${nodeId}`);
    if (!user) return;

    const parsed = PluginInstallRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const { pluginName } = parsed.data;
    let res: any;

    if (nodeId === localAgentCore.agentId) {
      res = await localAgentCore.pm2Manager.installPlugin(pluginName as AllowedPm2Plugin);
    } else {
      const tunnelRes = await relayProxy.executeTunnelRequest(
        nodeId,
        '/plugins/install',
        'POST',
        { pluginName },
        120_000,
      );
      res =
        tunnelRes.ok && !tunnelRes.value?.error
          ? { ok: true }
          : {
              ok: false,
              error: tunnelRes.ok
                ? { code: 'PM2_ERROR', message: tunnelRes.value.error }
                : tunnelRes.error,
            };
    }

    auditRepo.insert({
      userId: user.id,
      username: user.username,
      nodeId,
      action: `plugin:install ${pluginName}`,
      status: res.ok ? 'success' : 'failure',
      ipAddress: req.ip,
      detailsJson: JSON.stringify({ pluginName }),
    });

    if (!res.ok) {
      return reply.status(500).send({ code: res.error.code, message: res.error.message });
    }

    return reply.send({ success: true, pluginName });
  });

  fastify.post('/api/v1/nodes/:nodeId/plugins/uninstall', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'plugin:manage', `node:${nodeId}`);
    if (!user) return;

    const parsed = PluginUninstallRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const { pluginName } = parsed.data;
    let res: any;

    if (nodeId === localAgentCore.agentId) {
      res = await localAgentCore.pm2Manager.uninstallPlugin(pluginName as AllowedPm2Plugin);
    } else {
      const tunnelRes = await relayProxy.executeTunnelRequest(
        nodeId,
        '/plugins/uninstall',
        'POST',
        { pluginName },
        60_000,
      );
      res =
        tunnelRes.ok && !tunnelRes.value?.error
          ? { ok: true }
          : {
              ok: false,
              error: tunnelRes.ok
                ? { code: 'PM2_ERROR', message: tunnelRes.value.error }
                : tunnelRes.error,
            };
    }

    auditRepo.insert({
      userId: user.id,
      username: user.username,
      nodeId,
      action: `plugin:uninstall ${pluginName}`,
      status: res.ok ? 'success' : 'failure',
      ipAddress: req.ip,
      detailsJson: JSON.stringify({ pluginName }),
    });

    if (!res.ok) {
      return reply.status(500).send({ code: res.error.code, message: res.error.message });
    }

    return reply.send({ success: true, pluginName });
  });

};
