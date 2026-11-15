import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { canUserPerformAction, PermissionAction } from '@pm2-webui/shared';
import { ApiRoutesDeps, RequestUserContext, ApiContext } from './types.js';
import { createSSEBroadcastManager } from '../observability/sseManager.js';

export const createApiContext = (fastify: FastifyInstance, deps: ApiRoutesDeps): ApiContext => {
  const { authService, apiTokenService } = deps;
  const sseBroadcastManager = deps.sseBroadcastManager || createSSEBroadcastManager();
  const ticketStore = new Map<string, { userId: string; expiresAt: number }>();

  // Periodically clean expired tickets
  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [ticket, entry] of ticketStore.entries()) {
      if (entry.expiresAt < now) {
        ticketStore.delete(ticket);
      }
    }
  }, 60_000);
  cleanupInterval.unref();
  fastify.addHook('onClose', (_instance, done) => {
    clearInterval(cleanupInterval);
    done();
  });

  const authenticate = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<RequestUserContext | null> => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      reply.status(401).send({ code: 'UNAUTHORIZED', message: 'Missing Authorization header' });
      return null;
    }

    const token = authHeader.slice(7);

    // 1. Personal Access Token
    if (token.startsWith('pm2_pat_')) {
      const patRes = await apiTokenService.verifyPat(token);
      if (!patRes.ok) {
        reply.status(401).send({ code: patRes.error.code, message: patRes.error.message });
        return null;
      }

      return {
        id: patRes.value.user.id,
        sub: patRes.value.user.id,
        username: patRes.value.user.username,
        roleId: patRes.value.user.roleId,
        roleName: patRes.value.user.roleName as any,
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
        isPat: true,
        patPermissions: patRes.value.permissions,
      };
    }

    // 2. JWT Access Token
    const verifyRes = authService.verifyAccessToken(token);
    if (!verifyRes.ok) {
      reply.status(401).send({ code: 'UNAUTHORIZED', message: verifyRes.error.message });
      return null;
    }

    return {
      ...verifyRes.value,
      isPat: false,
    };
  };

  const isAuthorized = (
    user: RequestUserContext,
    action: PermissionAction,
    targetScope?: any,
  ): boolean => {
    if (user.isPat && user.patPermissions) {
      return user.patPermissions.includes(action) && canUserPerformAction({ user, action, targetScope });
    }
    return canUserPerformAction({ user, action, targetScope });
  };

  const authorizeUser = async (
    req: FastifyRequest,
    reply: FastifyReply,
    action?: PermissionAction,
    targetScope?: any,
  ): Promise<RequestUserContext | null> => {
    const user = await authenticate(req, reply);
    if (!user) return null;
    if (action && !isAuthorized(user, action, targetScope)) {
      reply.status(403).send({ code: 'FORBIDDEN', message: 'Insufficient permissions' });
      return null;
    }
    return user;
  };

  const setRefreshTokenCookie = (reply: FastifyReply, token: string, req?: FastifyRequest) => {
    const cookieSecureEnv = process.env.COOKIE_SECURE?.toLowerCase();
    const secure =
      cookieSecureEnv === 'true'
        ? true
        : cookieSecureEnv === 'false'
          ? false
          : req
            ? req.protocol === 'https' ||
              String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim() === 'https'
            : process.env.NODE_ENV === 'production';

    reply.setCookie('pm2_refresh_token', token, {
      path: '/api/v1/auth',
      httpOnly: true,
      secure,
      sameSite: 'strict',
      maxAge: 30 * 24 * 60 * 60, // 30 days
    });
  };

  const serveInstallScript = async (req: FastifyRequest, reply: FastifyReply) => {
    const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
      .split(',')[0]
      ?.trim();
    const protocol = rawProto === 'https' ? 'https' : 'http';
    const rawHost =
      String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3005')
        .split(',')[0]
        ?.trim() || '';
    if (!/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost)) {
      return reply.status(400).send({ code: 'INVALID_HOST', message: 'Invalid Host header' });
    }
    const detectedMasterUrl = `${protocol}://${rawHost}`;

    const script = `#!/usr/bin/env bash
set -e

BOLD='\\033[1m'
GREEN='\\033[0;32m'
SKY='\\033[0;36m'
AMBER='\\033[0;33m'
RED='\\033[0;31m'
NC='\\033[0m'

echo -e "\${SKY}\${BOLD}======================================================\${NC}"
echo -e "\${SKY}\${BOLD}   PM2 Web UI — Worker Node Installer        \${NC}"
echo -e "\${SKY}\${BOLD}======================================================\${NC}\\n"

MASTER_URL="\${MASTER_WS_URL:-${detectedMasterUrl}}"
JOIN_TOKEN="\${JOIN_TOKEN:-}"
AGENT_HOSTNAME="\${AGENT_HOSTNAME:-$(hostname)}"
AGENT_PORT="\${AGENT_PORT:-4321}"
INSTALL_DIR="/opt/pm2-webui-agent"

while [[ $# -gt 0 ]]; do
  case $1 in
    --master=*) MASTER_URL="\${1#*=}"; shift ;;
    --master) MASTER_URL="$2"; shift 2 ;;
    --token=*) JOIN_TOKEN="\${1#*=}"; shift ;;
    --token) JOIN_TOKEN="$2"; shift 2 ;;
    --name=*) AGENT_HOSTNAME="\${1#*=}"; shift ;;
    --name) AGENT_HOSTNAME="$2"; shift 2 ;;
    --port=*) AGENT_PORT="\${1#*=}"; shift ;;
    --port) AGENT_PORT="$2"; shift 2 ;;
    *) shift ;;
  esac
done

echo -e "⚙️  Target Master:   \${GREEN}\${MASTER_URL}\${NC}"
echo -e "🏷️  Node Hostname:   \${GREEN}\${AGENT_HOSTNAME}\${NC}"
echo -e "🔌 Agent Port:      \${GREEN}\${AGENT_PORT}\${NC}"

if ! command -v node &> /dev/null; then
    echo -e "\${AMBER}Node.js not found. Installing Node.js 22 LTS...\${NC}"
    if command -v apt-get &> /dev/null; then
        sudo apt-get update -y && sudo apt-get install -y curl
        curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
        sudo apt-get install -y nodejs
    elif command -v yum &> /dev/null; then
        curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
        sudo yum install -y nodejs
    elif command -v dnf &> /dev/null; then
        curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
        sudo dnf install -y nodejs
    else
        echo -e "\${RED}Please install Node.js 22.13+ first.\${NC}"
        exit 1
    fi
fi

if ! command -v pm2 &> /dev/null; then
    echo -e "\${AMBER}Installing PM2 globally...\${NC}"
    npm install -g pm2
fi

if [ "$EUID" -eq 0 ]; then
    mkdir -p "$INSTALL_DIR"
else
    sudo mkdir -p "$INSTALL_DIR"
    sudo chown -R "$(whoami)":"$(whoami)" "$INSTALL_DIR"
fi
cd "$INSTALL_DIR"

cat <<EOF > "$INSTALL_DIR/.env"
MASTER_WS_URL=\${MASTER_URL}
AGENT_HOSTNAME=\${AGENT_HOSTNAME}
JOIN_TOKEN=\${JOIN_TOKEN}
AGENT_PORT=\${AGENT_PORT}
AGENT_DATA_DIR=\${INSTALL_DIR}/data
NODE_ENV=production
EOF

if command -v systemctl &> /dev/null; then
    SERVICE_FILE="/etc/systemd/system/pm2-webui-agent.service"
    SERVICE_CONTENT="[Unit]
Description=PM2 Web UI Worker Agent
After=network.target

[Service]
Type=simple
User=$(whoami)
WorkingDirectory=\${INSTALL_DIR}
EnvironmentFile=\${INSTALL_DIR}/.env
ExecStart=$(which npx) pm2-webui agent
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target"

    if [ "$EUID" -eq 0 ]; then
        echo "$SERVICE_CONTENT" > "$SERVICE_FILE"
        systemctl daemon-reload
        systemctl enable pm2-webui-agent
        systemctl restart pm2-webui-agent || true
    else
        echo "$SERVICE_CONTENT" | sudo tee "$SERVICE_FILE" > /dev/null
        sudo systemctl daemon-reload
        sudo systemctl enable pm2-webui-agent
        sudo systemctl restart pm2-webui-agent || true
    fi
else
    nohup npx pm2-webui agent > "$INSTALL_DIR/agent.log" 2>&1 &
fi

echo -e "\\n\${GREEN}\${BOLD}Worker node installed and running!\${NC}\\n"
`;
    return reply.type('text/plain; charset=utf-8').send(script);
  };

  return {
    fastify,
    deps,
    sseBroadcastManager,
    ticketStore,
    authenticate,
    isAuthorized,
    authorizeUser,
    setRefreshTokenCookie,
    serveInstallScript,
  };
};
