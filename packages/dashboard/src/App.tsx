import './i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createBrowserRouter, RouterProvider, NavLink, Navigate, useNavigate, useLocation, useParams, Outlet, Link } from 'react-router-dom';
import { useAuth } from './AuthContext';
import { ThemeProvider, useTheme, type Theme } from './ThemeContext';
import { LanguageProvider, useLanguage } from './LanguageContext';
import { SUPPORTED_LANGUAGES } from './locales/languages';
import { SearchableSelect } from './components/SearchableSelect';
import { checkSetupStatus, getSystemInfo, getSettings, updateSettings, getPermissionStatus } from './api';
import type { UpdateInfo } from './api';
import { PermissionGuardModal, type PermissionBlockedDetail } from './components/PermissionGuardModal';
import { LoginPage } from './pages/LoginPage';
import { SetupPage } from './pages/SetupPage';
import { OverviewPage } from './pages/OverviewPage';
import { ProvidersLayout } from './pages/ProvidersLayout';
import { ModelsPage } from './pages/ModelsPage';
import { ModelFormPage } from './pages/ModelFormPage';
import { RoutersPage } from './pages/RoutersPage';
import { RouterLayout } from './pages/router/RouterLayout';
import { RouterClonePage } from './pages/router/RouterClonePage';
import { ExperimentClonePage } from './pages/experiment/ExperimentClonePage';
import { RouterDashboardTab } from './pages/router/RouterDashboardTab';
import { RouterGeneralTab } from './pages/router/RouterGeneralTab';
import { RouterFormRouter } from './pages/router/RouterFormRouter';
import { RouterFormOrchestrator } from './pages/router/RouterFormOrchestrator';
import { RouterFormPassthrough } from './pages/router/RouterFormPassthrough';
import { RouterRoutingTab } from './pages/router/RouterRoutingTab';
import { RouterOptimizerTab } from './pages/router/RouterOptimizerTab';
import { RouterCompactorTab } from './pages/router/RouterCompactorTab';
import { RouterRewriteTab } from './pages/router/RouterRewriteTab';
import { RouterCallConfigTab } from './pages/router/RouterCallConfigTab';
import { RouterConnectTab } from './pages/router/RouterConnectTab';
import { RouterTokenTab } from './pages/router/RouterTokenTab';
import { RouterUsersTab } from './pages/router/RouterUsersTab';
import { RouterSecurityTab } from './pages/router/RouterSecurityTab';
import { RouterOrchestratorTab } from './pages/router/RouterOrchestratorTab';
import { RouterTokenCreatePage } from './pages/router/RouterTokenCreatePage';
import { RouterTokenEditPage } from './pages/router/RouterTokenEditPage';
import { UsersPage } from './pages/UsersPage';
import { UsagePage } from './pages/UsagePage';
import { UsageRecordPage } from './pages/UsageRecordPage';
import { TestPage } from './pages/TestPage';
import { ConfigTransferTab } from './pages/ConfigTransferTab';
import { ConfigImportPage } from './pages/ConfigImportPage';
import { SettingsPage } from './pages/SettingsPage';
import { McpPage, McpGuard } from './pages/McpPage';
import { AccessPage } from './pages/AccessPage';
import { AccessFormPage } from './pages/AccessFormPage';
import { McpServerFormPage } from './pages/McpServerFormPage';
import { McpGatewayFormPage } from './pages/McpGatewayFormPage';
import { McpSecretNewPage } from './pages/McpSecretNewPage';
import { IntegrationsPage } from './pages/IntegrationsPage';
import { IntegrationFormPage } from './pages/IntegrationFormPage';
import { SettingsGeneralTab, SettingsSecurityTab, SettingsAboutTab, SettingsCatalogTab } from './pages/SettingsPage';
import { NotificationChannelListPage } from './pages/NotificationChannelListPage';
import { NotificationChannelEditPage } from './pages/NotificationChannelEditPage';
import { NotificationChannelCreatePage } from './pages/NotificationChannelCreatePage';
import { RolesPage } from './pages/RolesPage';
import { ProfilePage } from './pages/ProfilePage';
import { TokenNewPage } from './pages/TokenNewPage';
import { UserEditPage } from './pages/UserEditPage';
import { HelpPage } from './pages/HelpPage';
import { ModelDiscoveryPage } from './pages/ModelDiscoveryPage';
import { AuditPage } from './pages/AuditPage';
import { AuditEntryPage } from './pages/AuditEntryPage';
import { ConnectionsPage } from './pages/ConnectionsPage';
import { ConnectionFormPage } from './pages/ConnectionFormPage';
import { ConnectionDetailPage } from './pages/ConnectionDetailPage';
import { ProfilesPage } from './pages/ProfilesPage';
import { ProfileFormPage } from './pages/ProfileFormPage';
import { ConnectPage, useClientsEnabled } from './pages/ConnectPage';
import { ConnectClientPage } from './pages/ConnectClientPage';
import { ExperimentsPage } from './pages/ExperimentsPage';
import { SpendGroupsPage } from './pages/SpendGroupsPage';
import { SpendGroupFormPage } from './pages/SpendGroupFormPage';
import { SpendGroupDetailPage } from './pages/SpendGroupDetailPage';
import { SpendLimitsPage } from './pages/SpendLimitsPage';
import { SpendLimitFormPage } from './pages/SpendLimitFormPage';
import { ExperimentLayout } from './pages/experiment/ExperimentLayout';
import { ExperimentConfigTab } from './pages/experiment/ExperimentConfigTab';
import { ExperimentMetricsTab } from './pages/experiment/ExperimentMetricsTab';
import { ExperimentTokenTab } from './pages/experiment/ExperimentTokenTab';
import { ExperimentTokenCreatePage } from './pages/experiment/ExperimentTokenCreatePage';
import { ExperimentTokenEditPage } from './pages/experiment/ExperimentTokenEditPage';

