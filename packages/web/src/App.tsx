import React, { Suspense, lazy, useEffect } from 'react';
import {
  BrowserRouter,
  Routes,
  Route,
  Navigate,
  useNavigate,
  useParams,
  useLocation,
} from 'react-router-dom';
import { ThemeProvider } from './context/ThemeContext.js';
import { useAuthStore } from './store/authStore.js';
import { LoginPage } from './pages/LoginPage.js';
import { AppLayout } from './components/layout/AppLayout.js';
import { ChangePasswordModal } from './components/security/ChangePasswordModal.js';
import { useNodeStore } from './store/nodeStore.js';
import { api } from './api/client.js';

const DashboardPage = lazy(() => import('./pages/DashboardPage.js').then((m) => ({ default: m.DashboardPage })));
const NodesPage = lazy(() => import('./pages/NodesPage.js').then((m) => ({ default: m.NodesPage })));
const ProcessesPage = lazy(() => import('./pages/ProcessesPage.js').then((m) => ({ default: m.ProcessesPage })));
const ProcessDetailPage = lazy(() => import('./pages/ProcessDetailPage.js').then((m) => ({ default: m.ProcessDetailPage })));
const LogsPage = lazy(() => import('./pages/LogsPage.js').then((m) => ({ default: m.LogsPage })));
const MonitoringPage = lazy(() => import('./pages/MonitoringPage.js').then((m) => ({ default: m.MonitoringPage })));
const ErrorTracingPage = lazy(() => import('./pages/ErrorTracingPage.js').then((m) => ({ default: m.ErrorTracingPage })));
const PluginsPage = lazy(() => import('./pages/PluginsPage.js').then((m) => ({ default: m.PluginsPage })));
const DeploymentsPage = lazy(() => import('./pages/DeploymentsPage.js').then((m) => ({ default: m.DeploymentsPage })));
const GitAppDetailPage = lazy(() => import('./pages/GitAppDetailPage.js').then((m) => ({ default: m.GitAppDetailPage })));
const AuditPage = lazy(() => import('./pages/AuditPage.js').then((m) => ({ default: m.AuditPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage.js').then((m) => ({ default: m.SettingsPage })));

const ProcessDetailRoute: React.FC = () => {
  const { processName } = useParams<{ processName: string }>();
  const navigate = useNavigate();
  return (
    <ProcessDetailPage
      processName={decodeURIComponent(processName || '')}
      onBack={() => navigate('/processes')}
    />
  );
};

const GitAppDetailRoute: React.FC = () => {
  const { appId } = useParams<{ appId: string }>();
  const navigate = useNavigate();
  return <GitAppDetailPage appId={appId || ''} onBack={() => navigate('/deployments')} />;
};

const AppLayoutWrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const location = useLocation();
  const navigate = useNavigate();
  const activeTab = location.pathname.slice(1).split('/')[0] || 'dashboard';

  return (
    <AppLayout
      activeTab={activeTab}
      onTabChange={(tab) => navigate(`/${tab}`)}
      onSelectProcess={(name) => navigate(`/processes/${encodeURIComponent(name)}`)}
    >
      {children}
    </AppLayout>
  );
};

export const AppContent: React.FC = () => {
  const { isAuthenticated, isLoading, checkAuth, user } = useAuthStore();
  const { setNodes } = useNodeStore();
  const navigate = useNavigate();

  useEffect(() => {
    checkAuth();
  }, []);

  useEffect(() => {
    if (isAuthenticated) {
      api.getNodes().then(setNodes).catch(console.error);
    }
  }, [isAuthenticated]);

  if (isLoading) {
    return (
      <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 flex items-center justify-center text-xs text-zinc-500">
        Initializing PM2 Web UI...
      </div>
    );
  }

  if (!isAuthenticated) {
    return <LoginPage />;
  }

  return (
    <AppLayoutWrapper>
      <Suspense
        fallback={
          <div className="py-12 text-center text-xs text-zinc-500">Loading view...</div>
        }
      >
        <Routes>
          <Route path="/" element={<Navigate to="/dashboard" replace />} />
          <Route path="/dashboard" element={<DashboardPage onNavigate={(tab) => navigate(`/${tab}`)} />} />
          <Route path="/nodes" element={<NodesPage />} />
          <Route
            path="/processes"
            element={<ProcessesPage onSelectProcess={(name) => navigate(`/processes/${encodeURIComponent(name)}`)} />}
          />
          <Route path="/processes/:processName" element={<ProcessDetailRoute />} />
          <Route
            path="/deployments"
            element={<DeploymentsPage onSelectApp={(appId) => navigate(`/deployments/${appId}`)} />}
          />
          <Route path="/deployments/:appId" element={<GitAppDetailRoute />} />
          <Route path="/logs" element={<LogsPage />} />
          <Route path="/monitoring" element={<MonitoringPage />} />
          <Route path="/errors" element={<ErrorTracingPage />} />
          <Route path="/plugins" element={<PluginsPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/dashboard" replace />} />
        </Routes>
      </Suspense>

      {/* Forced Password Change on First Use */}
      <ChangePasswordModal
        isOpen={Boolean(isAuthenticated && user?.mustChangePassword)}
        isForced={true}
      />
    </AppLayoutWrapper>
  );
};

export const App: React.FC = () => {
  return (
    <ThemeProvider>
      <BrowserRouter>
        <AppContent />
      </BrowserRouter>
    </ThemeProvider>
  );
};
