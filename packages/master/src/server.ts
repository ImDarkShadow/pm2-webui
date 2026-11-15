import fastify, { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import cookie from '@fastify/cookie';
import fs from 'node:fs';
import { registerApiRoutes, ApiRoutesDeps } from './api/index.js';

export interface MasterServerOptions extends ApiRoutesDeps {
  readonly port?: number;
  readonly host?: string;
  readonly webDistPath?: string;
  readonly tls?: {
    readonly cert: string | Buffer;
    readonly key: string | Buffer;
  };
}

export interface MasterServer {
  readonly fastify: FastifyInstance;
  readonly start: () => Promise<string>;
  readonly stop: () => Promise<void>;
}

export const createMasterServer = async (options: MasterServerOptions): Promise<MasterServer> => {
  const { port = 3005, host = '0.0.0.0', webDistPath, tls, ...apiDeps } = options;

  const certPath = process.env.SSL_CERT_PATH;
  const keyPath = process.env.SSL_KEY_PATH;
  const httpsConfig =
    tls ||
    (certPath && keyPath && fs.existsSync(certPath) && fs.existsSync(keyPath)
      ? { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }
      : undefined);

  const trustProxy = process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY === '1';
  const app = (
    httpsConfig
      ? fastify({ logger: true, trustProxy, https: httpsConfig })
      : fastify({ logger: true, trustProxy })
  ) as unknown as FastifyInstance;

  // Gracefully handle application/json with empty or whitespace bodies
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_req, body: string, done) => {
      if (!body || body.trim() === '') {
        done(null, {});
        return;
      }
      try {
        const json = JSON.parse(body);
        done(null, json);
      } catch (err: any) {
        err.statusCode = 400;
        done(err, undefined);
      }
    },
  );

  // Security & Performance Plugins (default to same-origin when CORS_ORIGIN is unset)
  const corsOriginEnv = process.env.CORS_ORIGIN?.trim();
  const corsOrigin = corsOriginEnv
    ? corsOriginEnv.split(',').map((o) => o.trim()).filter(Boolean)
    : false;
  await app.register(cors, {
    origin: corsOrigin,
    credentials: true,
  });

  await app.register(cookie);

  await app.register(helmet, {
    contentSecurityPolicy: false, // Vite React SPA in dev/prod
  });

  await app.register(rateLimit, {
    max: 2000,
    timeWindow: '1 minute',
  });

  await app.register(websocket);

  // Global Error Handler (Standardized error response, masks internal errors in production)
  app.setErrorHandler((error: any, request, reply) => {
    request.log.error(error);
    const statusCode =
      typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
        ? error.statusCode
        : 500;
    reply.status(statusCode).send({
      code: error.code || (statusCode === 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST'),
      message:
        statusCode === 500 && process.env.NODE_ENV === 'production'
          ? 'An unexpected internal server error occurred'
          : error.message || 'An error occurred',
    });
  });

  // Register all API routes & WebSocket gateway
  await registerApiRoutes(app, apiDeps);

  // Serve static UI bundle if webDistPath exists with SPA fallback for react-router
  if (webDistPath && fs.existsSync(webDistPath)) {
    await app.register(fastifyStatic, {
      root: webDistPath,
      prefix: '/',
    });

    app.setNotFoundHandler((req, reply) => {
      if (req.raw.method === 'GET' && !req.url.startsWith('/api') && !req.url.startsWith('/ws')) {
        reply.sendFile('index.html');
      } else {
        reply.status(404).send({ code: 'NOT_FOUND', message: 'Resource not found' });
      }
    });
  }

  const start = async (): Promise<string> => {
    const address = await app.listen({ port, host });
    return address;
  };

  const stop = async (): Promise<void> => {
    await app.close();
  };

  return {
    fastify: app,
    start,
    stop,
  };
};