import { LayoutDashboard, FolderOpen, BarChart2, FlaskConical, HelpCircle, Settings as SettingsIcon, UserCircle, LogOut, Sun, Moon, Monitor, PanelLeftClose, PanelLeftOpen, Cloud, Route, AppWindow, Layers, Plug } from 'lucide-react';
import { Logo } from './components/Logo';
import { ProfileNotificationBadge } from './components/NotificationBell';

function useThemeOptions(): { value: Theme; icon: ReactNode; label: string }[] {
  const { t } = useTranslation();
  return [
    { value: 'auto',  icon: <Monitor size={14} />, label: t('app.theme.auto') },
    { value: 'dark',  icon: <Moon size={14} />, label: t('app.theme.dark') },
    { value: 'light', icon: <Sun size={14} />, label: t('app.theme.light') },
  ];
}

function ThemeSelector() {
  const { theme, setTheme } = useTheme();
  const THEME_OPTIONS = useThemeOptions();
  return (
    <div className="theme-selector">
      {THEME_OPTIONS.map(opt => (
        <button
          key={opt.value}
          title={opt.label}
          className={`theme-btn${theme === opt.value ? ' active' : ''}`}
          onClick={() => setTheme(opt.value)}
        >
          {opt.icon}
          <span>{opt.label}</span>
        </button>
      ))}
    </div>
  );
}

function LanguageSelector() {
  const { t } = useTranslation();
  const { language, saving, setLanguage } = useLanguage();
  const [error, setError] = useState(false);
  return (
    <>
      <SearchableSelect
        options={SUPPORTED_LANGUAGES.map(l => ({ value: l.code, label: `${l.flag}  ${l.name}` }))}
        value={language}
        placeholder={t('app.language.label')}
        ariaLabel={t('app.language.label')}
        onChange={code => { setError(false); setLanguage(code).catch(() => setError(true)); }}
        disabled={saving}
        style={{ fontSize: '0.78rem' }}
      />
      {error && <div role="alert" style={{ fontSize: '0.72rem', color: 'var(--danger, #ef4444)', padding: '2px 4px' }}>{t('app.language.saveError')}</div>}
    </>
  );
}

function ThemeCycleButton() {
  const { t } = useTranslation();
  const { theme, setTheme } = useTheme();
  const order: Theme[] = ['auto', 'dark', 'light'];
  const icons: Record<Theme, ReactNode> = {
    auto: <Monitor size={15} />,
    dark: <Moon size={15} />,
    light: <Sun size={15} />,
  };
  function cycle() {
    const next = order[(order.indexOf(theme) + 1) % order.length]!;
    setTheme(next);
  }
  return (
    <button className="nav-item" title={t('app.themeCycle.title', { theme })} onClick={cycle}>
      {icons[theme]}
    </button>
  );
}

function RedirectKeepSearch({ to }: { to: string }) {
  const { search } = useLocation();
  return <Navigate to={`${to}${search}`} replace />;
}
// Experiments moved under Routers (ROUT-1024); old /dashboard/experiments links keep their sub-path.
function RedirectExperiment() {
  const { pathname, search } = useLocation();
  return <Navigate to={`${pathname.replace('/dashboard/experiments', '/dashboard/routers/experiments')}${search}`} replace />;
}
function RedirectProfile() {
  const { id } = useParams<{ id: string }>();
  return <Navigate to={`/dashboard/routers/profiles/${id}`} replace />;
}

