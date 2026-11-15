import os from 'node:os';
import {
  WSMessageType,
  WSMessage,
  HandshakeInitSchema,
  HandshakeResponsePayload,
} from '@pm2-webui/shared';
import { ApiContext } from '../types.js';

export const registerNodesRoutes = (ctx: ApiContext): void => {
  const { fastify, authorizeUser, serveInstallScript } = ctx;
  const { nodeRegistry, relayProxy, localAgentCore } = ctx.deps;

  fastify.get('/install.sh', serveInstallScript);
  fastify.get('/install-agent.sh', serveInstallScript);
  fastify.get('/api/v1/install.sh', serveInstallScript);

  // 2. Node Registry Endpoints
  fastify.get('/api/v1/nodes', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'node:view');
    if (!user) return;

    const nodesRes = nodeRegistry.listNodes();
    if (!nodesRes.ok) {
      return reply.status(500).send({ code: nodesRes.error.code, message: nodesRes.error.message });
    }

    // Annotate with live connectivity status and hardware capacity
    const annotated = nodesRes.value.map((n) => {
      const latestMetrics = relayProxy.getLatestMetricsForNode(n.id);
      const cpuCores =
        n.cpuCores ||
        (n.id === localAgentCore.agentId
          ? os.cpus()?.length || 1
          : latestMetrics?.host?.cpu?.cores || undefined);

      return {
        ...n,
        cpuCores,
        isOnline: n.id === localAgentCore.agentId || relayProxy.isAgentConnected(n.id),
        isMaster: n.id === localAgentCore.agentId,
      };
    });

    return reply.send(annotated);
  });

  fastify.get('/api/v1/nodes/:nodeId', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'node:view', `node:${nodeId}`);
    if (!user) return;
    const nodeRes = nodeRegistry.getNode(nodeId);
    if (!nodeRes.ok || !nodeRes.value) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'Node not found' });
    }

    const latestMetrics = relayProxy.getLatestMetricsForNode(nodeId);
    const cpuCores =
      nodeRes.value.cpuCores ||
      (nodeId === localAgentCore.agentId
        ? os.cpus()?.length || 1
        : latestMetrics?.host?.cpu?.cores || undefined);

    return reply.send({
      ...nodeRes.value,
      cpuCores,
      isOnline: nodeId === localAgentCore.agentId || relayProxy.isAgentConnected(nodeId),
      isMaster: nodeId === localAgentCore.agentId,
    });
  });

  fastify.post('/api/v1/nodes/:nodeId/approve', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'node:approve');
    if (!user) return;

    const { nodeId } = req.params as { nodeId: string };
    const approveRes = nodeRegistry.approveNode(nodeId, user.sub, req.ip);
    if (!approveRes.ok) {
      const status =
        approveRes.error.code === 'NOT_FOUND'
          ? 404
          : approveRes.error.code === 'FORBIDDEN'
            ? 403
            : approveRes.error.code === 'VALIDATION_ERROR'
              ? 400
              : 500;
      return reply
        .status(status)
        .send({ code: approveRes.error.code, message: approveRes.error.message });
    }

    return reply.send({ success: true });
  });

  fastify.post('/api/v1/nodes/:nodeId/reject', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'node:approve');
    if (!user) return;

    const { nodeId } = req.params as { nodeId: string };
    const { reason = 'Rejected by administrator' } = (req.body as any) || {};
    const rejectRes = nodeRegistry.rejectNode(nodeId, user.sub, reason, req.ip);
    if (!rejectRes.ok) {
      return reply
        .status(500)
        .send({ code: rejectRes.error.code, message: rejectRes.error.message });
    }

    return reply.send({ success: true });
  });

  fastify.delete('/api/v1/nodes/:nodeId', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'node:delete');
    if (!user) return;

    const { nodeId } = req.params as { nodeId: string };
    if (localAgentCore && nodeId === localAgentCore.agentId) {
      return reply
        .status(400)
        .send({ code: 'INVALID_OPERATION', message: 'Cannot delete the local Master node' });
    }

    // Terminate live relay socket if open and drop cached metrics
    relayProxy.removeAgentSocket(nodeId, undefined, true);

    const deleteRes = nodeRegistry.deleteNode(nodeId, user.sub, req.ip);
    if (!deleteRes.ok) {
      return reply
        .status(500)
        .send({ code: deleteRes.error.code, message: deleteRes.error.message });
    }

    return reply.send({ success: true });
  });

  // 8. Agent WebSocket Handshake Route
  fastify.get('/api/v1/agent/connect', { websocket: true }, (socket, req) => {
    let pendingAgentId: string | null = null;
    let authenticatedAgentId: string | null = null;
    const forwarded = req.headers['x-forwarded-for'];
    const remoteIp =
      (typeof forwarded === 'string'
        ? forwarded.split(',')[0]?.trim()
        : Array.isArray(forwarded)
          ? forwarded[0]
          : null) ||
      req.ip ||
      req.socket?.remoteAddress ||
      '127.0.0.1';
    const cleanRemoteIp = remoteIp.replace(/^::ffff:/, '');

    socket.on('message', (data: any) => {
      try {
        const msg = JSON.parse(data.toString()) as WSMessage<any>;

        if (msg.type === WSMessageType.AGENT_HANDSHAKE_INIT) {
          const parsedInit = HandshakeInitSchema.safeParse(msg.payload);
          if (!parsedInit.success) {
            socket.send(
              JSON.stringify({
                id: msg.id,
                type: WSMessageType.AGENT_HANDSHAKE_REJECT,
                payload: { message: 'Invalid handshake init payload' },
                timestamp: Date.now(),
              }),
            );
            socket.close(4002, 'Invalid handshake init payload');
            return;
          }
          const init = parsedInit.data;
          pendingAgentId = init.agentId;

          const effectiveIp =
            init.ipAddress && init.ipAddress !== '127.0.0.1' && init.ipAddress !== '::1'
              ? init.ipAddress
              : cleanRemoteIp !== '127.0.0.1' && cleanRemoteIp !== '::1'
                ? cleanRemoteIp
                : init.ipAddress || '127.0.0.1';

          const challengeRes = nodeRegistry.initiateHandshake({
            ...init,
            ipAddress: effectiveIp,
          });
          if (challengeRes.ok) {
            socket.send(
              JSON.stringify({
                id: msg.id,
                type: WSMessageType.AGENT_HANDSHAKE_CHALLENGE,
                payload: challengeRes.value,
                timestamp: Date.now(),
              }),
            );
          }
        } else if (msg.type === WSMessageType.AGENT_HANDSHAKE_RESPONSE) {
          if (!pendingAgentId) return;
          const resp = msg.payload as HandshakeResponsePayload;

          const ackRes = nodeRegistry.verifyHandshakeResponse({
            agentId: pendingAgentId,
            signature: resp.signature,
            timestamp: resp.timestamp,
            ecdhPublicKey: resp.ecdhPublicKey,
          });

          if (ackRes.ok) {
            if (ackRes.value.status === 'online') {
              authenticatedAgentId = pendingAgentId;
              const sessionKey = nodeRegistry.consumeSessionKey(authenticatedAgentId);
              relayProxy.registerAgentSocket(
                authenticatedAgentId,
                socket,
                sessionKey ?? undefined,
              );
            }
            socket.send(
              JSON.stringify({
                id: msg.id,
                type: WSMessageType.AGENT_HANDSHAKE_ACK,
                payload: ackRes.value,
                timestamp: Date.now(),
              }),
            );
          } else {
            socket.send(
              JSON.stringify({
                id: msg.id,
                type: WSMessageType.AGENT_HANDSHAKE_REJECT,
                payload: { message: ackRes.error.message },
                timestamp: Date.now(),
              }),
            );
            socket.close(4003, ackRes.error.message);
          }
        } else {
          if (authenticatedAgentId) {
            relayProxy.handleAgentMessage(authenticatedAgentId, data.toString());
          }
        }
      } catch (error) {
        fastify.log.error(error, 'Error in Agent WebSocket connection');
      }
    });

    socket.on('close', () => {
      if (authenticatedAgentId) {
        relayProxy.removeAgentSocket(authenticatedAgentId, socket);
      }
    });
  });
};
