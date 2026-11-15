import os from 'node:os';
import path from 'node:path';
import {
  ProcessActionRequestSchema,
  BatchProcessActionSchema,
  ProcessScaleRequestSchema,
  ProcessActionTriggerRequestSchema,
  CrossNodeBatchActionSchema,
  ClusterProcessInfo,
  WSMessageType,
} from '@pm2-webui/shared';
import {
  getProcessCommitHistory,
  executeProcessGitPull,
  executeProcessGitRollback,
} from '@pm2-webui/agent-core';
import { ApiContext } from '../types.js';

export const registerProcessesRoutes = (ctx: ApiContext): void => {
  const { fastify, authorizeUser } = ctx;
  const { nodeRegistry, relayProxy, auditRepo, gitAppsRepo, localAgentCore } = ctx.deps;

  // 3. Process Control & Inspection Endpoints
  fastify.get('/api/v1/nodes/:nodeId/processes', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'process:view', `node:${nodeId}`);
    if (!user) return;

    if (nodeId === localAgentCore.agentId) {
      const listRes = await localAgentCore.pm2Manager.listProcesses('normal');
      if (!listRes.ok) {
        return reply.status(500).send({ code: listRes.error.code, message: listRes.error.message });
      }
      return reply.send(listRes.value);
    }

    // Remote node: relay tunnel
    const tunnelRes = await relayProxy.executeTunnelRequest(nodeId, '/processes', 'GET');
    if (!tunnelRes.ok) {
      return reply
        .status(502)
        .send({ code: tunnelRes.error.code, message: tunnelRes.error.message });
    }
    return reply.send(tunnelRes.value);
  });

  fastify.post('/api/v1/nodes/:nodeId/processes/action', async (req, reply) => {
    const user = await authorizeUser(
      req,
      reply,
      'process:manage',
      `node:${(req.params as any).nodeId}`,
    );
    if (!user) return;

    const { nodeId } = req.params as { nodeId: string };
    const parsed = ProcessActionRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    let execRes: any;
    if (nodeId === localAgentCore.agentId) {
      execRes = await localAgentCore.pm2Manager.executeAction(parsed.data, 'high');
    } else {
      execRes = await relayProxy.sendCommandToAgent(
        nodeId,
        WSMessageType.PROCESS_ACTION_REQ,
        parsed.data,
      );
    }

    auditRepo.insert({
      userId: user.sub,
      username: user.username,
      nodeId,
      processName: String(parsed.data.target),
      action: `process:${parsed.data.action}`,
      status: execRes.ok ? 'success' : 'failure',
      ipAddress: req.ip,
      detailsJson: JSON.stringify(parsed.data),
    });

    if (!execRes.ok) {
      return reply.status(500).send({ code: execRes.error.code, message: execRes.error.message });
    }

    return reply.send({ success: true });
  });

  // 3.1 Unified Cross-Server Process View
  fastify.get('/api/v1/processes/all', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'process:view');
    if (!user) return;

    const nodesRes = nodeRegistry.listNodes();
    const allNodes = nodesRes.ok ? nodesRes.value : [];
    const onlineNodes = allNodes.filter((n) => n.status === 'online');

    const promises = onlineNodes.map(async (node) => {
      try {
        let procs: any[] = [];
        if (node.id === localAgentCore.agentId) {
          const cached = localAgentCore.metricsCollector.getLatestFrame();
          if (cached) {
            procs = cached.processes as any[];
          } else {
            const res = await localAgentCore.pm2Manager.listProcesses('normal', { includeGit: false });
            if (res.ok) procs = res.value as any[];
          }
        } else {
          const cached = relayProxy.getLatestMetricsForNode(node.id);
          if (cached && cached.processes) {
            procs = cached.processes as any[];
          } else {
            const res = await relayProxy.executeTunnelRequest(node.id, '/processes', 'GET');
            if (res.ok && Array.isArray(res.value)) {
              procs = res.value;
            }
          }
        }
        const nodeCores =
          node.cpuCores ||
          (node.id === localAgentCore.agentId
            ? os.cpus()?.length || 1
            : relayProxy.getLatestMetricsForNode(node.id)?.host?.cpu?.cores || undefined);

        return procs.map((p) => ({
          ...p,
          nodeId: node.id,
          nodeHostname: node.hostname,
          nodeIp: node.ipAddress,
          cpuCores: p.cpuCores || nodeCores,
        })) as ClusterProcessInfo[];
      } catch {
        return [] as ClusterProcessInfo[];
      }
    });

    const results = await Promise.all(promises);
    const flattened = results.flat();
    return reply.send(flattened);
  });

  fastify.post('/api/v1/processes/batch-action', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'process:manage');
    if (!user) return;

    const parsed = CrossNodeBatchActionSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const { action, targets } = parsed.data;
    const successful: any[] = [];
    const failed: any[] = [];

    await Promise.all(
      targets.map(async ({ nodeId, pmId }) => {
        try {
          let res: any;
          if (nodeId === localAgentCore.agentId) {
            res = await localAgentCore.pm2Manager.executeAction({ action, target: pmId }, 'high');
          } else {
            res = await relayProxy.sendCommandToAgent(
              nodeId,
              WSMessageType.PROCESS_ACTION_REQ,
              { action, target: pmId },
              8000,
            );
          }

          if (res.ok) {
            successful.push({ nodeId, pmId });
            auditRepo.insert({
              userId: user.sub,
              username: user.username,
              nodeId,
              processName: String(pmId),
              action: `process:${action}`,
              status: 'success',
              ipAddress: req.ip,
            });
          } else {
            failed.push({ nodeId, pmId, error: res.error.message });
          }
        } catch (err: any) {
          failed.push({ nodeId, pmId, error: err.message || 'Operation failed' });
        }
      }),
    );

    return reply.send({ successful, failed });
  });

  fastify.post('/api/v1/nodes/:nodeId/processes/batch', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'process:manage', `node:${nodeId}`);
    if (!user) return;
    const parsed = BatchProcessActionSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    if (nodeId === localAgentCore.agentId) {
      const batchRes = await localAgentCore.pm2Manager.batchExecuteActions(
        parsed.data.action,
        parsed.data.targets,
      );
      if (!batchRes.ok) {
        return reply
          .status(500)
          .send({ code: batchRes.error.code, message: batchRes.error.message });
      }
      return reply.send(batchRes.value);
    }

    // Remote batch execution
    const successful: (string | number)[] = [];
    const failed: any[] = [];
    for (const target of parsed.data.targets) {
      const res = await relayProxy.sendCommandToAgent(nodeId, WSMessageType.PROCESS_ACTION_REQ, {
        action: parsed.data.action,
        target,
      });
      if (res.ok) successful.push(target);
      else failed.push({ target, error: res.error.message });
    }

    return reply.send({ successful, failed });
  });

  // Dynamic Cluster Scaling (Bounded by host CPU cores, audit-logged)
  fastify.post('/api/v1/nodes/:nodeId/processes/scale', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const user = await authorizeUser(req, reply, 'process:scale', `node:${nodeId}`);
    if (!user) return;

    const parsed = ProcessScaleRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const { target, instances } = parsed.data;

    // Determine max available CPU cores on target node
    let maxCores = 1;
    if (nodeId === localAgentCore.agentId) {
      maxCores = Math.max(os.cpus()?.length || 1, 1);
    } else {
      const nodeRes = nodeRegistry.getNode(nodeId);
      const metrics = relayProxy.getLatestMetricsForNode(nodeId);
      maxCores = Math.max(
        nodeRes.ok && nodeRes.value?.cpuCores
          ? nodeRes.value.cpuCores
          : metrics?.host?.cpu?.cores || os.cpus()?.length || 1,
        1,
      );
    }

    if (instances > maxCores) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: `Cannot scale process beyond the ${maxCores} available CPU core(s) on this host`,
      });
    }

    let res: any;
    if (nodeId === localAgentCore.agentId) {
      res = await localAgentCore.pm2Manager.scaleProcess(target, instances);
    } else {
      res = await relayProxy.sendCommandToAgent(nodeId, WSMessageType.PROCESS_ACTION_REQ, {
        action: 'scale',
        target,
        options: { instances },
      });
    }

    auditRepo.insert({
      userId: user.id,
      username: user.username,
      nodeId,
      processName: String(target),
      action: `process:scale to ${instances} instances`,
      status: res.ok ? 'success' : 'failure',
      ipAddress: req.ip,
      detailsJson: JSON.stringify({ target, instances }),
    });

    if (!res.ok) {
      return reply.status(500).send({ code: res.error.code, message: res.error.message });
    }

    return reply.send({ success: true, target, instances });
  });

  // Custom Axm Action Trigger (Validated against advertised action list, audit-logged)
  fastify.post('/api/v1/nodes/:nodeId/processes/:target/trigger-action', async (req, reply) => {
    const { nodeId, target } = req.params as { nodeId: string; target: string };
    const user = await authorizeUser(req, reply, 'process:action_trigger', `node:${nodeId}`);
    if (!user) return;

    const parsed = ProcessActionTriggerRequestSchema.safeParse({ ...(req.body as any), target });
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const { actionName, params } = parsed.data;

    let res: any;
    if (nodeId === localAgentCore.agentId) {
      let pmId = /^\d+$/.test(target) ? Number(target) : NaN;
      if (Number.isNaN(pmId)) {
        const desc = await localAgentCore.pm2Manager.describeProcess(target, 'high');
        if (!desc.ok || !desc.value) {
          return reply.status(404).send({ code: 'NOT_FOUND', message: `Process "${target}" not found` });
        }
        pmId = desc.value.pmId;
      }
      res = await localAgentCore.pm2Manager.triggerAction(pmId, actionName, params);
    } else {
      res = await relayProxy.sendCommandToAgent(nodeId, WSMessageType.PROCESS_ACTION_REQ, {
        action: 'trigger',
        target,
        actionName,
        params,
      });
    }

    auditRepo.insert({
      userId: user.id,
      username: user.username,
      nodeId,
      processName: String(target),
      action: `process:trigger_action ${actionName}`,
      status: res.ok ? 'success' : 'failure',
      ipAddress: req.ip,
      detailsJson: JSON.stringify({ actionName, params }),
    });

    if (!res.ok) {
      return reply.status(500).send({ code: res.error.code, message: res.error.message });
    }

    return reply.send({ success: true, result: res.value });
  });

  // Environment Variable View & Reveal (Milestone 17: Secret masking with audit logging)
  fastify.get('/api/v1/nodes/:nodeId/processes/:target/env', async (req, reply) => {
    const { nodeId, target } = req.params as { nodeId: string; target: string };
    const user = await authorizeUser(req, reply, 'process:view', `node:${nodeId}`);
    if (!user) return;

    if (nodeId === localAgentCore.agentId) {
      const describeRes = await localAgentCore.pm2Manager.describeProcess(target);
      if (!describeRes.ok || !describeRes.value) {
        return reply.status(404).send({ code: 'NOT_FOUND', message: 'Process not found' });
      }
      const rawEnv = describeRes.value.env || {};
      const maskedEnv: Record<string, string> = {};
      for (const k of Object.keys(rawEnv)) {
        maskedEnv[k] = '••••••••';
      }
      return reply.send({ env: maskedEnv });
    }

    const tunnelRes = await relayProxy.executeTunnelRequest(
      nodeId,
      `/processes/${encodeURIComponent(target)}/env`,
      'GET',
    );
    if (!tunnelRes.ok) {
      return reply.status(502).send({ code: tunnelRes.error.code, message: tunnelRes.error.message });
    }
    return reply.send(tunnelRes.value || { env: {} });
  });

  fastify.post('/api/v1/nodes/:nodeId/processes/:target/reveal-env', async (req, reply) => {
    const user = await authorizeUser(
      req,
      reply,
      'process:view_secrets',
      `node:${(req.params as any).nodeId}`,
    );
    if (!user) return;

    const { nodeId, target } = req.params as { nodeId: string; target: string };
    const { key } = (req.body as any) || {};

    if (!key || typeof key !== 'string') {
      return reply
        .status(400)
        .send({ code: 'VALIDATION_ERROR', message: 'Environment key required' });
    }

    let value: string | undefined;
    let found = false;
    if (nodeId === localAgentCore.agentId) {
      const describeRes = await localAgentCore.pm2Manager.describeProcess(target);
      if (!describeRes.ok || !describeRes.value || !describeRes.value.env) {
        return reply
          .status(404)
          .send({ code: 'NOT_FOUND', message: 'Process or environment not found' });
      }
      if (Object.hasOwn(describeRes.value.env, key)) {
        found = true;
        value = describeRes.value.env[key];
      }
    } else {
      const tunnelRes = await relayProxy.executeTunnelRequest(
        nodeId,
        `/processes/${encodeURIComponent(target)}/reveal-env`,
        'POST',
        { key },
      );
      if (!tunnelRes.ok) {
        return reply.status(502).send({ code: tunnelRes.error.code, message: tunnelRes.error.message });
      }
      if (tunnelRes.value?.value !== undefined) {
        found = true;
        value = tunnelRes.value.value;
      }
    }

    if (!found) {
      return reply
        .status(404)
        .send({ code: 'NOT_FOUND', message: `Environment key "${key}" not found` });
    }

    // Log secret reveal action to Audit Trail
    auditRepo.insert({
      userId: user.sub,
      username: user.username,
      nodeId,
      processName: target,
      action: 'process:reveal_env_secret',
      status: 'success',
      ipAddress: req.ip,
      detailsJson: JSON.stringify({ key }),
    });

    return reply.send({ key, value: value ?? '' });
  });

  // 3.4 Process Git Integration & Deployment Endpoints
  fastify.get('/api/v1/nodes/:nodeId/processes/:processName/git/commits', async (req, reply) => {
    const user = await authorizeUser(
      req,
      reply,
      'process:view',
      `node:${(req.params as any).nodeId}`,
    );
    if (!user) return;

    const { nodeId, processName } = req.params as { nodeId: string; processName: string };
    const limit = Math.min(Math.max(1, Number((req.query as any)?.limit || 15)), 50);

    if (nodeId === localAgentCore.agentId) {
      const describeRes = await localAgentCore.pm2Manager.describeProcess(processName);
      if (!describeRes.ok || !describeRes.value || !describeRes.value.cwd) {
        return reply
          .status(404)
          .send({ code: 'NOT_FOUND', message: `Process "${processName}" or cwd not found` });
      }
      const commitsRes = await getProcessCommitHistory(describeRes.value.cwd, limit);
      if (!commitsRes.ok) {
        return reply
          .status(500)
          .send({ code: commitsRes.error.code, message: commitsRes.error.message });
      }
      return reply.send({ commits: commitsRes.value });
    }

    const tunnelRes = await relayProxy.executeTunnelRequest(
      nodeId,
      `/processes/${encodeURIComponent(processName)}/git/commits`,
      'GET',
      { limit },
    );

    if (!tunnelRes.ok) {
      return reply.status(500).send({ code: tunnelRes.error.code, message: tunnelRes.error.message });
    }

    if (tunnelRes.value?.error) {
      return reply.status(500).send({ code: 'GIT_ERROR', message: tunnelRes.value.error });
    }

    const commits = Array.isArray(tunnelRes.value) ? tunnelRes.value : (tunnelRes.value?.commits || []);
    return reply.send({ commits });
  });

  fastify.post('/api/v1/nodes/:nodeId/processes/:processName/git/pull', async (req, reply) => {
    const user = await authorizeUser(
      req,
      reply,
      'process:manage',
      `node:${(req.params as any).nodeId}`,
    );
    if (!user) return;

    const { nodeId, processName } = req.params as { nodeId: string; processName: string };
    const rebase = (req.body as any)?.rebase !== false;

    let result: any;
    if (nodeId === localAgentCore.agentId) {
      const describeRes = await localAgentCore.pm2Manager.describeProcess(processName);
      if (!describeRes.ok || !describeRes.value || !describeRes.value.cwd) {
        return reply
          .status(404)
          .send({ code: 'NOT_FOUND', message: `Process "${processName}" or cwd not found` });
      }
      const pullRes = await executeProcessGitPull(describeRes.value.cwd, rebase);
      if (!pullRes.ok) {
        const status =
          pullRes.error.code === 'VALIDATION_ERROR'
            ? 400
            : pullRes.error.code === 'NOT_FOUND'
              ? 404
              : 500;
        return reply.status(status).send({ code: pullRes.error.code, message: pullRes.error.message });
      }
      await localAgentCore.pm2Manager.executeAction(
        { action: 'restart', target: describeRes.value.pmId },
        'high',
      );
      result = { success: true, ...pullRes.value };
    } else {
      const tunnelRes = await relayProxy.executeTunnelRequest(
        nodeId,
        `/processes/${encodeURIComponent(processName)}/git/pull`,
        'POST',
        { rebase },
      );
      if (!tunnelRes.ok) {
        return reply.status(500).send({ code: tunnelRes.error.code, message: tunnelRes.error.message });
      }
      if (tunnelRes.value?.error) {
        return reply.status(500).send({ code: 'GIT_ERROR', message: tunnelRes.value.error });
      }
      result = tunnelRes.value;
    }

    auditRepo.insert({
      userId: user.sub,
      username: user.username,
      nodeId,
      processName,
      action: 'process:git_pull',
      status: 'success',
      ipAddress: req.ip,
      detailsJson: JSON.stringify({ rebase }),
    });

    return reply.send(result);
  });

  fastify.post('/api/v1/nodes/:nodeId/processes/:processName/git/rollback', async (req, reply) => {
    const user = await authorizeUser(
      req,
      reply,
      'process:manage',
      `node:${(req.params as any).nodeId}`,
    );
    if (!user) return;

    const { nodeId, processName } = req.params as { nodeId: string; processName: string };
    const { commitHash } = (req.body as any) || {};

    if (!commitHash || typeof commitHash !== 'string') {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', message: 'Commit hash is required' });
    }

    let result: any;
    if (nodeId === localAgentCore.agentId) {
      const describeRes = await localAgentCore.pm2Manager.describeProcess(processName);
      if (!describeRes.ok || !describeRes.value || !describeRes.value.cwd) {
        return reply
          .status(404)
          .send({ code: 'NOT_FOUND', message: `Process "${processName}" or cwd not found` });
      }
      const rollbackRes = await executeProcessGitRollback(describeRes.value.cwd, commitHash);
      if (!rollbackRes.ok) {
        const status =
          rollbackRes.error.code === 'VALIDATION_ERROR'
            ? 400
            : rollbackRes.error.code === 'NOT_FOUND'
              ? 404
              : 500;
        return reply
          .status(status)
          .send({ code: rollbackRes.error.code, message: rollbackRes.error.message });
      }
      await localAgentCore.pm2Manager.executeAction(
        { action: 'restart', target: describeRes.value.pmId },
        'high',
      );
      result = { success: true, ...rollbackRes.value };
    } else {
      const tunnelRes = await relayProxy.executeTunnelRequest(
        nodeId,
        `/processes/${encodeURIComponent(processName)}/git/rollback`,
        'POST',
        { commitHash },
      );
      if (!tunnelRes.ok) {
        return reply.status(500).send({ code: tunnelRes.error.code, message: tunnelRes.error.message });
      }
      if (tunnelRes.value?.error) {
        return reply.status(500).send({ code: 'GIT_ERROR', message: tunnelRes.value.error });
      }
      result = tunnelRes.value;
    }

    auditRepo.insert({
      userId: user.sub,
      username: user.username,
      nodeId,
      processName,
      action: 'process:git_rollback',
      status: 'success',
      ipAddress: req.ip,
      detailsJson: JSON.stringify({ commitHash }),
    });

    return reply.send(result);
  });

  fastify.get('/api/v1/nodes/:nodeId/processes/:processName/git/status', async (req, reply) => {
    const { nodeId, processName } = req.params as { nodeId: string; processName: string };
    const user = await authorizeUser(req, reply, 'process:view', `node:${nodeId}`);
    if (!user) return;
    const appRes = gitAppsRepo.findByName(processName);
    const gitApp =
      appRes.ok && appRes.value && appRes.value.nodeId === nodeId ? appRes.value : null;

    return reply.send({
      isTracked: Boolean(gitApp),
      gitApp,
    });
  });

  fastify.post('/api/v1/nodes/:nodeId/processes/:processName/git/track', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:create');
    if (!user) return;

    const { nodeId, processName } = req.params as { nodeId: string; processName: string };

    const existing = gitAppsRepo.findByName(processName);
    if (existing.ok && existing.value) {
      return reply.send({
        success: true,
        alreadyTracked: true,
        app: existing.value,
      });
    }

    let proc: any = null;
    if (nodeId === localAgentCore.agentId) {
      const describeRes = await localAgentCore.pm2Manager.describeProcess(processName);
      if (describeRes.ok) proc = describeRes.value;
    } else {
      const tunnelRes = await relayProxy.executeTunnelRequest(nodeId, '/processes', 'GET');
      if (tunnelRes.ok && Array.isArray(tunnelRes.value)) {
        proc = tunnelRes.value.find(
          (p: any) => p.name === processName || String(p.pmId) === processName,
        );
      }
    }

    if (!proc) {
      return reply
        .status(404)
        .send({ code: 'NOT_FOUND', message: `Process "${processName}" not found on node` });
    }

    const git = proc.git || {};
    const repoUrl = git.remoteUrl || proc.cwd || `local://${processName}`;
    const branch = git.branch || 'main';
    const cwd = proc.cwd || process.cwd();
    const scriptPath = proc.scriptPath ? path.relative(cwd, proc.scriptPath) : 'index.js';

    const createRes = gitAppsRepo.create({
      name: processName,
      nodeId,
      repoUrl,
      branch,
      commitHash: git.commitHash,
      commitMessage: git.commitMessage,
      commitAuthor: git.commitAuthor,
      deployPath: cwd,
      startScript: scriptPath || 'index.js',
      execMode: proc.execMode || 'fork_mode',
      instances: proc.instances || 1,
      autoDeploy: false,
    });

    if (!createRes.ok) {
      return reply
        .status(500)
        .send({ code: createRes.error.code, message: createRes.error.message });
    }

    auditRepo.insert({
      userId: user.sub,
      username: user.username,
      nodeId,
      processName,
      action: 'deploy:track_process',
      status: 'success',
      ipAddress: req.ip,
      detailsJson: JSON.stringify(createRes.value),
    });

    return reply.status(201).send({
      success: true,
      alreadyTracked: false,
      app: createRes.value,
    });
  });

};