function Sidebar({ collapsed, onToggle, version }: { collapsed: boolean; onToggle: () => void; version?: string | undefined }) {
  const { t } = useTranslation();
  const { user, logout, can } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const profileRowRef = useRef<HTMLDivElement>(null);
  // Clients has no permission gate (session-only); visibility instead depends on
  // whether the module is enabled, only known after this async check resolves.
  const clientsEnabled = useClientsEnabled();

  function handleLogout() { logout(); navigate('/dashboard/login'); }

  // One flat list, ordered the way the product is used: what you set up
  // (Providers to Routers, Experiments inside it), then what it tells you back (Usage),
  // and last the Playground, the bench you drop into to try things out. Connect
  // app is not here: it configures the tools around Routerly rather than
  // Routerly itself, so it sits in the footer next to Settings.
  const navItems = [
    { to: '/dashboard/overview', icon: <LayoutDashboard size={17} />, label: t('app.nav.overview') },
    // One Provider entry: the Connections and Models tabs live inside it (ProvidersLayout).
    { to: can('connections:read') ? '/dashboard/connections' : '/dashboard/models', icon: <Cloud size={17} />, label: t('app.nav.providers'), alsoActive: ['/dashboard/connections', '/dashboard/models'] },
    { to: '/dashboard/routers', icon: <FolderOpen size={17} />, label: t('app.nav.routers') },
    ...(can('mcpgw:read') ? [{ to: '/dashboard/mcp', icon: <Plug size={17} />, label: t('app.nav.mcp') }] : []),
    ...(can('spend-groups:read') ? [{ to: '/dashboard/spend-groups', icon: <Layers size={17} />, label: t('app.nav.spendGroups'), alsoActive: ['/dashboard/spend-limits'] }] : []),
    ...(can('report:read') ? [{ to: '/dashboard/usage', icon: <BarChart2 size={17} />, label: t('app.nav.usage') }] : []),
    { to: '/dashboard/test', icon: <FlaskConical size={17} />, label: t('app.nav.playground') },
  ];

  return (
    <aside className={`sidebar${collapsed ? ' sidebar--collapsed' : ''}`}>
      <div className="sidebar-logo">
        <div className="sidebar-logo-inner">
          <Logo size={28} className="sidebar-logo-icon" />
          <span className="nav-label logo-full">
            <span className="logo-name-full">Routerly.ai</span>
            <span className="logo-tag">{t('app.tagline')}</span>
          </span>
        </div>
        <button className="sidebar-toggle" onClick={onToggle} title={collapsed ? t('app.sidebar.expand') : t('app.sidebar.collapse')}>
          {collapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
        </button>
      </div>
      <nav className="sidebar-nav">
        {navItems.map(item => (
          <NavLink
            key={item.to}
            to={item.to}
            title={collapsed ? item.label : undefined}
            className={({ isActive }) => `nav-item${isActive || ('alsoActive' in item && item.alsoActive.some(p => location.pathname.startsWith(p))) ? ' active' : ''}`}
          >
            {item.icon}
            <span className="nav-label">{item.label}</span>
          </NavLink>
        ))}
      </nav>
      <div className="sidebar-footer">
        {!collapsed && <ThemeSelector />}
        {!collapsed && <LanguageSelector />}
        {collapsed && (
          <div className="sidebar-footer-icons">
            <ThemeCycleButton />
          </div>
        )}
        <div ref={profileRowRef} style={{ display: 'flex', alignItems: 'center' }}>
          <NavLink
            to="/dashboard/profile"
            title={collapsed ? user?.email : undefined}
            className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}
            style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}
          >
            <UserCircle size={15} />
            <span className="nav-label" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user?.email}</span>
          </NavLink>
          <ProfileNotificationBadge anchorRef={profileRowRef} />
        </div>
        <NavLink
          to="/dashboard/settings"
          title={collapsed ? t('app.nav.settings') : undefined}
          className={({ isActive }) => `nav-item${/* v8 ignore next */ isActive ? ' active' : ''}`}
        >
          <SettingsIcon size={15} />
          <span className="nav-label">{t('app.nav.settings')}</span>
        </NavLink>
        {clientsEnabled && (
          <NavLink
            to="/dashboard/connect"
            title={collapsed ? t('app.nav.connectApp') : undefined}
            className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}
          >
            <AppWindow size={15} />
            <span className="nav-label">{t('app.nav.connectApp')}</span>
          </NavLink>
        )}
        <NavLink
          to="/dashboard/help"
          title={collapsed ? t('app.nav.help') : undefined}
          className={({ isActive }) => `nav-item${/* v8 ignore next */ isActive ? ' active' : ''}`}
        >
          <HelpCircle size={15} />
          <span className="nav-label">{t('app.nav.help')}</span>
        </NavLink>
        <button className="nav-item sign-out" title={t('app.nav.signOut')} onClick={handleLogout}>
          <LogOut size={15} />
          <span className="nav-label">{t('app.nav.signOut')}</span>
        </button>
        {version && !collapsed && (
          <div className="sidebar-version" data-testid="sidebar-version" style={{ fontSize: '0.65rem', color: 'var(--text-muted)', opacity: 0.6, textAlign: 'center', padding: '2px 0' }}>v{version}</div>
        )}
      </div>
    </aside>
  );
}

