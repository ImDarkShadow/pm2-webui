import crypto from 'node:crypto';
import {
  CreateGitAppSchema,
  UpdateGitAppSchema,
  DeployTriggerSchema,
  ClusterDeploySchema,
  ClusterRollbackSchema,
  WSMessageType,
} from '@pm2-webui/shared';
import { ApiContext } from '../types.js';

export const registerDeploymentsRoutes = (ctx: ApiContext): void => {
  const { fastify, authorizeUser } = ctx;
  const { gitAppsRepo, deploymentsRepo, auditRepo, nodeRegistry, relayProxy, localAgentCore } = ctx.deps;

  const runDeploymentTask = (
    app: any,
    deploymentId: string,
    startedAt: number,
    options: {
      branch: string;
      commitHash?: string;
      triggerType: 'manual' | 'webhook';
      triggeredByUsername: string;
    },
  ) => {
    if (app.nodeId === localAgentCore.agentId) {
      localAgentCore.deployEngine
        .deployApp(app, {
          ...options,
          onLog: (chunk) => {
            deploymentsRepo.appendLogs(deploymentId, chunk);
          },
        })
        .then((deployRes) => {
          if (deployRes.ok) {
            const rec = deployRes.value;
            deploymentsRepo.updateStatus(deploymentId, rec.status, {
              logs: rec.logs,
              finishedAt: rec.finishedAt,
              durationMs: rec.durationMs,
              errorMessage: rec.errorMessage,
            });
            if (rec.status === 'success') {
              gitAppsRepo.update(app.id, {
                commitHash: rec.commitHash,
                commitMessage: rec.commitMessage,
                commitAuthor: rec.commitAuthor,
                branch: rec.branch,
              });
            }
          } else {
            deploymentsRepo.updateStatus(deploymentId, 'failed', {
              finishedAt: Date.now(),
              durationMs: Date.now() - startedAt,
              errorMessage: deployRes.error.message,
            });
          }
        })
        .catch((err) => {
          deploymentsRepo.updateStatus(deploymentId, 'failed', {
            errorMessage: err?.message || 'Deployment runner error',
            finishedAt: Date.now(),
            durationMs: Date.now() - startedAt,
          });
        });
    } else {
      relayProxy
        .executeTunnelRequest(app.nodeId, '/deploy/app', 'POST', { app, options }, 300_000)
        .then((remoteRes) => {
          const payload = remoteRes.ok ? remoteRes.value : null;
          const depRecord =
            payload?.ok === true
              ? payload.value
              : payload?.deployment || (payload?.status ? payload : null);
          if (remoteRes.ok && depRecord && depRecord.status === 'success') {
            deploymentsRepo.updateStatus(deploymentId, 'success', {
              logs: depRecord.logs || '',
              finishedAt: depRecord.finishedAt || Date.now(),
              durationMs: depRecord.durationMs || Date.now() - startedAt,
            });
            gitAppsRepo.update(app.id, {
              commitHash: depRecord.commitHash || options.commitHash,
              commitMessage: depRecord.commitMessage,
              commitAuthor: depRecord.commitAuthor,
              branch: options.branch,
            });
          } else {
            const errMsg = !remoteRes.ok
              ? remoteRes.error.message
              : depRecord?.errorMessage ||
                payload?.error?.message ||
                payload?.error ||
                'Remote deployment failed';
            deploymentsRepo.updateStatus(deploymentId, 'failed', {
              logs: depRecord?.logs || `[FAILED on worker ${app.nodeId}] ${errMsg}`,
              finishedAt: Date.now(),
              durationMs: Date.now() - startedAt,
              errorMessage: errMsg,
            });
          }
        })
        .catch((err) => {
          deploymentsRepo.updateStatus(deploymentId, 'failed', {
            finishedAt: Date.now(),
            durationMs: Date.now() - startedAt,
            errorMessage: err?.message || 'Remote deployment failed',
          });
        });
    }
  };

  // 7. Git Deployments & Version Control Endpoints
  fastify.get('/api/v1/deploy/apps', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:view');
    if (!user) return;

    const appsRes = gitAppsRepo.list();
    return reply.send(appsRes.ok ? appsRes.value : []);
  });

  fastify.post('/api/v1/deploy/apps', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:create');
    if (!user) return;

    const parsed = CreateGitAppSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const createRes = gitAppsRepo.create(parsed.data);
    if (!createRes.ok) {
      return reply
        .status(409)
        .send({ code: createRes.error.code, message: createRes.error.message });
    }

    const { env: _redactedEnv, ...auditDetails } = parsed.data;
    auditRepo.insert({
      timestamp: Date.now(),
      userId: user.id,
      username: user.username,
      nodeId: parsed.data.nodeId,
      processName: parsed.data.name,
      action: 'deploy:create',
      status: 'success',
      ipAddress: req.ip,
      detailsJson: JSON.stringify(auditDetails),
    });

    return reply.status(201).send(createRes.value);
  });

  fastify.get('/api/v1/deploy/apps/:appId', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:view');
    if (!user) return;

    const { appId } = req.params as { appId: string };
    const appRes = gitAppsRepo.findById(appId);
    if (!appRes.ok || !appRes.value) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'Git app not found' });
    }

    return reply.send(appRes.value);
  });

  fastify.put('/api/v1/deploy/apps/:appId', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:update');
    if (!user) return;

    const { appId } = req.params as { appId: string };
    const parsed = UpdateGitAppSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const updateRes = gitAppsRepo.update(appId, parsed.data);
    if (!updateRes.ok) {
      return reply
        .status(500)
        .send({ code: updateRes.error.code, message: updateRes.error.message });
    }

    return reply.send(updateRes.value);
  });

  fastify.delete('/api/v1/deploy/apps/:appId', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:delete');
    if (!user) return;

    const { appId } = req.params as { appId: string };
    const appRes = gitAppsRepo.findById(appId);
    if (appRes.ok && appRes.value) {
      const app = appRes.value;
      if (app.nodeId === localAgentCore.agentId) {
        await localAgentCore.deployEngine.deleteApp(appId, app.name).catch(() => {});
      } else {
        await relayProxy
          .executeTunnelRequest(app.nodeId, '/deploy/delete', 'POST', {
            appId,
            processName: app.name,
          })
          .catch(() => {});
      }
    }

    gitAppsRepo.deleteApp(appId);
    return reply.send({ success: true, message: 'Git app deleted successfully' });
  });

  fastify.post('/api/v1/deploy/apps/:appId/deploy', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:trigger');
    if (!user) return;

    const { appId } = req.params as { appId: string };
    const parsed = DeployTriggerSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const appRes = gitAppsRepo.findById(appId);
    if (!appRes.ok || !appRes.value) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'Git app not found' });
    }

    const app = appRes.value;
    const deploymentId = crypto.randomUUID();
    const branch = parsed.data.branch || app.branch || 'main';

    const initialRecord = {
      id: deploymentId,
      appId: app.id,
      appName: app.name,
      nodeId: app.nodeId,
      releaseId: `rel_${Date.now()}`,
      commitHash: parsed.data.commitHash || 'latest',
      branch,
      status: 'building' as const,
      triggerType: 'manual' as const,
      triggeredByUsername: user.username,
      logs: `[PM2 Web UI] Deployment queued by ${user.username}...\n`,
      startedAt: Date.now(),
    };

    deploymentsRepo.create(initialRecord);

    runDeploymentTask(app, deploymentId, initialRecord.startedAt, {
      branch,
      commitHash: parsed.data.commitHash,
      triggerType: 'manual',
      triggeredByUsername: user.username,
    });

    return reply.status(202).send(initialRecord);
  });

  fastify.post('/api/v1/deploy/apps/:appId/rollback/:deployId', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:rollback');
    if (!user) return;

    const { appId, deployId } = req.params as { appId: string; deployId: string };
    const appRes = gitAppsRepo.findById(appId);
    if (!appRes.ok || !appRes.value) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'Git app not found' });
    }

    const targetDeployRes = deploymentsRepo.findById(deployId);
    if (!targetDeployRes.ok || !targetDeployRes.value || targetDeployRes.value.appId !== appId) {
      return reply
        .status(404)
        .send({ code: 'NOT_FOUND', message: 'Target deployment record not found' });
    }

    const app = appRes.value;
    let rollbackRecord: any;
    if (app.nodeId === localAgentCore.agentId) {
      const rollbackRes = await localAgentCore.deployEngine.rollbackApp(
        app,
        targetDeployRes.value.releaseId,
        { triggeredByUsername: user.username },
      );
      if (!rollbackRes.ok) {
        return reply
          .status(500)
          .send({ code: rollbackRes.error.code, message: rollbackRes.error.message });
      }
      rollbackRecord = rollbackRes.value;
    } else {
      const remoteRes = await relayProxy.executeTunnelRequest(
        app.nodeId,
        '/deploy/rollback',
        'POST',
        {
          app,
          releaseId: targetDeployRes.value.releaseId,
          triggeredByUsername: user.username,
        },
        120_000,
      );
      const payload = remoteRes.ok ? remoteRes.value : null;
      if (!remoteRes.ok || !payload?.ok) {
        const message = !remoteRes.ok
          ? remoteRes.error.message
          : payload?.error?.message || 'Remote rollback failed';
        return reply.status(502).send({ code: 'ROLLBACK_FAILED', message });
      }
      rollbackRecord = payload.value;
    }

    deploymentsRepo.create(rollbackRecord);

    gitAppsRepo.update(appId, {
      commitHash: targetDeployRes.value.commitHash,
      commitMessage: `[Rollback] ${targetDeployRes.value.commitMessage || targetDeployRes.value.releaseId}`,
    });

    return reply.send(rollbackRecord);
  });

  // Coordinated Multi-Node Cluster Deploy
  fastify.post('/api/v1/deploy/apps/:appId/cluster-deploy', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:trigger');
    if (!user) return;

    const { appId } = req.params as { appId: string };
    const appRes = gitAppsRepo.findById(appId);
    if (!appRes.ok || !appRes.value) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'Git app not found' });
    }

    const parsed = ClusterDeploySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const app = appRes.value;
    const nodesRes = nodeRegistry.listNodes();
    const onlineNodes = (nodesRes.ok ? nodesRes.value : []).filter((n) => n.status === 'online');

    const targetNodeIds =
      parsed.data.targetNodeIds && parsed.data.targetNodeIds.length > 0
        ? parsed.data.targetNodeIds
        : onlineNodes.map((n) => n.id);

    const startTime = Date.now();
    const successfulNodes: string[] = [];
    const failedNodes: { nodeId: string; error: string }[] = [];

    await Promise.all(
      targetNodeIds.map(async (nodeId) => {
        try {
          if (nodeId === localAgentCore.agentId) {
            const depRes = await localAgentCore.deployEngine.deployApp(
              { ...app, branch: parsed.data.branch || app.branch },
              {
                commitHash: parsed.data.commitHash,
                triggeredByUsername: user.username,
              },
            );
            if (depRes.ok) {
              successfulNodes.push(nodeId);
              deploymentsRepo.create(depRes.value);
            } else {
              failedNodes.push({ nodeId, error: depRes.error.message });
            }
          } else {
            const remoteRes = await relayProxy.sendCommandToAgent(
              nodeId,
              WSMessageType.PROCESS_ACTION_REQ,
              {
                action: 'deploy',
                target: app.name,
                app,
                branch: parsed.data.branch || app.branch,
                commitHash: parsed.data.commitHash,
                triggeredByUsername: user.username,
              },
              300_000,
            );
            if (remoteRes.ok) {
              successfulNodes.push(nodeId);
            } else {
              failedNodes.push({ nodeId, error: remoteRes.error.message });
            }
          }
        } catch (err: any) {
          failedNodes.push({ nodeId, error: err.message || 'Deploy error' });
        }
      }),
    );

    auditRepo.insert({
      userId: user.sub,
      username: user.username,
      action: `deploy:cluster_deploy for ${app.name}`,
      status: failedNodes.length === 0 ? 'success' : 'failure',
      ipAddress: req.ip,
      detailsJson: JSON.stringify({
        successfulNodes,
        failedNodes,
        durationMs: Date.now() - startTime,
      }),
    });

    return reply.send({
      appId,
      successfulNodes,
      failedNodes,
      durationMs: Date.now() - startTime,
      branch: parsed.data.branch || app.branch,
      commitHash: parsed.data.commitHash,
    });
  });

  // Coordinated Multi-Node Cluster Rollback
  fastify.post('/api/v1/deploy/apps/:appId/cluster-rollback', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:rollback');
    if (!user) return;

    const { appId } = req.params as { appId: string };
    const appRes = gitAppsRepo.findById(appId);
    if (!appRes.ok || !appRes.value) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'Git app not found' });
    }
    const app = appRes.value;

    const parsed = ClusterRollbackSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const { deployId, targetNodeIds } = parsed.data;
    const targetDeployRes = deploymentsRepo.findById(deployId);
    if (!targetDeployRes.ok || !targetDeployRes.value) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'Target deployment not found' });
    }
    const targetDeploy = targetDeployRes.value;

    const nodesRes = nodeRegistry.listNodes();
    const onlineNodes = (nodesRes.ok ? nodesRes.value : []).filter((n) => n.status === 'online');
    const nodesToRollback =
      targetNodeIds && targetNodeIds.length > 0 ? targetNodeIds : onlineNodes.map((n) => n.id);

    const successfulNodes: string[] = [];
    const failedNodes: { nodeId: string; error: string }[] = [];

    await Promise.all(
      nodesToRollback.map(async (nodeId) => {
        try {
          if (nodeId === localAgentCore.agentId) {
            const rollbackRes = await localAgentCore.deployEngine.rollbackApp(
              app,
              targetDeploy.releaseId,
              { triggeredByUsername: user.username },
            );
            if (rollbackRes.ok) {
              successfulNodes.push(nodeId);
              deploymentsRepo.create(rollbackRes.value);
            } else {
              failedNodes.push({ nodeId, error: rollbackRes.error.message });
            }
          } else {
            const remoteRes = await relayProxy.sendCommandToAgent(
              nodeId,
              WSMessageType.PROCESS_ACTION_REQ,
              {
                action: 'rollback',
                target: app.name,
                app,
                releaseId: targetDeploy.releaseId,
                triggeredByUsername: user.username,
              },
              120_000,
            );
            if (remoteRes.ok) {
              successfulNodes.push(nodeId);
            } else {
              failedNodes.push({ nodeId, error: remoteRes.error.message });
            }
          }
        } catch (err: any) {
          failedNodes.push({ nodeId, error: err.message || 'Rollback error' });
        }
      }),
    );

    return reply.send({
      appId,
      targetDeployId: deployId,
      successfulNodes,
      failedNodes,
    });
  });

  fastify.get('/api/v1/deploy/apps/:appId/deployments', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:view');
    if (!user) return;

    const { appId } = req.params as { appId: string };
    const listRes = deploymentsRepo.listByApp(appId, 50);
    return reply.send(listRes.ok ? listRes.value : []);
  });

  fastify.get('/api/v1/deploy/deployments/:deployId', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:view');
    if (!user) return;

    const { deployId } = req.params as { deployId: string };
    const depRes = deploymentsRepo.findById(deployId);
    if (!depRes.ok || !depRes.value) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'Deployment not found' });
    }

    return reply.send(depRes.value);
  });

  fastify.get('/api/v1/deploy/recent', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'deploy:view');
    if (!user) return;

    const listRes = deploymentsRepo.listRecent(20);
    return reply.send(listRes.ok ? listRes.value : []);
  });

  // Public GitHub / GitLab Webhook Endpoint (Scoped plugin for raw buffer capture & safe HMAC)
  fastify.register(async function webhookRoutes(scoped) {
    scoped.removeAllContentTypeParsers();
    scoped.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (req, body: Buffer, done) => {
        try {
          (req as any).rawBody = body;
          const json = body.length > 0 ? JSON.parse(body.toString('utf8')) : {};
          done(null, json);
        } catch (err: any) {
          err.statusCode = 400;
          done(err, undefined);
        }
      },
    );

    scoped.post('/api/v1/deploy/webhook/:appId', async (req, reply) => {
      const { appId } = req.params as { appId: string };
      const appRes = gitAppsRepo.findById(appId);
      if (!appRes.ok || !appRes.value) {
        return reply.status(404).send({ code: 'NOT_FOUND', message: 'App not found' });
      }

      const app = appRes.value;
      if (!app.autoDeploy) {
        return reply
          .status(400)
          .send({ code: 'AUTO_DEPLOY_DISABLED', message: 'Auto-deploy is disabled for this app' });
      }

      // Verify HMAC SHA256 Signature (GitHub) or Secret Token (GitLab)
      const githubSig = req.headers['x-hub-signature-256'] as string | undefined;
      const gitlabToken = req.headers['x-gitlab-token'] as string | undefined;

      let isAuthorized = false;

      if (gitlabToken && app.webhookSecret) {
        const tokBuf = Buffer.from(gitlabToken, 'utf8');
        const secBuf = Buffer.from(app.webhookSecret, 'utf8');
        if (tokBuf.length === secBuf.length && crypto.timingSafeEqual(tokBuf, secBuf)) {
          isAuthorized = true;
        }
      } else if (githubSig && app.webhookSecret) {
        const rawBodyBuffer = (req as any).rawBody || Buffer.from(JSON.stringify(req.body));
        const computedHmac = `sha256=${crypto.createHmac('sha256', app.webhookSecret).update(rawBodyBuffer).digest('hex')}`;
        const sigBuf = Buffer.from(githubSig, 'utf8');
        const compBuf = Buffer.from(computedHmac, 'utf8');
        if (sigBuf.length === compBuf.length && crypto.timingSafeEqual(sigBuf, compBuf)) {
          isAuthorized = true;
        }
      }

      if (!isAuthorized) {
        return reply
          .status(401)
          .send({ code: 'INVALID_SIGNATURE', message: 'Webhook signature or secret token invalid' });
      }

      const body = (req.body || {}) as any;
      const ref = body.ref as string | undefined;
      const expectedRef = `refs/heads/${app.branch}`;

      if (ref && ref !== expectedRef) {
        return reply.send({
          message: `Push ignored for branch ${ref}. App configured for ${app.branch}`,
        });
      }

      const deploymentId = crypto.randomUUID();
      const initialRecord = {
        id: deploymentId,
        appId: app.id,
        appName: app.name,
        nodeId: app.nodeId,
        releaseId: `rel_${Date.now()}`,
        commitHash: body.after || body.checkout_sha || 'webhook-push',
        branch: app.branch,
        status: 'building' as const,
        triggerType: 'webhook' as const,
        triggeredByUsername: body.pusher?.name || body.user_username || 'Git Webhook',
        logs: `[Webhook] Triggered by push to ${app.branch}...\n`,
        startedAt: Date.now(),
      };

      deploymentsRepo.create(initialRecord);

      runDeploymentTask(app, deploymentId, initialRecord.startedAt, {
        branch: app.branch,
        commitHash: body.after || body.checkout_sha,
        triggerType: 'webhook',
        triggeredByUsername: 'Git Webhook',
      });

      return reply.status(202).send({ message: 'Deployment triggered successfully', deploymentId });
    });
  });

};
