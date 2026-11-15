import { GlobalSettingsSchema, PaginationQuerySchema, UserPreferencesSchema } from '@pm2-webui/shared';
import { ApiContext } from '../types.js';

export const registerSettingsRoutes = (ctx: ApiContext): void => {
  const { fastify, authenticate, authorizeUser } = ctx;
  const { auditRepo, settingsRepo, usersRepo } = ctx.deps;

  fastify.get('/api/v1/users/preferences', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;

    const prefs = usersRepo.getPreferences(user.sub);
    return reply.send(prefs.ok ? prefs.value : {});
  });

  fastify.put('/api/v1/users/preferences', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;

    const parsed = UserPreferencesSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const updated = usersRepo.updatePreferences(user.sub, parsed.data);
    if (!updated.ok) {
      return reply.status(500).send({ code: updated.error.code, message: updated.error.message });
    }
    return reply.send(updated.value);
  });

  // 7. Audit Trail Endpoints
  fastify.get('/api/v1/audit', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'audit:view');
    if (!user) return;

    const rawQuery = (req.query || {}) as Record<string, any>;
    const pagination = PaginationQuerySchema.safeParse(rawQuery);
    if (!pagination.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: pagination.error.issues });
    }
    const { nodeId, action, status } = rawQuery;
    const auditRes = auditRepo.list({
      page: pagination.data.page,
      limit: pagination.data.limit,
      nodeId,
      action,
      status,
    });

    return reply.send(auditRes.ok ? auditRes.value : { logs: [], total: 0 });
  });

  // 6. Settings Endpoints
  fastify.get('/api/v1/settings', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'settings:view');
    if (!user) return;

    const settingsRes = settingsRepo.getGlobalSettings();
    return reply.send(settingsRes.ok ? settingsRes.value : {});
  });

  fastify.put('/api/v1/settings', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'settings:manage');
    if (!user) return;

    const parsed = GlobalSettingsSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const updatedRes = settingsRepo.updateGlobalSettings(parsed.data);
    if (!updatedRes.ok) {
      return reply
        .status(500)
        .send({ code: updatedRes.error.code, message: updatedRes.error.message });
    }
    return reply.send(updatedRes.value);
  });

};