// Permission warning banner is checked once per session, not once per page instance:
// a module-level flag survives navigation (component remounts) but resets on full reload,
// which is fine — a fresh reload is a fresh session-level check (EC4: no re-prompt storm).
let permissionCheckDone = false;
let permissionWarningFiles: string[] = [];

/** Test-only: clears the module-level "checked this session" flag between test cases. */
/** The old router Logs tab: the calls of a router are Usage filtered on it. */
function LogsRedirect() {
  const { id } = useParams<{ id: string }>();
  return <Navigate to={`/dashboard/usage?router=${id}`} replace />;
}

/** The old router Test tab: the Playground, which only ever runs with a token the user pastes. */
function TestRedirect() {
  return <Navigate to="/dashboard/test" replace />;
}

export function __resetPermissionCheckForTests() {
  permissionCheckDone = false;
  permissionWarningFiles = [];
}

function ProtectedShell() {
  const { t } = useTranslation();
  const { user, isLoading, can } = useAuth();
  const canReadSettings = can('settings:read');
  const canFixPermissions = can('settings:write');
  const navigate = useNavigate();
  const location = useLocation();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('lr-sidebar') === 'collapsed' || window.innerWidth <= 768);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [isDocker, setIsDocker] = useState(false);
  const [version, setVersion] = useState<string>();
  const [bannerDismissed, setBannerDismissed] = useState(() => {
    return localStorage.getItem('lr-update-banner-dismissed') === 'true';
  });
  const [telemetryUndecided, setTelemetryUndecided] = useState(false);
  const [requireMfa, setRequireMfa] = useState(false);
  const [permissionWarning, setPermissionWarning] = useState<string[]>(permissionWarningFiles);
  const [permissionWarningDismissed, setPermissionWarningDismissed] = useState(false);
  const [permissionBlockedDetail, setPermissionBlockedDetail] = useState<PermissionBlockedDetail | null>(null);
  const [permissionBlockedNotice, setPermissionBlockedNotice] = useState(false);

  useEffect(() => {
    getSystemInfo()
      .then(info => {
        setIsDocker(info.isDocker);
        setVersion(info.version);
        if (info.updateInfo?.available) setUpdateInfo(info.updateInfo);
      })
      .catch(/* v8 ignore next */ () => { /* non-critical */ });
  }, []);

  // AC6/AC8/EC4: fetch permission status on mount (module-level flag) and every 10 s, show a
  // warning banner if any general-severity file is unsafe, never block on it.
  useEffect(() => {
    function refresh() {
      getPermissionStatus()
        .then(status => {
          const warnings = status.unsafe.filter(u => u.severity === 'general').map(u => u.file);
          permissionWarningFiles = warnings;
          setPermissionWarning(warnings);
        })
        .catch(/* v8 ignore next */ () => { /* non-critical: hard block, if any, surfaces via the 423 event */ });
    }
    // Roles without settings:read cannot read the status: skip the call, no 403.
    if (!canReadSettings) return;
    if (permissionCheckDone) {
      setPermissionWarning(permissionWarningFiles);
    } else {
      permissionCheckDone = true;
      refresh();
    }
    // A fix or a config write from the CLI emits no event: poll so the banner
    // clears (or reappears) on its own.
    const timer = setInterval(refresh, 10_000);
    return () => clearInterval(timer);
  }, [canReadSettings]);

  // AC6: any 423 from api.ts surfaces here as a blocking modal.
  useEffect(() => {
    function onBlocked(e: Event) {
      const detail = (e as CustomEvent<PermissionBlockedDetail>).detail;
      if (!detail) return;
      // Operators who cannot fix it get a neutral notice; the service notifies those who can.
      if (canFixPermissions) setPermissionBlockedDetail(detail);
      else setPermissionBlockedNotice(true);
    }
    window.addEventListener('lr-permission-blocked', onBlocked);
    return () => window.removeEventListener('lr-permission-blocked', onBlocked);
  }, [canFixPermissions]);

  function handlePermissionFixed() {
    setPermissionBlockedDetail(null);
    permissionWarningFiles = [];
    setPermissionWarning([]);
  }

  // Fix can also happen from FilePermissionsSection (Settings → Security),
  // not just this modal — pick that up too so the top banner clears either way.
  useEffect(() => {
    window.addEventListener('lr-permission-fixed', handlePermissionFixed);
    return () => window.removeEventListener('lr-permission-fixed', handlePermissionFixed);
  }, []);

  useEffect(() => {
    // No settings:read → the call would only 403 (the service still enforces requireMfa).
    if (!canReadSettings) return;
    getSettings()
      .then(s => {
        if (user?.role === 'admin' && s.telemetry === undefined) setTelemetryUndecided(true);
        setRequireMfa(!!s.requireMfa);
      })
      .catch((e: { status?: number; code?: string }) => {
        // The service refuses management calls to users without 2FA when requireMfa is on.
        if (e.status === 403 && e.code === 'mfa_required') setRequireMfa(true);
      });
  }, [user, canReadSettings]);

  // Any call refused with mfa_required (api.ts) means the instance requires 2FA for this user.
  useEffect(() => {
    const onMfaRequired = () => setRequireMfa(true);
    window.addEventListener('lr-mfa-required', onMfaRequired);
    return () => window.removeEventListener('lr-mfa-required', onMfaRequired);
  }, []);

  useEffect(() => {
    if (!isLoading && requireMfa && !user?.totpEnabled && !location.pathname.startsWith('/dashboard/profile')) {
      /* v8 ignore next */
      navigate('/dashboard/profile');
    }
  }, [requireMfa, user?.totpEnabled, isLoading, location.pathname, navigate]);

  function handleToggle() {
    setCollapsed(prev => {
      const next = !prev;
      localStorage.setItem('lr-sidebar', next ? 'collapsed' : 'expanded');
      return next;
    });
  }

  function dismissBanner() {
    localStorage.setItem('lr-update-banner-dismissed', 'true');
    setBannerDismissed(true);
  }

  function handleTelemetryChoice(enabled: boolean) {
    setTelemetryUndecided(false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    updateSettings({ telemetry: { enabled } } as any)
      // An open Settings page shows the same data: tell it, so there is one source of truth on screen.
      .then(s => window.dispatchEvent(new CustomEvent('routerly:settings', { detail: s })))
      .catch(/* v8 ignore next */ () => { /* non-critical */ });
  }

  const showUpdateBanner = !bannerDismissed && !isDocker && user?.role === 'admin' && updateInfo?.available;
  const showPermissionWarning = !permissionWarningDismissed && permissionWarning.length > 0;

  return (
    <div className={`app-shell${collapsed ? ' sidebar-collapsed' : ''}`}>
      <Sidebar collapsed={collapsed} onToggle={handleToggle} version={version} />
      <main className="main-content">
        {showPermissionWarning && (
          <div style={{
            background: 'var(--warning-bg, #fffbeb)',
            borderBottom: '1px solid var(--warning-border, #f6e05e)',
            padding: '10px 20px',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            fontSize: '0.85rem',
            color: 'var(--warning-text, #744210)',
          }}>
            <span>
              {t('app.banner.permissionWarning', { files: permissionWarning.join(', ') })}
            </span>
            <button
              onClick={() => setPermissionWarningDismissed(true)}
              style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', fontSize: '1rem', lineHeight: 1, color: 'inherit', opacity: 0.7 }}
              title={t('app.banner.dismiss')}
            >
              ×
            </button>
          </div>
        )}
        {permissionBlockedNotice && (
          <div style={{
            background: 'var(--warning-bg, #fffbeb)',
            borderBottom: '1px solid var(--warning-border, #f6e05e)',
            padding: '10px 20px',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            fontSize: '0.85rem',
            color: 'var(--warning-text, #744210)',
          }}>
            <span>{t('app.banner.permissionBlocked')}</span>
            <button
              onClick={() => setPermissionBlockedNotice(false)}
              style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', fontSize: '1rem', lineHeight: 1, color: 'inherit', opacity: 0.7 }}
              title={t('app.banner.dismiss')}
            >
              ×
            </button>
          </div>
        )}
        {permissionBlockedDetail && (
          <PermissionGuardModal
            detail={permissionBlockedDetail}
            onFixed={handlePermissionFixed}
            onCancel={() => setPermissionBlockedDetail(null)}
          />
        )}
        {showUpdateBanner && (
          <div style={{
            background: 'var(--warning-bg, #fffbeb)',
            borderBottom: '1px solid var(--warning-border, #f6e05e)',
            padding: '10px 20px',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            fontSize: '0.85rem',
            color: 'var(--warning-text, #744210)',
          }}>
            <span>
              {t('app.banner.updateAvailable', { latest: updateInfo!.latestVersion, current: updateInfo!.currentVersion })}{' '}
              <Link to="/dashboard/settings/about" style={{ color: 'inherit', fontWeight: 600, textDecoration: 'underline' }}>
                {t('app.banner.updateLink')}
              </Link>
            </span>
            <button
              onClick={dismissBanner}
              style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', fontSize: '1rem', lineHeight: 1, color: 'inherit', opacity: 0.7 }}
              title={t('app.banner.dismiss')}
            >
              ×
            </button>
          </div>
        )}
        {requireMfa && !user?.totpEnabled && (
          <div style={{
            background: 'var(--warning-bg, #fffbeb)',
            borderBottom: '1px solid var(--warning-border, #f6e05e)',
            padding: '10px 20px',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            fontSize: '0.85rem',
            color: 'var(--warning-text, #744210)',
          }}>
            <span>
              {t('app.banner.mfaRequired')}{' '}
              <Link to="/dashboard/profile" style={{ color: 'inherit', fontWeight: 600, textDecoration: 'underline' }}>
                {t('app.banner.mfaLink')}
              </Link>
              {' '}{t('app.banner.mfaSuffix')}
            </span>
          </div>
        )}
        {telemetryUndecided && (
          <div style={{
            background: 'var(--info-bg, #eff6ff)',
            borderBottom: '1px solid var(--info-border, #bfdbfe)',
            padding: '10px 20px',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
            fontSize: '0.85rem',
            color: 'var(--info-text, #1e40af)',
          }}>
            <span style={{ flex: '1 1 240px' }}>
              <strong>{t('app.banner.telemetryTitle')}</strong>{' '}
              {t('app.banner.telemetryBody')}{' '}
              <a
                href="https://doc.routerly.ai/next/reference/telemetry"
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: 'inherit', textDecoration: 'underline' }}
              >
                {t('app.banner.telemetryLink')}
              </a>
            </span>
            <button
              onClick={() => handleTelemetryChoice(true)}
              style={{ padding: '4px 12px', borderRadius: 4, border: '1px solid currentColor', cursor: 'pointer', background: 'none', fontSize: '0.82rem', fontWeight: 600, color: 'inherit', whiteSpace: 'nowrap' }}
            >
              {t('app.banner.telemetryYes')}
            </button>
            <button
              onClick={() => handleTelemetryChoice(false)}
              style={{ padding: '4px 12px', borderRadius: 4, border: 'none', cursor: 'pointer', background: 'none', fontSize: '0.82rem', opacity: 0.7, color: 'inherit', whiteSpace: 'nowrap' }}
            >
              {t('app.banner.telemetryNo')}
            </button>
          </div>
        )}
        <Outlet />
      </main>
    </div>
  );
}

