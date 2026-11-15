import { FastifyInstance } from 'fastify';
import { ApiRoutesDeps, RequestUserContext, ApiContext } from './types.js';
import { createApiContext } from './context.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerNodesRoutes } from './routes/nodes.js';
import { registerProcessesRoutes } from './routes/processes.js';
import { registerObservabilityRoutes } from './routes/observability.js';
import { registerLogsRoutes } from './routes/logs.js';
import { registerPluginsRoutes } from './routes/plugins.js';
import { registerDeploymentsRoutes } from './routes/deployments.js';
import { registerSettingsRoutes } from './routes/settings.js';

export type { ApiRoutesDeps, RequestUserContext, ApiContext };

export const registerApiRoutes = async (
  fastify: FastifyInstance,
  deps: ApiRoutesDeps,
): Promise<void> => {
  const ctx = createApiContext(fastify, deps);

  registerAuthRoutes(ctx);
  registerNodesRoutes(ctx);
  registerProcessesRoutes(ctx);
  registerObservabilityRoutes(ctx);
  registerLogsRoutes(ctx);
  registerPluginsRoutes(ctx);
  registerDeploymentsRoutes(ctx);
  registerSettingsRoutes(ctx);
};