/** Checks setup status once on first load and redirects to /dashboard/setup if needed. */
function McpLegacyServerRedirect() {
  const { id = '' } = useParams<{ id: string }>();
  return <Navigate to={`/dashboard/mcp/servers/${encodeURIComponent(id)}`} replace />;
}

function ProtectedLayout() {
  const { user, isLoading } = useAuth();
  const location = useLocation();
  if (isLoading) return <div className="loading-center"><div className="spinner" /></div>;
  if (!user) return <Navigate to={`/dashboard/login?to=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  return <ProtectedShell />;
}

function SetupGuard() {
  const [checking, setChecking] = useState(true);
  const navigate = useNavigate();

  useEffect(() => {
    checkSetupStatus()
      .then(({ needsSetup }) => {
        if (needsSetup) navigate('/dashboard/setup', { replace: true });
      })
      .catch(() => { /* service not reachable – let the normal flow handle it */ })
      .finally(() => setChecking(false));
     
  }, []);

  if (checking) return <div className="loading-center"><div className="spinner" /></div>;
  return <Outlet />;
}

const router = createBrowserRouter([
  {
    element: <SetupGuard />,
    children: [
      { path: '/dashboard/setup', element: <SetupPage /> },
      { path: '/dashboard/login', element: <LoginPage /> },
      {
        path: '/dashboard',
        element: <ProtectedLayout />,
        children: [
          { index: true, element: <Navigate to="overview" replace /> },
          { path: 'overview', element: <OverviewPage /> },
          // Provider section: the two list pages are its tabs; detail/form pages stay outside.
          {
            element: <ProvidersLayout />,
            children: [
              { path: 'connections', element: <ConnectionsPage /> },
              { path: 'models', element: <ModelsPage /> },
            ],
          },
          { path: 'models/discover', element: <ModelDiscoveryPage /> },
          { path: 'models/new', element: <ModelFormPage /> },
          { path: 'models/:id', element: <ModelFormPage /> },
          { path: 'connections/new', element: <ConnectionFormPage /> },
          { path: 'connections/:id', element: <ConnectionDetailPage /> },
          { path: 'connections/:id/edit', element: <ConnectionFormPage /> },
          {
            path: 'mcp',
            element: <McpGuard />,
            children: [
              { index: true, element: <McpPage /> },
              { path: 'servers', element: <McpPage /> },
              { path: 'servers/new', element: <McpServerFormPage /> },
              { path: 'servers/:id', element: <McpServerFormPage /> },
              { path: 'gateways/new', element: <McpGatewayFormPage /> },
              { path: 'gateways/:id', element: <McpGatewayFormPage /> },
              { path: 'gateways/:id/secrets/new', element: <McpSecretNewPage /> },
              { path: 'gateways/:id/secrets/:secretId', element: <McpSecretNewPage /> },
            ],
          },
          // Profiles live inside the Router section; the old top-level URLs keep working.
          { path: 'routers/profiles', element: <ProfilesPage /> },
          { path: 'routers/profiles/new', element: <ProfileFormPage /> },
          { path: 'routers/profiles/:id', element: <ProfileFormPage /> },
          { path: 'profiles', element: <Navigate to="/dashboard/routers/profiles" replace /> },
          { path: 'profiles/new', element: <RedirectKeepSearch to="/dashboard/routers/profiles/new" /> },
          { path: 'profiles/:id', element: <RedirectProfile /> },
          // Experiments live in the Router section; the old top-level URLs keep working.
          { path: 'experiments', element: <RedirectExperiment /> },
          { path: 'experiments/*', element: <RedirectExperiment /> },
          { path: 'routers/experiments', element: <ExperimentsPage /> },
          { path: 'routers/experiments/new/clone', element: <ExperimentClonePage /> },
          {
            path: 'routers/experiments/new',
            element: <ExperimentLayout />,
            children: [
              { index: true, element: <ExperimentConfigTab /> },
            ],
          },
          {
            path: 'routers/experiments/:id',
            element: <ExperimentLayout />,
            children: [
              { index: true, element: <ExperimentConfigTab /> },
              { path: 'config', element: <ExperimentConfigTab /> },
              { path: 'metrics', element: <ExperimentMetricsTab /> },
              { path: 'token', element: <ExperimentTokenTab /> },
              { path: 'token/new', element: <ExperimentTokenCreatePage /> },
              { path: 'token/:tokenId', element: <ExperimentTokenEditPage /> },
            ],
          },
          { path: 'connect', element: <ConnectPage /> },
          { path: 'connect/:id', element: <ConnectClientPage /> },
          // Kept for links minted before the section was renamed.
          { path: 'clients', element: <Navigate to="/dashboard/connect" replace /> },
          { path: 'routers', element: <RoutersPage /> },
          // Kept for links minted before per-kind creation routes existed.
          { path: 'routers/new', element: <Navigate to="/dashboard/routers/new/router" replace /> },
          {
            path: 'routers/new/router',
            element: <RouterLayout />,
            children: [
              { index: true, element: <RouterFormRouter /> },
            ],
          },
          {
            path: 'routers/new/orchestrator',
            element: <RouterLayout />,
            children: [
              { index: true, element: <RouterFormOrchestrator /> },
            ],
          },
          {
            path: 'routers/new/passthrough',
            element: <RouterLayout />,
            children: [
              { index: true, element: <RouterFormPassthrough /> },
            ],
          },
          // Own header (no RouterLayout); before routers/:id so "new" is not read as an id.
          { path: 'routers/new/clone', element: <RouterClonePage /> },
          {
            path: 'routers/:id/token/new',
            element: <RouterLayout />,
            children: [
              { index: true, element: <RouterTokenCreatePage /> },
            ]
          },
          {
            path: 'routers/:id/token/:tokenId',
            element: <RouterLayout />,
            children: [
              { index: true, element: <RouterTokenEditPage /> },
            ]
          },
          {
            path: 'routers/:id',
            element: <RouterLayout />,
            children: [
              { index: true, element: <RouterDashboardTab /> },
              { path: 'dashboard', element: <RouterDashboardTab /> },
              { path: 'general', element: <RouterGeneralTab /> },
              { path: 'connect', element: <RouterConnectTab /> },
              { path: 'routing', element: <RouterRoutingTab /> },
              { path: 'optimizer', element: <RouterOptimizerTab /> },
              { path: 'compactor', element: <RouterCompactorTab /> },
              { path: 'rewrite', element: <RouterRewriteTab /> },
              { path: 'call-config', element: <RouterCallConfigTab /> },
              { path: 'token', element: <RouterTokenTab /> },
              { path: 'users', element: <RouterUsersTab /> },
              { path: 'logs', element: <LogsRedirect /> },
              { path: 'test', element: <TestRedirect /> },
              { path: 'security', element: <RouterSecurityTab /> },
              { path: 'orchestrator', element: <RouterOrchestratorTab /> },
            ],
          },
          { path: 'spend-groups', element: <SpendGroupsPage /> },
          { path: 'spend-groups/new', element: <SpendGroupFormPage /> },
          { path: 'spend-groups/:id', element: <SpendGroupDetailPage /> },
          { path: 'spend-groups/:id/edit', element: <SpendGroupFormPage /> },
          { path: 'spend-limits', element: <SpendLimitsPage /> },
          { path: 'spend-limits/new', element: <SpendLimitFormPage /> },
          { path: 'spend-limits/:id', element: <SpendLimitFormPage /> },
          { path: 'usage', element: <UsagePage /> },
          // Timeline is a tab of Usage (ROUT-778); keep the old path landing there.
          { path: 'timeline', element: <Navigate to="/dashboard/usage" replace /> },
          { path: 'health', element: <Navigate to="/dashboard/models?tab=health" replace /> },
          // Instances were folded into the Models list; keep the old path landing there
          // instead of the generic overview fallback (mirrors the 'health' redirect above).
          { path: 'instances', element: <Navigate to="/dashboard/models" replace /> },
          { path: 'test', element: <TestPage /> },
          {
            path: 'settings',
            element: <SettingsPage />,
            children: [
              { index: true, element: <Navigate to="general" replace /> },
              { path: 'general', element: <SettingsGeneralTab /> },
              { path: 'security', element: <SettingsSecurityTab /> },
              { path: 'notifications', element: <NotificationChannelListPage /> },
              { path: 'notifications/new', element: <NotificationChannelCreatePage /> },
              { path: 'notifications/:id', element: <NotificationChannelEditPage /> },
              { path: 'integrations', element: <IntegrationsPage /> },
              { path: 'integrations/new', element: <IntegrationFormPage /> },
              { path: 'integrations/:id', element: <IntegrationFormPage /> },
              { path: 'access', element: <AccessPage /> },
              { path: 'access/new', element: <AccessFormPage /> },
              { path: 'access/:id', element: <AccessFormPage /> },
              // MCP servers moved out of Settings into the MCP Gateway section (ROUT-588).
              { path: 'mcp-servers', element: <Navigate to="/dashboard/mcp/servers" replace /> },
              { path: 'mcp-servers/new', element: <Navigate to="/dashboard/mcp/servers/new" replace /> },
              { path: 'mcp-servers/:id', element: <McpLegacyServerRedirect /> },
              { path: 'catalog', element: <SettingsCatalogTab /> },
              { path: 'transfer', element: <ConfigTransferTab /> },
              { path: 'transfer/import', element: <ConfigImportPage /> },
              { path: 'users', element: <UsersPage /> },
              { path: 'users/:userId', element: <UserEditPage /> },
              { path: 'roles', element: <RolesPage /> },
              { path: 'audit', element: <AuditPage /> },
              { path: 'audit/:id', element: <AuditEntryPage /> },
              { path: 'about', element: <SettingsAboutTab /> },
            ],
          },
          { path: 'help', element: <HelpPage /> },
          { path: 'profile', element: <ProfilePage /> },
          { path: 'profile/notifications', element: <ProfilePage initialTab="notifications" /> },
          { path: 'profile/tokens', element: <ProfilePage initialTab="tokens" /> },
          { path: 'profile/tokens/new', element: <TokenNewPage /> },
          // Pre-0.6.1 addresses of the two token tabs, kept as redirects (bookmarks, docs).
          { path: 'profile/mcp', element: <Navigate to="/dashboard/profile/tokens" replace /> },
          { path: 'profile/mcp/new', element: <Navigate to="/dashboard/profile/tokens/new" replace /> },
          { path: 'profile/api-tokens', element: <Navigate to="/dashboard/profile/tokens" replace /> },
          { path: 'profile/api-tokens/new', element: <Navigate to="/dashboard/profile/tokens/new" replace /> },
          { path: 'profile/preferences', element: <ProfilePage initialTab="preferences" /> },
          { path: 'usage/:id', element: <UsageRecordPage /> },
          { path: '*', element: <Navigate to="overview" replace /> },
        ],
      },
      { path: '/', element: <Navigate to="/dashboard/overview" replace /> },
    ],
  },
]);

export default function App() {
  return (
    <ThemeProvider>
      <LanguageProvider>
        <RouterProvider router={router} />
      </LanguageProvider>
    </ThemeProvider>
  );
}
