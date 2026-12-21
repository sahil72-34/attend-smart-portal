/* ==================== STATE & HELPERS ==================== */
const state = {
  user: null,
  employee: null,
  network: null,
  officeSettings: null,
  currency: '₹',
  activeTab: 'dashboardTab',
  attModeFilter: 'all',
  selectedDate: new Date().toISOString().split('T')[0],
  attendanceData: null,
  safetyDashboard: null,
  safetyVerifications: [],
  vehicles: [],
  penalties: [],
  employees: [],
  users: [],
  notifications: [],
  reportData: null,
  photoEvidenceBase64: null,
  eventSource: null,
  charts: { trend: null, safety: null },
  deferredInstallPrompt: null
};

function isManagerRole(role) {
  return ['admin', 'super_admin', 'manager', 'hr'].includes(role);
}
function isEmployeeRole(role) {
  return ['employee', 'remote_employee'].includes(role);
}

const TAB_META = {
  dashboardTab: { title: 'Dashboard Overview', sub: 'Real-time workforce attendance, AI tasks and safety operations' },
  aiTasksTab: { title: 'AI Task & Project Management', sub: 'Skill-matched task assignment, 70/30 AI verification, projects & quality analytics' },
  myWorkTab: { title: 'My Work & AI Dashboard', sub: 'Assigned tasks, progress tracking, digital submissions, AI reports & learning growth' },
  remoteHubTab: { title: 'Remote Digital Work Hub', sub: '100% digital workflow, GitHub/commit verification & project milestones' },
  gpsAttendanceTab: { title: 'Remote GPS Attendance & Leave', sub: 'Disclosed GPS geofence check-in/out, home location registration, offline queue & leaves' },
  adminGpsTab: { title: 'Admin GPS Location Dashboard', sub: 'Home location approvals, geofence alerts, radius policies, retention & map visualization' },
  documentsTab: { title: 'Company Document Vault', sub: 'Centralized project deliverables, policies & role-controlled company files' },
  markTab: { title: 'Smart Attendance', sub: 'Network-verified check-in/out, shift timings & daily register' },
  safetyTab: { title: 'Vehicle & Safety Management', sub: 'Gate helmet & seat belt verification, vehicle registry & compliance' },
  penaltiesTab: { title: 'Penalty Management', sub: 'Review late arrivals and safety violations before payroll approval' },
  membersTab: { title: 'Employees & Users', sub: 'Manage workforce profiles, skills, remote flags, roles & portal logins' },
  reportTab: { title: 'Reports & Analytics', sub: 'Daily, weekly & monthly attendance and safety exports (Excel / PDF / Print)' },
  settingsTab: { title: 'Settings, Audit & Backups', sub: 'Office timings, authorized Wi-Fi IPs, penalty rules & database backups' }
};

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, duration = 3000) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.remove('show'), duration);
}

async function api(url, options = {}) {
  const opts = {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  };
  if (opts.body && typeof opts.body !== 'string') {
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.user) {
      handleForceLogout();
    }
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

/* ==================== THEME & PWA ==================== */
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('attendx_theme', theme);
  const iconClass = theme === 'light' ? 'fa-solid fa-moon' : 'fa-solid fa-sun';
  const btn1 = document.getElementById('themeToggleBtn');
  const btn2 = document.getElementById('themeToggleLogin');
  if (btn1) btn1.innerHTML = `<i class="${iconClass}"></i>`;
  if (btn2) btn2.innerHTML = `<i class="${iconClass}"></i>`;
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') || 'dark';
  applyTheme(cur === 'dark' ? 'light' : 'dark');
}

applyTheme(localStorage.getItem('attendx_theme') || 'dark');
document.getElementById('themeToggleBtn').addEventListener('click', toggleTheme);
document.getElementById('themeToggleLogin').addEventListener('click', toggleTheme);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

function isRunningStandaloneApp() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.deferredInstallPrompt = e;
});

window.triggerNativePwaInstall = async function () {
  if (!state.deferredInstallPrompt) return;
  state.deferredInstallPrompt.prompt();
  const choice = await state.deferredInstallPrompt.userChoice;
  state.deferredInstallPrompt = null;
  if (choice?.outcome === 'accepted') {
    closeModal();
    showToast('TEJASKP AI App installing on your device!', 3000);
  }
};

async function promptInstallPwa() {
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const role = state.user?.role || '';
  const fallbackApps = [
    { id: 'employee', name: 'TEJASKP Employee App', file: 'tejaskp-employee-release.apk', package_id: 'com.tejaskp.employee', available: true, download_url: '/downloads/tejaskp-employee-release.apk' },
    { id: 'admin', name: 'TEJASKP Admin App', file: 'tejaskp-admin-release.apk', package_id: 'com.tejaskp.admin', available: true, download_url: '/downloads/tejaskp-admin-release.apk' },
    { id: 'manager', name: 'TEJASKP Manager App', file: 'tejaskp-manager-release.apk', package_id: 'com.tejaskp.manager', available: true, download_url: '/downloads/tejaskp-manager-release.apk' }
  ];
  let apps = fallbackApps;
  try {
    const res = await fetch('/api/app-downloads', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.apps) && data.apps.length) apps = data.apps;
    }
  } catch {
    apps = fallbackApps;
  }

  const preferredId = isEmployeeRole(role) ? 'employee' : (role === 'manager' ? 'manager' : (isManagerRole(role) ? 'admin' : 'employee'));
  const sortedApps = [...apps].sort((a, b) => (a.id === preferredId ? -1 : (b.id === preferredId ? 1 : 0)));

  const apkHtml = sortedApps.map((a) => `
      <div class="ai-hist-item" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;${a.id === preferredId ? 'border-color:rgba(16,185,129,0.5);background:rgba(16,185,129,0.08);' : ''}">
        <div style="min-width:0;">
          <strong><i class="fa-brands fa-android" style="color:#34d399;"></i> ${esc(a.name)}${a.id === preferredId ? ' <span class="badge badge-green" style="margin-left:5px;">For You</span>' : ''}</strong>
          <div class="muted-sm">${esc(a.package_id)}${a.size_bytes ? ` &bull; ${Math.round(a.size_bytes / 1024)} KB` : ''}</div>
        </div>
        ${a.available && a.download_url
          ? `<a class="btn-primary" style="padding:8px 13px;font-size:12.5px;text-decoration:none;white-space:nowrap;" href="${esc(a.download_url)}" download="${esc(a.file || 'tejaskp-app.apk')}"><i class="fa-solid fa-download"></i> Download APK</a>`
          : `<span class="badge badge-muted">Unavailable</span>`}
      </div>
    `).join('');

  const installBtnHtml = state.deferredInstallPrompt
    ? `<button type="button" class="btn-success-sm btn-full" style="padding:11px;" onclick="triggerNativePwaInstall()">
         <i class="fa-solid fa-mobile-screen-button"></i> Install Website App to Home Screen
       </button>`
    : '';

  const portalOrigin = window.location.origin;
  const shareBlockHtml = `
    <div style="display:grid;grid-template-columns:1fr auto;gap:8px;align-items:center;">
      <button type="button" class="btn-wa-sm" style="padding:11px 14px;font-size:13px;width:100%;" onclick="shareAppOnWhatsApp()">
        <i class="fa-brands fa-whatsapp"></i> Share App on WhatsApp (iPhone &amp; Android)
      </button>
      <button type="button" class="btn-outline-sm" style="padding:11px 13px;" onclick="copyPortalAppLink()" title="Copy Portal Link">
        <i class="fa-regular fa-copy"></i> Copy Link
      </button>
    </div>
  `;

  openModal('Download & Install TEJASKP AI App', `
    <p class="sub-text" style="margin:0;">Employees &amp; Admins can download the signed <strong>Android APK</strong> directly below, share on WhatsApp, or install the full-screen app on iPhone / Desktop:</p>
    ${shareBlockHtml}
    <div class="ai-history-list">${apkHtml}</div>
    ${installBtnHtml}
    ${isIos
      ? `<div class="feed-item"><div><strong>iPhone / iPad (Safari App Install)</strong><p>1. Open <strong>${esc(portalOrigin)}</strong> in <strong>Safari</strong>.<br>2. Tap <strong>Share</strong> (<i class="fa-solid fa-arrow-up-from-bracket"></i>) at the bottom.<br>3. Tap <strong>Add to Home Screen</strong> &rarr; <strong>Add</strong>.</p></div></div>`
      : `<div class="feed-item"><div><strong>Website App Shortcut (iPhone Safari / Android Chrome / Desktop)</strong><p><strong>Android:</strong> Tap <strong>Download APK</strong> above or Chrome <strong>3-dot menu (&vellip;)</strong> &rarr; <strong>Install app</strong>.<br><strong>iPhone:</strong> Open portal link in <strong>Safari</strong> &rarr; <strong>Share</strong> &rarr; <strong>Add to Home Screen</strong>.</p></div></div>`}
  `);
}

window.shareAppOnWhatsApp = function () {
  const origin = window.location.origin;
  const company = document.getElementById('brandCompanyName')?.textContent || 'TEJASKP AI';
  const msg = [
    `*${company} — Attendance & Work Portal App*`,
    ``,
    `Portal Link: ${origin}/`,
    ``,
    `*Android Users (Direct APK Download):*`,
    `${origin}/downloads/tejaskp-employee-release.apk`,
    `(Login with your Name + <name>@1234)`,
    ``,
    `*iPhone / iPad Users (Safari App Install):*`,
    `1. Open ${origin}/ in Safari`,
    `2. Tap the Share button at the bottom`,
    `3. Tap "Add to Home Screen" -> "Add"`
  ].join('\n');
  window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank', 'noopener');
};

window.copyPortalAppLink = async function () {
  const url = `${window.location.origin}/`;
  try {
    await navigator.clipboard.writeText(url);
    showToast(`Copied link: ${url}`);
  } catch {
    showToast(url, 4500);
  }
};
window.openDownloadCenterModal = promptInstallPwa;
document.getElementById('installPwaBtn').addEventListener('click', promptInstallPwa);
document.getElementById('installPwaBtnLogin').addEventListener('click', promptInstallPwa);

/* ==================== LIVE CLOCK ==================== */
function startClock() {
  const update = () => {
    const el = document.getElementById('liveClock');
    if (el) el.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };
  update();
  setInterval(update, 1000);
}
startClock();

/* ==================== AUTHENTICATION ==================== */
document.getElementById('togglePasswordBtn').addEventListener('click', () => {
  const inp = document.getElementById('loginPassword');
  const isPass = inp.type === 'password';
  inp.type = isPass ? 'text' : 'password';
  document.getElementById('togglePasswordBtn').innerHTML = isPass
    ? '<i class="fa-regular fa-eye-slash"></i>'
    : '<i class="fa-regular fa-eye"></i>';
});

document.getElementById('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errBox = document.getElementById('loginError');
  const btn = document.getElementById('loginSubmitBtn');
  errBox.classList.add('hidden');
  btn.disabled = true;
  btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Signing in...';

  try {
    await api('/api/auth/login', {
      method: 'POST',
      body: {
        username: document.getElementById('loginUsername').value.trim(),
        password: document.getElementById('loginPassword').value
      }
    });
    await bootstrapSession();
    showToast('Welcome to AttendX Pro!');
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fa-solid fa-right-to-bracket"></i> Sign In';
  }
});

function handleForceLogout() {
  state.user = null;
  if (typeof stopLiveLocationWatcher === 'function') stopLiveLocationWatcher();
  if (typeof notifPollTimer !== 'undefined' && notifPollTimer) {
    clearInterval(notifPollTimer);
    notifPollTimer = null;
  }
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  document.getElementById('appShell').classList.add('hidden');
  document.getElementById('loginView').classList.remove('hidden');
}

document.getElementById('logoutBtn').addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {}
  handleForceLogout();
  showToast('Signed out safely');
});

/* ==================== SESSION BOOTSTRAP & NAVIGATION ==================== */
async function bootstrapSession() {
  try {
    const me = await api('/api/auth/me');
    state.user = me.user;
    state.employee = me.employee;
    state.network = me.network;
    state.officeSettings = me.office_settings;
    state.currency = me.office_settings?.currency_symbol || '₹';

    if (me.server_time?.dateStr) {
      state.selectedDate = me.server_time.dateStr;
      document.getElementById('attendanceDate').value = state.selectedDate;
    }

    document.getElementById('loginView').classList.add('hidden');
    document.getElementById('appShell').classList.remove('hidden');

    configureRoleUI();
    updateNetworkPill();
    connectNotificationStream();
    await refreshNotifications();
    switchTab('dashboardTab');
  } catch {
    handleForceLogout();
  }
}

function configureRoleUI() {
  const u = state.user;
  const companyName = state.officeSettings?.company_name || 'AttendX';
  document.getElementById('brandCompanyName').textContent = companyName;
  const footerCo = document.getElementById('footerCompanyName');
  if (footerCo) footerCo.textContent = companyName;
  document.getElementById('brandRoleSubtitle').textContent = u.role_label || u.role;
  document.getElementById('sidebarUserName').textContent = u.full_name;
  document.getElementById('sidebarUserRole').textContent = u.role_label || u.role;
  document.getElementById('sidebarAvatar').textContent = (u.full_name || 'U')[0].toUpperCase();

  // Filter nav items by role (desktop sidebar + mobile bottom bar + footer links)
  document.querySelectorAll('#sidebarNav .nav-btn, #mobileBottomNav .mbn-btn, .footer-link-btn[data-footer-tab]').forEach((btn) => {
    const roles = btn.dataset.roles
      ? btn.dataset.roles.split(',')
      : (document.querySelector(`#sidebarNav .nav-btn[data-tab="${btn.dataset.footerTab}"]`)?.dataset.roles || '').split(',');
    btn.classList.toggle('hidden', !roles.includes(u.role));
  });

  // Role-specific sections visibility
  const isManager = isManagerRole(u.role);
  const isEmployee = isEmployeeRole(u.role);
  const isGuard = u.role === 'guard';

  document.getElementById('employeeQuickCard').classList.toggle('hidden', !isEmployee);
  document.getElementById('employeeWorkUploadCard')?.classList.toggle('hidden', !isEmployee);
  document.getElementById('adminQuickActionsCard')?.classList.toggle('hidden', !isManager);
  document.getElementById('adminLiveLocationsCard').classList.toggle('hidden', !isManager);
  document.getElementById('guardQuickCard').classList.toggle('hidden', !isGuard);

  document.getElementById('adminAttendanceStats').classList.toggle('hidden', !isManager);
  document.getElementById('adminRegisterCard').classList.toggle('hidden', !isManager);
  document.getElementById('employeeHistoryCard').classList.toggle('hidden', !isEmployee);
  document.getElementById('selfAttendancePanel').classList.toggle('hidden', isGuard);

  document.getElementById('guardVerifyCard').classList.toggle('hidden', isEmployee);
  document.getElementById('adminManualPenaltyCard').classList.toggle('hidden', !isManager);

  // Check for legacy localStorage data (Admin/HR)
  const hasLegacy = Boolean(localStorage.getItem('att_members') || localStorage.getItem('att_records'));
  document.getElementById('legacyMigrateBtn').classList.toggle('hidden', !(isManager && hasLegacy));
}

function updateNetworkPill() {
  const pill = document.getElementById('networkBadge');
  const txt = document.getElementById('networkBadgeText');
  if (!state.network) return;
  const isManager = isManagerRole(state.user?.role);
  if (state.network.isAuthorizedNetwork) {
    pill.className = 'net-pill ok';
    pill.title = 'Server-verified Company Wi-Fi connection';
    txt.textContent = `Office Wi-Fi Verified (${state.network.clientIp})`;
  } else {
    pill.className = isManager ? 'net-pill warn clickable' : 'net-pill warn';
    pill.title = isManager
      ? 'Connected to Company Wi-Fi? Click to authorize this Wi-Fi IP'
      : 'Outside authorized Company Wi-Fi IP list';
    txt.textContent = isManager
      ? `External IP (${state.network.clientIp}) • Tap to Authorize`
      : `External IP (${state.network.clientIp})`;
  }
}

async function authorizeCurrentOfficeWifi(mode = 'exact') {
  const res = await api('/api/settings/authorize-current-ip', {
    method: 'POST',
    body: { mode }
  });
  state.network = res.network;
  updateNetworkPill();
  const area = document.getElementById('setAuthorizedIps');
  if (area && Array.isArray(res.authorized_ips_list)) {
    area.value = res.authorized_ips_list.join('\n');
  }
  showToast(`Company Wi-Fi authorized (${res.rule})! Now all devices on this Wi-Fi show Verified.`, 4000);
  if (state.activeTab === 'markTab' || state.activeTab === 'dashboardTab') {
    loadActiveTabData();
  }
  return res;
}

window.openAuthorizeWifiModal = function () {
  const isManager = isManagerRole(state.user?.role);
  if (!isManager || !state.network) return;
  openModal('Authorize Company Wi-Fi Network', `
    <p class="sub-text" style="margin:0;">
      Your current internet IP is <strong>${esc(state.network.clientIp)}</strong>.<br>
      If you are connected to your <strong>Company Wi-Fi</strong> right now, tap one button below so every phone &amp; laptop on this Wi-Fi shows <strong>Office Wi-Fi Verified</strong>:
    </p>
    <div style="display:grid; gap:10px;">
      <button type="button" class="btn-success-sm" style="padding:12px;" onclick="handleQuickAuthorizeWifi('exact')">
        <i class="fa-solid fa-wifi"></i> Authorize This Exact Wi-Fi IP (${esc(state.network.clientIp)})
      </button>
      <button type="button" class="btn-primary" style="padding:12px;" onclick="handleQuickAuthorizeWifi('subnet')">
        <i class="fa-solid fa-network-wired"></i> Authorize Entire Office Router Subnet (/24 or /64)
      </button>
      <button type="button" class="btn-outline-sm" onclick="closeModal(); switchTab('settingsTab');">
        <i class="fa-solid fa-sliders"></i> Open Network Settings
      </button>
    </div>
  `);
};

window.handleQuickAuthorizeWifi = async function (mode) {
  try {
    await authorizeCurrentOfficeWifi(mode);
    closeModal();
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById('networkBadge').addEventListener('click', () => {
  const isManager = isManagerRole(state.user?.role);
  if (isManager && state.network && !state.network.isAuthorizedNetwork) {
    window.openAuthorizeWifiModal();
  }
});

function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabId));
  document.querySelectorAll('#mobileBottomNav .mbn-btn[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabId));
  document.querySelectorAll('.tab-section').forEach((s) => s.classList.toggle('active', s.id === tabId));

  const meta = TAB_META[tabId] || { title: 'AttendX Pro', sub: '' };
  document.getElementById('headerTitle').textContent = meta.title;
  document.getElementById('headerSub').textContent = meta.sub;

  // Close mobile sidebar
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebarBackdrop').classList.remove('open');

  if (window.scrollY > 40) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  loadActiveTabData();
}

const scrollTopBtn = document.getElementById('scrollTopBtn');
if (scrollTopBtn) {
  window.addEventListener('scroll', () => {
    scrollTopBtn.classList.toggle('hidden', window.scrollY < 260);
  }, { passive: true });
  scrollTopBtn.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
}

document.querySelectorAll('#sidebarNav .nav-btn[data-tab], #mobileBottomNav .mbn-btn[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
document.getElementById('sidebarMoreFeaturesBtn')?.addEventListener('click', () => {
  const grp = document.getElementById('sidebarMoreGroup');
  const chev = document.getElementById('sidebarMoreChevron');
  if (!grp) return;
  const hidden = grp.classList.toggle('hidden');
  if (chev) chev.className = hidden ? 'fa-solid fa-chevron-down' : 'fa-solid fa-chevron-up';
});
document.getElementById('footerMoreBtn')?.addEventListener('click', () => {
  const role = state.user?.role || '';
  const items = Array.from(document.querySelectorAll('#sidebarMoreGroup button')).filter((el) => {
    const roles = (el.dataset.roles || '').split(',');
    return !roles[0] || roles.includes(role);
  });
  openModal('More Features — Work Tasks, AI & GPS', `
    <div style="display:grid;gap:8px;">
      ${items.map((el) => {
        if (el.dataset.tab) {
          return `<button type="button" class="btn-outline-sm" style="justify-content:flex-start;padding:10px 12px;" onclick="closeModal(); switchTab('${esc(el.dataset.tab)}');">${el.innerHTML}</button>`;
        }
        return `<button type="button" class="btn-outline-sm" style="justify-content:flex-start;padding:10px 12px;" onclick="closeModal(); document.getElementById('${esc(el.id)}')?.click();">${el.innerHTML}</button>`;
      }).join('')}
    </div>
  `);
});
document.getElementById('mobileMoreBtn')?.addEventListener('click', () => {
  document.getElementById('sidebar').classList.add('open');
  document.getElementById('sidebarBackdrop').classList.add('open');
});

document.querySelectorAll('.footer-link-btn[data-footer-tab]').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.footerTab));
});
document.getElementById('footerInstallAppBtn')?.addEventListener('click', promptInstallPwa);

document.getElementById('openSidebarBtn').addEventListener('click', () => {
  document.getElementById('sidebar').classList.add('open');
  document.getElementById('sidebarBackdrop').classList.add('open');
});
const closeSidebar = () => {
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebarBackdrop').classList.remove('open');
};
document.getElementById('closeSidebarBtn').addEventListener('click', closeSidebar);
document.getElementById('sidebarBackdrop').addEventListener('click', closeSidebar);

document.getElementById('attendanceDate').addEventListener('change', (e) => {
  state.selectedDate = e.target.value;
  loadActiveTabData();
});

async function loadActiveTabData() {
  if (!state.user) return;
  const bar = document.getElementById('topProgressBar');
  if (bar) bar.classList.remove('hidden');
  try {
    if (state.activeTab === 'dashboardTab') await loadDashboard();
    else if (state.activeTab === 'aiTasksTab') await window.loadAiTasksTab?.();
    else if (state.activeTab === 'myWorkTab') await window.loadMyWorkTab?.();
    else if (state.activeTab === 'remoteHubTab') await window.loadRemoteHubTab?.();
    else if (state.activeTab === 'gpsAttendanceTab') await window.loadGpsAttendanceTab?.();
    else if (state.activeTab === 'adminGpsTab') await window.loadAdminGpsTab?.();
    else if (state.activeTab === 'documentsTab') await window.loadDocumentsTab?.();
    else if (state.activeTab === 'markTab') await loadAttendanceTab();
    else if (state.activeTab === 'safetyTab') await loadSafetyTab();
    else if (state.activeTab === 'penaltiesTab') await loadPenaltiesTab();
    else if (state.activeTab === 'membersTab') await loadMembersAndUsersTab();
    else if (state.activeTab === 'reportTab') await initReportsTab();
    else if (state.activeTab === 'settingsTab') await loadSettingsTab();
  } catch (err) {
    showToast(err.message);
  } finally {
    if (bar) bar.classList.add('hidden');
  }
}

/* ==================== OVERVIEW DASHBOARD ==================== */
async function loadDashboard() {
  const role = state.user.role;
  const [safeDash, netRes] = await Promise.all([
    api('/api/safety/dashboard'),
    api('/api/attendance/network-status')
  ]);
  state.safetyDashboard = safeDash.kpis;
  state.network = netRes.network;
  updateNetworkPill();

  let attSummary = null;
  if (role !== 'guard') {
    attSummary = await api(`/api/attendance/summary?date=${encodeURIComponent(state.selectedDate)}`);
    state.attendanceData = attSummary;
  }

  const kpiWrap = document.getElementById('overviewKpis');
  if (isManagerRole(role)) {
    const k = attSummary.kpis;
    const sk = safeDash.kpis;
    kpiWrap.innerHTML = `
      <div class="stat-card blue"><div class="stat-icon"><i class="fa-solid fa-users"></i></div><div><span>Total Workforce</span><h3>${k.totalMembers}</h3></div></div>
      <div class="stat-card green"><div class="stat-icon"><i class="fa-solid fa-circle-check"></i></div><div><span>Present (${esc(state.selectedDate)})</span><h3>${k.presentToday}</h3></div></div>
      <div class="stat-card amber"><div class="stat-icon"><i class="fa-solid fa-clock"></i></div><div><span>Late Today</span><h3>${k.lateToday}</h3></div></div>
      <div class="stat-card red"><div class="stat-icon"><i class="fa-solid fa-triangle-exclamation"></i></div><div><span>Safety Violations</span><h3>${sk.totalViolations}</h3></div></div>
    `;
    renderAdminLiveLocations();
  } else if (isEmployeeRole(role)) {
    const k = attSummary.kpis;
    const sk = safeDash.kpis;
    kpiWrap.innerHTML = `
      <div class="stat-card green"><div class="stat-icon"><i class="fa-solid fa-percent"></i></div><div><span>My Attendance %</span><h3>${k.attendancePct}%</h3></div></div>
      <div class="stat-card blue"><div class="stat-icon"><i class="fa-solid fa-business-time"></i></div><div><span>Total Hours Logged</span><h3>${k.totalWorkingHours}h</h3></div></div>
      <div class="stat-card amber"><div class="stat-icon"><i class="fa-solid fa-clock"></i></div><div><span>Late Days</span><h3>${k.late}</h3></div></div>
      <div class="stat-card red"><div class="stat-icon"><i class="fa-solid fa-helmet-safety"></i></div><div><span>My Safety Violations</span><h3>${sk.totalViolations}</h3></div></div>
    `;
    renderEmployeeQuickCard(attSummary.todayRecord);
    syncEmployeeLiveLocationMode(attSummary.todayRecord);
    window.loadEmployeeOverviewWork?.();
  } else if (role === 'guard') {
    const sk = safeDash.kpis;
    kpiWrap.innerHTML = `
      <div class="stat-card blue"><div class="stat-icon"><i class="fa-solid fa-car"></i></div><div><span>Registered Vehicles</span><h3>${sk.totalVehicles}</h3></div></div>
      <div class="stat-card green"><div class="stat-icon"><i class="fa-solid fa-helmet-safety"></i></div><div><span>Helmet Verified</span><h3>${sk.helmetVerified}</h3></div></div>
      <div class="stat-card purple"><div class="stat-icon"><i class="fa-solid fa-shield-halved"></i></div><div><span>Seat Belt Verified</span><h3>${sk.seatbeltVerified}</h3></div></div>
      <div class="stat-card red"><div class="stat-icon"><i class="fa-solid fa-triangle-exclamation"></i></div><div><span>Total Violations Logged</span><h3>${sk.totalViolations}</h3></div></div>
    `;
  }

  renderRecentDashboardFeed();
}

function renderAdminLiveLocations() {
  const grid = document.getElementById('adminLiveLocationsGrid');
  if (!grid) return;
  const reg = state.attendanceData?.register || [];
  const tracked = reg.filter((m) => {
    const rec = m.todayRecord || {};
    return rec.attendance_mode === 'online' || (m.live_lat !== null && m.live_lat !== undefined);
  });

  if (!tracked.length) {
    grid.innerHTML = `<p class="muted-sm">No Online GPS check-ins or off-WiFi live location pings yet today.</p>`;
    return;
  }

  // Put location-changed employees first so Admin sees alerts immediately
  tracked.sort((a, b) => {
    const ad = Number(a.todayRecord?.location_is_different || a.live_location_is_different || 0);
    const bd = Number(b.todayRecord?.location_is_different || b.live_location_is_different || 0);
    return bd - ad;
  });

  grid.innerHTML = tracked.map((m) => {
    const rec = m.todayRecord || {};
    const lat = Number(rec.location_lat ?? m.live_lat);
    const lng = Number(rec.location_lng ?? m.live_lng);
    const isDiff = Number(rec.location_is_different || m.live_location_is_different) === 1;
    const isOnline = rec.attendance_mode === 'online';
    const updatedText = m.live_updated_at ? m.live_updated_at.slice(11, 19) : (rec.check_in_hhmm || '-');
    return `
      <div class="live-loc-item ${isDiff ? 'changed' : ''}">
        <div class="live-loc-top">
          <div>
            <button type="button" class="emp-link-btn" onclick="openEmployeeProfileModal('${esc(m.emp_code)}')" title="View Employee Work & Timeline History">${esc(m.name)} (${esc(m.emp_code)})</button>
            <div class="muted-sm">${esc(m.department)} &bull; ${isOnline ? 'Online Check-In' : 'Off-WiFi Live'} &bull; ${esc(updatedText)}</div>
          </div>
          <span class="badge ${isDiff ? 'badge-red' : isOnline ? 'badge-purple' : 'badge-amber'}">
            ${isDiff ? 'Location Changed' : isOnline ? 'Online GPS' : 'Off-WiFi GPS'}
          </span>
        </div>
        <div class="live-loc-actions">
          <span class="muted-sm">${Number.isFinite(lat) ? `${lat.toFixed(4)}, ${lng.toFixed(4)}` : 'GPS Pending'}</span>
          <button type="button" class="loc-btn ${isDiff ? 'loc-diff' : ''}" onclick="openLocationModal('${esc(m.emp_code)}')">
            <i class="fa-solid fa-map-location-dot"></i> View Map
          </button>
        </div>
      </div>
    `;
  }).join('');
}

document.getElementById('refreshLiveLocBtn')?.addEventListener('click', () => loadDashboard());

function applyCheckInButtonState(inOffBtn, inOnBtn, outBtn, todayRec, noLinkedEmp = false) {
  if (noLinkedEmp) {
    inOffBtn.disabled = true;
    inOnBtn.disabled = true;
    outBtn.disabled = true;
    return;
  }
  const strictWifiOnly = Boolean(state.network?.strictWifiOnly || state.officeSettings?.strict_wifi_only);
  const workMode = state.employee?.work_mode || 'both';
  const hideOnline = strictWifiOnly || workMode === 'office';
  const hideOffline = workMode === 'online' && !strictWifiOnly;

  inOffBtn.classList.toggle('hidden', hideOffline);
  inOnBtn.classList.toggle('hidden', hideOnline);

  if (!todayRec || !todayRec.check_in_time) {
    // Keep Wi-Fi Present clickable so off-WiFi attempts capture & share GPS location while blocking Present
    inOffBtn.disabled = false;
    inOnBtn.disabled = hideOnline;
    outBtn.disabled = true;
  } else if (!todayRec.check_out_time) {
    inOffBtn.disabled = true;
    inOnBtn.disabled = true;
    outBtn.disabled = false;
  } else {
    inOffBtn.disabled = true;
    inOnBtn.disabled = true;
    outBtn.disabled = true;
  }
}

function renderEmployeeQuickCard(todayRec) {
  const inTime = todayRec?.check_in_hhmm || todayRec?.marked_time || '';
  const welcomeEl = document.getElementById('empWelcomeTitle');
  welcomeEl.innerHTML = `${esc(`Welcome, ${state.user.full_name} (ID: ${state.user.employee_code || '-'})`)}${inTime ? ` <span class="att-name-time"><i class="fa-regular fa-clock"></i> ${esc(inTime)}</span>` : ''}`;
  const st = state.officeSettings;
  const onWifi = Boolean(state.network?.isAuthorizedNetwork);
  document.getElementById('empShiftInfo').textContent = st
    ? `Office Timing: ${st.office_start_time} - ${st.office_end_time} • Grace: ${st.grace_period_minutes}m • Wi-Fi: ${st.office_wifi_label}`
    : '';

  const line = document.getElementById('empTodayStatusLine');
  const inOffBtn = document.getElementById('overviewCheckInOfflineBtn');
  const inOnBtn = document.getElementById('overviewCheckInOnlineBtn');
  const outBtn = document.getElementById('overviewCheckOutBtn');

  applyCheckInButtonState(inOffBtn, inOnBtn, outBtn, todayRec);

  if (!todayRec || !todayRec.check_in_time) {
    const wifiBadge = onWifi
      ? `<span class="badge badge-green"><i class="fa-solid fa-wifi"></i> Company Wi-Fi Connected</span>`
      : `<span class="badge badge-amber"><i class="fa-solid fa-triangle-exclamation"></i> Not on Company Wi-Fi (Tap Present to share location)</span>`;
    line.innerHTML = `<span class="badge badge-muted">Not Checked In Today</span> ${wifiBadge}`;
  } else if (!todayRec.check_out_time) {
    const statusLabel = todayRec.status === 'L' ? `Late (+${todayRec.late_minutes}m)` : 'Present';
    const modeLabel = todayRec.attendance_mode === 'online' ? 'Online GPS' : 'Offline Office';
    line.innerHTML = `
      <span class="badge ${todayRec.status === 'L' ? 'badge-amber' : 'badge-green'}">${statusLabel}</span>
      <span class="badge badge-blue">${modeLabel} • In: ${esc(todayRec.check_in_hhmm)}</span>
    `;
  } else {
    line.innerHTML = `
      <span class="badge badge-green">Shift Complete</span>
      <span class="badge badge-blue">${todayRec.attendance_mode === 'online' ? 'Online' : 'Offline'} • In: ${esc(todayRec.check_in_hhmm)} • Out: ${esc(todayRec.check_out_hhmm)}</span>
      <span class="badge badge-amber">Worked: ${todayRec.working_hours} hrs</span>
    `;
  }
}

document.getElementById('goToGuardTerminalBtn').addEventListener('click', () => switchTab('safetyTab'));
document.getElementById('viewAllNotifsFromDash').addEventListener('click', openNotifDrawer);

function renderRecentDashboardFeed() {
  const feed = document.getElementById('dashboardRecentFeed');
  const items = state.notifications.slice(0, 6);
  if (!items.length) {
    feed.innerHTML = `<p class="muted-sm">No recent notifications yet. Check-ins and safety verifications will appear here in real time.</p>`;
    return;
  }
  feed.innerHTML = items.map((n) => `
    <div class="feed-item">
      <div>
        <strong>${esc(n.title)}</strong>
        <p>${esc(n.message)}</p>
      </div>
      <span class="badge ${n.severity === 'danger' ? 'badge-red' : n.severity === 'warning' ? 'badge-amber' : n.severity === 'success' ? 'badge-green' : 'badge-blue'}">
        ${esc(n.created_at.slice(0, 16).replace('T', ' '))}
      </span>
    </div>
  `).join('');
}

/* ==================== SMART ATTENDANCE TAB ==================== */
async function loadAttendanceTab() {
  const [summary, netRes] = await Promise.all([
    api(`/api/attendance/summary?date=${encodeURIComponent(state.selectedDate)}`),
    api('/api/attendance/network-status')
  ]);
  state.attendanceData = summary;
  state.network = netRes.network;
  updateNetworkPill();

  const netExplain = document.getElementById('attNetworkExplain');
  const onWifi = Boolean(netRes.network.isAuthorizedNetwork);
  const strictWifiOnly = Boolean(netRes.network.strictWifiOnly);
  const isManager = isManagerRole(state.user?.role);
  if (onWifi) {
    netExplain.textContent = `Company Wi-Fi Verified (${netRes.network.clientIp}) — Ready to mark Present on ${netRes.network.networkName}.`;
  } else if (isManager) {
    netExplain.textContent = `Outside Saved Office IP (${netRes.network.clientIp}) — On Company Wi-Fi right now? Tap the top yellow IP badge or Settings to authorize this Wi-Fi IP.`;
  } else if (strictWifiOnly) {
    netExplain.textContent = `Not on Company Wi-Fi (${netRes.network.clientIp}) — Connect to ${netRes.network.networkName} to mark Present. Your current GPS location is shared automatically.`;
  } else {
    netExplain.textContent = `Outside Company Wi-Fi (${netRes.network.clientIp}) — Connect to ${netRes.network.networkName} for Offline Present, or use Online Check-In (Live GPS).`;
  }

  if (isEmployeeRole(state.user.role)) {
    renderSelfAttendanceTags(summary.todayRecord);
    syncEmployeeLiveLocationMode(summary.todayRecord);
    renderEmployeeHistoryTable(summary.history || []);
  } else {
    document.getElementById('selectedDateLabel').textContent = state.selectedDate;
    updateAttendanceKpisFromRegister();
    renderAdminAttendanceTable();

    // If Admin also has an employee_code linked, show their status, else show admin note
    const myRow = (summary.register || []).find((r) => r.emp_code === state.user.employee_code);
    renderSelfAttendanceTags(myRow ? myRow.todayRecord : null, !state.user.employee_code);
  }
}

function renderSelfAttendanceTags(todayRec, noLinkedEmp = false) {
  const selfPanel = document.getElementById('selfAttendancePanel');
  if (selfPanel) {
    selfPanel.classList.toggle('hidden', noLinkedEmp || state.user?.role === 'guard');
  }
  const tags = document.getElementById('attSelfStatusTags');
  const inOffBtn = document.getElementById('selfCheckInOfflineBtn');
  const inOnBtn = document.getElementById('selfCheckInOnlineBtn');
  const outBtn = document.getElementById('selfCheckOutBtn');
  const onWifi = Boolean(state.network?.isAuthorizedNetwork);

  applyCheckInButtonState(inOffBtn, inOnBtn, outBtn, todayRec, noLinkedEmp);

  if (noLinkedEmp) {
    return;
  }

  if (!todayRec || !todayRec.check_in_time) {
    tags.innerHTML = !onWifi
      ? `<span class="badge badge-amber"><i class="fa-solid fa-wifi"></i> Not on Company Wi-Fi — Present requires Wi-Fi (GPS shared)</span>`
      : `<span class="badge badge-green"><i class="fa-solid fa-wifi"></i> Company Wi-Fi Connected — Ready to Mark Present</span>`;
  } else if (!todayRec.check_out_time) {
    tags.innerHTML = `
      <span class="badge ${todayRec.status === 'L' ? 'badge-amber' : 'badge-green'}">${todayRec.status === 'L' ? 'Late' : 'Present'}</span>
      <span class="badge badge-blue">${todayRec.attendance_mode === 'online' ? 'Online GPS' : 'Offline Office'} • In: ${esc(todayRec.check_in_hhmm)}</span>
    `;
  } else {
    tags.innerHTML = `
      <span class="badge badge-green">Completed</span>
      <span class="badge badge-blue">${todayRec.attendance_mode === 'online' ? 'Online' : 'Offline'} • In: ${esc(todayRec.check_in_hhmm)} • Out: ${esc(todayRec.check_out_hhmm)}</span>
      <span class="badge badge-amber">Worked: ${todayRec.working_hours} hrs</span>
    `;
  }
}

function formatStatusBadge(st) {
  const map = {
    P: { cls: 'badge-green', label: 'Present' },
    A: { cls: 'badge-red', label: 'Absent' },
    L: { cls: 'badge-amber', label: 'Late' },
    HD: { cls: 'badge-purple', label: 'Half Day' },
    WFH: { cls: 'badge-blue', label: 'WFH' },
    OL: { cls: 'badge-muted', label: 'On Leave' }
  };
  const item = map[st] || { cls: 'badge-muted', label: st || 'Unmarked' };
  return `<span class="badge ${item.cls}">${item.label}</span>`;
}

function renderRowTimeBadge(rec) {
  if (rec && rec.check_in_hhmm) {
    return `<span class="badge badge-blue"><i class="fa-regular fa-clock"></i> ${esc(rec.check_in_hhmm)}${rec.check_out_hhmm ? ` → ${esc(rec.check_out_hhmm)}` : ''}</span>`;
  }
  if (rec && rec.marked_time) {
    return `<span class="badge badge-muted"><i class="fa-regular fa-clock"></i> Marked ${esc(rec.marked_time)}</span>`;
  }
  return '<span class="muted-sm">Not Marked</span>';
}

function updateAttendanceKpisFromRegister() {
  const reg = state.attendanceData?.register || [];
  let p = 0, a = 0, l = 0, online = 0, alerts = 0;
  for (const m of reg) {
    if (m.todayStatus === 'P' || m.todayStatus === 'WFH') p++;
    else if (m.todayStatus === 'A') a++;
    else if (m.todayStatus === 'L') l++;
    if (m.todayRecord?.attendance_mode === 'online') online++;
    if (Number(m.todayRecord?.location_is_different) === 1) alerts++;
  }
  document.getElementById('statTotal').textContent = reg.length;
  document.getElementById('statPresent').textContent = p;
  document.getElementById('statAbsent').textContent = a;
  document.getElementById('statLate').textContent = l;
  const onlineEl = document.getElementById('statOnlineInfo');
  if (onlineEl) onlineEl.textContent = `${online} / ${alerts}`;
}

function renderModeAndLocationCell(m) {
  const rec = m.todayRecord || {};
  const mode = rec.attendance_mode || (m.todayStatus ? 'offline' : '');
  const workTag = m.work_mode === 'online'
    ? `<span class="badge badge-purple">Online</span>`
    : m.work_mode === 'office'
      ? `<span class="badge badge-muted">Wi-Fi</span>`
      : '';
  const modeBadge = mode === 'online'
    ? `<span class="badge badge-purple"><i class="fa-solid fa-globe"></i> Online</span>`
    : mode === 'offline'
      ? `<span class="badge badge-muted"><i class="fa-solid fa-building"></i> Offline</span>`
      : (m.live_lat !== null && m.live_lat !== undefined
        ? `<span class="badge badge-red"><i class="fa-solid fa-triangle-exclamation"></i> Off-WiFi</span>`
        : (workTag || `<span class="muted-sm">-</span>`));

  const latVal = rec.location_lat ?? m.live_lat;
  const lngVal = rec.location_lng ?? m.live_lng;
  const hasLoc = latVal !== null && latVal !== undefined && lngVal !== null && lngVal !== undefined;

  if (hasLoc) {
    const isDiff = Number(rec.location_is_different || m.live_location_is_different) === 1;
    const distVal = rec.location_distance_m ?? m.live_location_distance_m;
    const distHint = distVal !== null && distVal !== undefined && isDiff
      ? ` (${distVal >= 1000 ? `${(distVal / 1000).toFixed(1)}km` : `${Math.round(distVal)}m`})`
      : '';
    const btnCls = isDiff ? 'loc-btn loc-diff' : 'loc-btn';
    const icon = isDiff ? 'fa-solid fa-triangle-exclamation' : 'fa-solid fa-location-dot';
    const label = isDiff ? `RED ALERT${distHint}` : (rec.location_lat ? 'View Location' : 'Off-WiFi Location');
    const coordsText = `${Number(latVal).toFixed(4)}, ${Number(lngVal).toFixed(4)}`;
    return `<div class="status-group">${modeBadge}<button type="button" class="${btnCls}" onclick="openLocationModal('${esc(m.emp_code)}')"><i class="${icon}"></i> ${label}</button><span class="muted-sm">${coordsText}</span></div>`;
  }
  return modeBadge;
}

function renderEmpPrimaryHtml(m, rec) {
  const inTime = rec?.check_in_hhmm || rec?.marked_time || '';
  const canOpenProfile = isManagerRole(state.user?.role);
  const nameHtml = canOpenProfile
    ? `<button type="button" class="emp-link-btn att-emp-name" onclick="openEmployeeProfileModal('${esc(m.emp_code)}')" title="Open Employee Profile & AI Work History">${esc(m.name)}</button>`
    : `<strong class="att-emp-name">${esc(m.name)}</strong>`;
  return `
    <div class="att-emp-name-row">
      ${nameHtml}
      ${inTime ? `<span class="att-name-time"><i class="fa-regular fa-clock"></i> ${esc(inTime)}</span>` : ''}
    </div>
    <span class="att-emp-sub">#${esc(m.emp_code)} &bull; ${esc(m.department)}</span>
  `;
}

function renderMobileEmpMeta(m, rec) {
  const pctClass = m.stats.pct >= 75 ? 'pct-good' : 'pct-low';
  const latVal = rec.location_lat ?? m.live_lat;
  const lngVal = rec.location_lng ?? m.live_lng;
  const hasLoc = latVal !== null && latVal !== undefined && lngVal !== null && lngVal !== undefined;
  const isDiff = Number(rec.location_is_different || m.live_location_is_different) === 1;
  const locChip = hasLoc
    ? `<button type="button" class="loc-btn ${isDiff ? 'loc-diff' : ''}" style="padding:2px 6px;font-size:10.5px;" onclick="openLocationModal('${esc(m.emp_code)}')"><i class="fa-solid ${isDiff ? 'fa-triangle-exclamation' : 'fa-location-dot'}"></i> ${isDiff ? 'Off-Site Alert' : 'Map'}</button>`
    : '';
  return `
    <span class="pct-badge ${pctClass}" style="padding:2px 6px;font-size:10.5px;">${m.stats.pct}%</span>
    ${locChip}
  `;
}

function renderAdminAttendanceTable() {
  const q = document.getElementById('searchInput').value.trim().toLowerCase();
  const modeFilter = state.attModeFilter || 'all';
  const rows = (state.attendanceData?.register || []).filter((m) => {
    const matchesQuery = !q ||
      m.emp_code.toLowerCase().includes(q) ||
      m.name.toLowerCase().includes(q) ||
      m.department.toLowerCase().includes(q);
    if (!matchesQuery) return false;
    if (modeFilter === 'online') return m.todayRecord?.attendance_mode === 'online';
    if (modeFilter === 'offline') return Boolean(m.todayStatus) && m.todayRecord?.attendance_mode !== 'online';
    return true;
  });

  document.getElementById('attendanceTableBody').innerHTML = rows.length
    ? rows.map((m) => {
      const rec = m.todayRecord || {};
      const st = m.todayStatus || '';
      const pctClass = m.stats.pct >= 75 ? 'pct-good' : 'pct-low';
      const hasLocAlert = Number(rec.location_is_different || m.live_location_is_different) === 1;
      return `
        <tr data-emp-row="${esc(m.emp_code)}" class="att-mobile-card${hasLocAlert ? ' row-loc-alert' : ''}">
          <td class="att-emp-cell">
            <div class="att-emp-primary">${renderEmpPrimaryHtml(m, rec)}</div>
            <div class="att-mobile-meta">${renderMobileEmpMeta(m, rec)}</div>
          </td>
          <td class="att-actions-cell">
            <div class="status-group att-status-grid">
              <button class="st-btn ${st === 'P' ? 'active-P' : ''}" data-st="P" onclick="markStatus('${esc(m.emp_code)}', 'P')" title="Present">P</button>
              <button class="st-btn ${st === 'A' ? 'active-A' : ''}" data-st="A" onclick="markStatus('${esc(m.emp_code)}', 'A')" title="Absent">A</button>
              <button class="st-btn ${st === 'L' ? 'active-L' : ''}" data-st="L" onclick="markStatus('${esc(m.emp_code)}', 'L')" title="Late">L</button>
              <button class="st-btn ${st === 'HD' ? 'active-HD' : ''}" data-st="HD" onclick="markStatus('${esc(m.emp_code)}', 'HD')" title="Half Day">HD</button>
              <button class="st-btn ${st === 'WFH' ? 'active-WFH' : ''}" data-st="WFH" onclick="markStatus('${esc(m.emp_code)}', 'WFH')" title="Work From Home">WFH</button>
              <button class="st-btn ${st === 'OL' ? 'active-OL' : ''}" data-st="OL" onclick="markStatus('${esc(m.emp_code)}', 'OL')" title="On Leave">Leave</button>
            </div>
          </td>
          <td class="att-mode-cell">${renderModeAndLocationCell(m)}</td>
          <td class="att-time-cell">
            <div class="att-time-stack">
              ${renderRowTimeBadge(rec)}
              ${rec.working_hours ? `<span class="muted-sm">${rec.working_hours}h</span>` : ''}
            </div>
          </td>
          <td class="att-pct-cell"><span class="pct-badge ${pctClass}">${m.stats.pct}%</span></td>
        </tr>
      `;
    }).join('')
    : `<tr><td colspan="5" class="muted-sm">No attendance records matching this filter.</td></tr>`;
}

function renderEmployeeHistoryTable(history) {
  document.getElementById('employeeHistoryBody').innerHTML = history.length
    ? history.map((h) => `
      <tr>
        <td data-label="Date"><strong>${esc(h.date)}</strong></td>
        <td data-label="Mode">${h.attendance_mode === 'online' ? '<span class="badge badge-purple">Online</span>' : '<span class="badge badge-muted">Offline</span>'}</td>
        <td data-label="Status">${formatStatusBadge(h.status)}</td>
        <td data-label="Check-In">${esc(h.check_in_hhmm || h.marked_time || '-')}</td>
        <td data-label="Check-Out">${esc(h.check_out_hhmm || '-')}</td>
        <td data-label="Hours">${h.working_hours ? `${h.working_hours} hrs` : '-'}</td>
        <td data-label="Late">${h.late_minutes || 0}</td>
        <td data-label="Location / Net">${h.location_lat
          ? (Number(h.location_is_different) ? '<span class="badge badge-red">Different Location</span>' : '<span class="badge badge-green">GPS Verified</span>')
          : (Number(h.network_verified) ? '<span class="badge badge-green">Office Wi-Fi</span>' : '<span class="badge badge-muted">Manual</span>')}</td>
      </tr>
    `).join('')
    : `<tr><td colspan="8" class="muted-sm">No attendance records found yet.</td></tr>`;
}

function getBrowserGpsPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      return reject(new Error('GPS Geolocation is not supported in this browser.'));
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: Math.round(pos.coords.accuracy || 0)
      }),
      (err) => {
        if (err.code === 1) {
          reject(new Error('Location permission denied. Please allow GPS access for Online Attendance.'));
        } else {
          reject(new Error('Could not capture GPS location. Please enable location services and retry.'));
        }
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
    );
  });
}

function tryGetQuickGps(timeoutMs = 2500) {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: Math.round(pos.coords.accuracy || 0)
      }),
      () => resolve(null),
      { enableHighAccuracy: false, timeout: timeoutMs, maximumAge: 30000 }
    );
  });
}

async function performCheckIn(mode = 'offline') {
  try {
    const payload = { mode };
    if (mode === 'online') {
      showToast('Capturing your live GPS location...', 2000);
      const gps = await getBrowserGpsPosition();
      payload.latitude = gps.latitude;
      payload.longitude = gps.longitude;
      payload.accuracy = gps.accuracy;
    } else {
      const quickGps = await tryGetQuickGps(2500);
      if (quickGps) {
        payload.latitude = quickGps.latitude;
        payload.longitude = quickGps.longitude;
        payload.accuracy = quickGps.accuracy;
      }
    }
    const res = await api('/api/attendance/check-in', { method: 'POST', body: payload });
    const diffMsg = Number(res.record?.location_is_different) === 1 ? ' — RED ALERT: Location differs from saved location!' : '';
    showToast(`${mode === 'online' ? 'Online' : 'Offline'} check-in at ${res.record.check_in_hhmm} (${res.record.status === 'L' ? 'Late' : 'On Time'})${diffMsg}`, 4000);
    await refreshNotifications();
    await loadActiveTabData();
  } catch (err) {
    if (mode === 'offline' && /network|wi-fi|ip/i.test(err.message)) {
      showToast('Company Wi-Fi se connect nahi hai! Present mark nahi hua — aapki current location bhej rahe hain...', 4500);
      await pingEmployeeLocation('off_wifi_attempt', false);
      await refreshNotifications();
      return;
    }
    showToast(err.message, 4500);
  }
}

async function performCheckOut() {
  try {
    const res = await api('/api/attendance/check-out', { method: 'POST', body: {} });
    showToast(`Checked out at ${res.record.check_out_hhmm}. Worked ${res.record.working_hours} hrs`);
    await refreshNotifications();
    await loadActiveTabData();
  } catch (err) {
    showToast(err.message, 4500);
  }
}

document.getElementById('selfCheckInOfflineBtn').addEventListener('click', () => performCheckIn('offline'));
document.getElementById('selfCheckInOnlineBtn').addEventListener('click', () => performCheckIn('online'));
document.getElementById('selfCheckOutBtn').addEventListener('click', performCheckOut);
document.getElementById('overviewCheckInOfflineBtn').addEventListener('click', () => performCheckIn('offline'));
document.getElementById('overviewCheckInOnlineBtn').addEventListener('click', () => performCheckIn('online'));
document.getElementById('overviewCheckOutBtn').addEventListener('click', performCheckOut);
document.getElementById('searchInput').addEventListener('input', renderAdminAttendanceTable);

document.querySelectorAll('#attModeFilterGroup .mode-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#attModeFilterGroup .mode-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.attModeFilter = btn.dataset.mode;
    renderAdminAttendanceTable();
  });
});

let liveGeoWatchId = null;
let lastLocationPingAt = 0;

function stopLiveLocationWatcher() {
  if (liveGeoWatchId !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(liveGeoWatchId);
    liveGeoWatchId = null;
  }
}

function updateEmployeeLocationCardUI({ title, text, lat, lng, isChanged = false }) {
  const cards = [
    { card: 'empLiveLocationCard', titleEl: 'empLiveLocTitle', textEl: 'empLiveLocText', linkEl: 'empOpenMapLink' },
    { card: 'selfLiveLocationCard', titleEl: 'selfLiveLocTitle', textEl: 'selfLiveLocText', linkEl: null }
  ];
  for (const c of cards) {
    const box = document.getElementById(c.card);
    if (!box) continue;
    box.classList.remove('hidden');
    box.classList.toggle('changed', isChanged);
    const tEl = document.getElementById(c.titleEl);
    const txtEl = document.getElementById(c.textEl);
    if (tEl) tEl.innerHTML = `<i class="fa-solid fa-location-crosshairs"></i> ${esc(title)}`;
    if (txtEl) txtEl.textContent = text;
    if (c.linkEl) {
      const link = document.getElementById(c.linkEl);
      if (link && Number.isFinite(lat) && Number.isFinite(lng)) {
        link.href = `https://www.google.com/maps?q=${lat},${lng}`;
        link.classList.remove('hidden');
      }
    }
  }
}

async function pingEmployeeLocation(source = 'live', showFeedback = false) {
  try {
    const gps = await getBrowserGpsPosition();
    lastLocationPingAt = Date.now();
    const res = await api('/api/attendance/location-ping', {
      method: 'POST',
      body: { latitude: gps.latitude, longitude: gps.longitude, accuracy: gps.accuracy, source }
    });
    const ll = res.live_location;
    const label = source === 'off_wifi'
      ? 'Not on Company Wi-Fi — Current Location Shared'
      : 'Online Live GPS Tracking Active';
    const changedText = res.location_changed ? ' [Location Changed Alert Sent!]' : '';
    updateEmployeeLocationCardUI({
      title: label,
      text: `Lat ${ll.latitude.toFixed(5)}, Lng ${ll.longitude.toFixed(5)} (±${Math.round(ll.accuracy || 0)}m)${changedText}`,
      lat: ll.latitude,
      lng: ll.longitude,
      isChanged: Boolean(res.location_changed || ll.location_is_different)
    });
    if (showFeedback) {
      showToast('Live GPS location shared with Admin!', 2500);
    }
  } catch (err) {
    updateEmployeeLocationCardUI({
      title: source === 'off_wifi' ? 'Not on Company Wi-Fi — Location Required' : 'Live GPS Tracking',
      text: err.message
    });
    if (showFeedback) showToast(err.message, 4000);
  }
}

function startLiveLocationWatcher(source = 'online_live') {
  if (!navigator.geolocation || liveGeoWatchId !== null) return;
  liveGeoWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const now = Date.now();
      if (now - lastLocationPingAt < 20000) return;
      lastLocationPingAt = now;
      api('/api/attendance/location-ping', {
        method: 'POST',
        body: {
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: Math.round(pos.coords.accuracy || 0),
          source
        }
      }).then((res) => {
        const ll = res.live_location;
        updateEmployeeLocationCardUI({
          title: source === 'off_wifi' ? 'Not on Company Wi-Fi — Live Location Active' : 'Online Live GPS Tracking Active',
          text: `Lat ${ll.latitude.toFixed(5)}, Lng ${ll.longitude.toFixed(5)} (±${Math.round(ll.accuracy || 0)}m)${res.location_changed ? ' [Location Changed!]' : ''}`,
          lat: ll.latitude,
          lng: ll.longitude,
          isChanged: Boolean(res.location_changed || ll.location_is_different)
        });
      }).catch(() => {});
    },
    () => {},
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 }
  );
}

function syncEmployeeLiveLocationMode(todayRec) {
  if (!state.user || !isEmployeeRole(state.user.role)) return;
  const onWifi = Boolean(state.network?.isAuthorizedNetwork);
  const isOnlineCheckedIn = Boolean(todayRec && todayRec.check_in_time && !todayRec.check_out_time && todayRec.attendance_mode === 'online');

  if (isOnlineCheckedIn) {
    pingEmployeeLocation('online_live', false);
    startLiveLocationWatcher('online_live');
  } else if (!onWifi) {
    pingEmployeeLocation('off_wifi', false);
    startLiveLocationWatcher('off_wifi');
  } else {
    stopLiveLocationWatcher();
    document.getElementById('empLiveLocationCard')?.classList.add('hidden');
    document.getElementById('selfLiveLocationCard')?.classList.add('hidden');
  }
}

document.getElementById('empShareLocationBtn')?.addEventListener('click', () => {
  const source = state.network?.isAuthorizedNetwork ? 'online_live' : 'off_wifi';
  pingEmployeeLocation(source, true);
});
document.getElementById('selfShareLocationBtn')?.addEventListener('click', () => {
  const source = state.network?.isAuthorizedNetwork ? 'online_live' : 'off_wifi';
  pingEmployeeLocation(source, true);
});

window.openLocationModal = function (empCode) {
  const m = (state.attendanceData?.register || []).find((r) => r.emp_code === empCode);
  if (!m) return;
  const rec = m.todayRecord || {};
  const latVal = rec.location_lat ?? m.live_lat;
  const lngVal = rec.location_lng ?? m.live_lng;
  if (latVal === null || latVal === undefined || lngVal === null || lngVal === undefined) return;

  const lat = Number(latVal);
  const lng = Number(lngVal);
  const isDiff = Number(rec.location_is_different || m.live_location_is_different) === 1;
  const distRaw = rec.location_distance_m ?? m.live_location_distance_m;
  const accRaw = rec.location_accuracy ?? m.live_accuracy;
  const distText = distRaw !== null && distRaw !== undefined
    ? (distRaw >= 1000 ? `${(distRaw / 1000).toFixed(2)} km` : `${Math.round(distRaw)} m`)
    : 'Baseline Set';

  const pad = 0.004;
  const osmUrl = `https://www.openstreetmap.org/export/embed.html?bbox=${lng - pad}%2C${lat - pad}%2C${lng + pad}%2C${lat + pad}&layer=mapnik&marker=${lat}%2C${lng}`;
  const gmapsUrl = `https://www.google.com/maps?q=${lat},${lng}`;

  openModal(`Live Location — ${m.name} (${m.emp_code})`, `
    <div class="badge ${isDiff ? 'badge-red' : 'badge-green'}" style="width: fit-content; padding: 6px 12px;">
      <i class="fa-solid ${isDiff ? 'fa-triangle-exclamation' : 'fa-circle-check'}"></i>
      ${isDiff ? `LOCATION CHANGED (${distText} from regular)` : `Matches Regular Location (${distText})`}
    </div>
    <p class="muted-sm" style="margin:0;">
      <strong>Updated:</strong> ${esc(m.live_updated_at ? m.live_updated_at.slice(11, 19) : (rec.check_in_hhmm || rec.marked_time || '-'))} &bull;
      <strong>Coordinates:</strong> ${lat.toFixed(5)}, ${lng.toFixed(5)}
      ${accRaw ? ` (&plusmn;${Math.round(accRaw)}m)` : ''}
    </p>
    ${m.usual_lat ? `<p class="muted-sm" style="margin:0;"><strong>Regular Location:</strong> ${Number(m.usual_lat).toFixed(5)}, ${Number(m.usual_lng).toFixed(5)}</p>` : ''}
    <iframe src="${osmUrl}" style="width:100%;height:230px;border:1px solid var(--border);border-radius:12px;" loading="lazy"></iframe>
    <div style="display:flex;gap:10px;flex-wrap:wrap;">
      <a href="${gmapsUrl}" target="_blank" rel="noopener" class="btn-primary" style="text-decoration:none;flex:1;">
        <i class="fa-solid fa-map-location-dot"></i> Open in Google Maps
      </a>
      <button type="button" class="btn-outline-sm" onclick="setRegularLocationFromModal('${esc(m.emp_code)}', ${lat}, ${lng})">
        <i class="fa-solid fa-house-circle-check"></i> Set as Regular Location
      </button>
    </div>
  `);
};

window.setRegularLocationFromModal = async function (empCode, lat, lng) {
  try {
    const res = await api('/api/attendance/set-regular-location', {
      method: 'POST',
      body: { employee_code: empCode, date: state.selectedDate, latitude: lat, longitude: lng }
    });
    closeModal();
    showToast(res.message);
    await loadAttendanceTab();
  } catch (err) {
    showToast(err.message);
  }
};

function patchAttendanceRowUI(empCode, status, rec, itemObj) {
  const tr = document.querySelector(`tr[data-emp-row="${CSS.escape(empCode)}"]`);
  if (!tr) return;
  tr.querySelectorAll('.st-btn').forEach((btn) => {
    const st = btn.dataset.st;
    btn.className = `st-btn${st === status ? ` active-${st}` : ''}`;
  });
  const timeCell = tr.querySelector('.att-time-cell');
  if (timeCell) {
    timeCell.innerHTML = `<div class="att-time-stack">${renderRowTimeBadge(rec)}${rec?.working_hours ? `<span class="muted-sm">${rec.working_hours}h</span>` : ''}</div>`;
  }
  const modeCell = tr.querySelector('.att-mode-cell');
  if (modeCell && itemObj) modeCell.innerHTML = renderModeAndLocationCell(itemObj);
  const empPrimary = tr.querySelector('.att-emp-primary');
  if (empPrimary && itemObj) empPrimary.innerHTML = renderEmpPrimaryHtml(itemObj, rec || {});
  const mobileMeta = tr.querySelector('.att-mobile-meta');
  if (mobileMeta && itemObj) mobileMeta.innerHTML = renderMobileEmpMeta(itemObj, rec || {});
  const hasAlert = Number(rec?.location_is_different || itemObj?.live_location_is_different) === 1;
  tr.classList.toggle('row-loc-alert', hasAlert);
}

window.markStatus = async function (empCode, status) {
  const reg = state.attendanceData?.register || [];
  const item = reg.find((m) => m.emp_code === empCode);
  const prevStatus = item ? item.todayStatus : '';
  const prevRecord = item ? item.todayRecord : null;
  const chosenMode = state.attModeFilter === 'online'
    ? 'online'
    : (prevRecord?.attendance_mode || 'offline');

  // Instant optimistic UI update (0ms perceived lag)
  const localHHMM = new Date().toTimeString().slice(0, 5);
  const optimisticRec = {
    ...(prevRecord || {}),
    status,
    attendance_mode: chosenMode,
    marked_time: localHHMM,
    check_in_hhmm: ['P', 'L', 'HD', 'WFH'].includes(status)
      ? (prevRecord?.check_in_hhmm || localHHMM)
      : (prevRecord?.check_in_hhmm || null)
  };
  if (item) {
    item.todayStatus = status;
    item.todayRecord = optimisticRec;
    patchAttendanceRowUI(empCode, status, optimisticRec, item);
    updateAttendanceKpisFromRegister();
  }

  try {
    const res = await api('/api/attendance/manual', {
      method: 'POST',
      body: { action: 'single', employee_code: empCode, status, mode: chosenMode, date: state.selectedDate }
    });
    if (item && res.record) {
      item.todayStatus = res.record.status;
      item.todayRecord = res.record;
      patchAttendanceRowUI(empCode, res.record.status, res.record, item);
      updateAttendanceKpisFromRegister();
    }
    const labels = { P: 'Present', A: 'Absent', L: 'Late', HD: 'Half Day', WFH: 'WFH', OL: 'On Leave' };
    if (res.penalty?.tier_action === 'auto_waived_1st') {
      showToast(`Marked Late at ${res.marked_time} (1st time penalty waived!)`, 3500);
    } else if (res.penalty?.tier_action === 'whatsapp_warning_2nd') {
      showToast(`Marked Late at ${res.marked_time} — 2nd warning WhatsApp alert ready!`, 3500);
    } else if (res.penalty?.tier_action === 'whatsapp_pay_3rd') {
      showToast(`Marked Late at ${res.marked_time} — 3rd+ Pay Penalty WhatsApp alert triggered!`, 4000);
    } else {
      showToast(`Marked ${labels[status] || status} at ${res.marked_time}`, 1800);
    }
  } catch (err) {
    if (item) {
      item.todayStatus = prevStatus;
      item.todayRecord = prevRecord;
      patchAttendanceRowUI(empCode, prevStatus, prevRecord, item);
      updateAttendanceKpisFromRegister();
    }
    showToast(err.message);
  }
};

document.getElementById('runAutomationBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/attendance/run-automation', { method: 'POST', body: {} });
    const r = res.result;
    showToast(r.isWorkingDay === false
      ? `Today (${r.weekday}) is non-working day.`
      : `Automation ran: ${r.autoMarkedAbsent} auto-absent, ${r.autoCheckedOut} auto-checkout`);
    await loadAttendanceTab();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('markAllPresentBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/attendance/manual', {
      method: 'POST',
      body: { action: 'mark_all_present', date: state.selectedDate }
    });
    showToast(res.message);
    await loadAttendanceTab();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('finalizeAbsentBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/attendance/manual', {
      method: 'POST',
      body: { action: 'finalize_absent', date: state.selectedDate }
    });
    showToast(res.message);
    await loadAttendanceTab();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('resetTodayBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/attendance/manual', {
      method: 'POST',
      body: { action: 'reset_date', date: state.selectedDate }
    });
    showToast(res.message);
    await loadAttendanceTab();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('legacyMigrateBtn').addEventListener('click', async () => {
  try {
    const members = JSON.parse(localStorage.getItem('att_members') || '[]');
    const records = JSON.parse(localStorage.getItem('att_records') || '{}');
    const res = await api('/api/employees/migrate-local', {
      method: 'POST',
      body: { members, records }
    });
    showToast(`Imported ${res.importedMembers} employees & ${res.importedRecords} attendance rows!`);
    await loadAttendanceTab();
  } catch (err) {
    showToast(err.message);
  }
});

/* ==================== VEHICLE & SAFETY TAB ==================== */
function populateEmployeeSelect(selectId, placeholderText) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  const prev = sel.value;
  const opts = state.employees.map((e) =>
    `<option value="${esc(e.emp_code)}">${esc(e.name)} (${esc(e.emp_code)})${e.phone ? ` — ${esc(e.phone)}` : ''}</option>`
  ).join('');
  sel.innerHTML = `<option value="">${esc(placeholderText)}</option>${opts}`;
  if (prev) sel.value = prev;
}

async function loadSafetyTab() {
  const typeFilter = document.getElementById('svFilterType').value;
  const statusFilter = document.getElementById('svFilterStatus').value;
  const isEmployee = isEmployeeRole(state.user.role);
  const [dashRes, vehRes, histRes, empRes] = await Promise.all([
    api('/api/safety/dashboard'),
    api('/api/safety/vehicles'),
    api(`/api/safety/verifications?check_type=${encodeURIComponent(typeFilter)}&compliant=${encodeURIComponent(statusFilter)}`),
    !isEmployee ? api('/api/employees') : Promise.resolve(null)
  ]);

  if (empRes?.employees) {
    state.employees = empRes.employees;
    populateEmployeeSelect('vehEmpSelect', '-- Select Employee Name --');
    populateEmployeeSelect('svEmpSelect', '-- Select Employee --');
  }

  const vehSel = document.getElementById('vehEmpSelect');
  const vehCodeInp = document.getElementById('vehEmpCode');
  if (isEmployee) {
    vehSel?.classList.add('hidden');
    if (vehCodeInp) {
      vehCodeInp.value = state.user.employee_code || '';
      vehCodeInp.readOnly = true;
    }
  } else {
    vehSel?.classList.remove('hidden');
    if (vehCodeInp) vehCodeInp.readOnly = false;
  }

  const k = dashRes.kpis;
  document.getElementById('safeTotalVehicles').textContent = k.totalVehicles;
  document.getElementById('safeVehicleSplit').textContent = `${k.totalBikes} / ${k.totalCars} / ${k.totalOthers}`;
  document.getElementById('safeHelmetStats').textContent = `${k.helmetVerified} / ${k.helmetNotVerified}`;
  document.getElementById('safeSeatbeltStats').textContent = `${k.seatbeltVerified} / ${k.seatbeltNotVerified}`;

  state.vehicles = vehRes.vehicles || [];
  state.safetyVerifications = histRes.verifications || [];

  renderVehiclesTable();
  renderSafetyHistoryTable();
  updateSvPenaltyOptionVisibility();
  if (!isEmployee) {
    await runGuardLookup();
  }
}

function renderVehiclesTable() {
  const isManager = isManagerRole(state.user.role);
  const q = (document.getElementById('vehSearchInput')?.value || '').trim().toLowerCase();
  const list = q
    ? state.vehicles.filter((v) =>
      v.vehicle_number.toLowerCase().includes(q) ||
      v.employee_code.toLowerCase().includes(q) ||
      (v.employee_name || '').toLowerCase().includes(q) ||
      (v.vehicle_type || '').toLowerCase().includes(q) ||
      (v.model_name || '').toLowerCase().includes(q)
    )
    : state.vehicles;

  document.getElementById('vehiclesTableBody').innerHTML = list.length
    ? list.map((v) => `
      <tr>
        <td data-label="Vehicle No"><strong>${esc(v.vehicle_number)}</strong></td>
        <td data-label="Type"><span class="badge badge-blue">${esc(v.vehicle_type.toUpperCase())}</span></td>
        <td data-label="Model / Color">${esc(v.model_name || '-')} ${v.color ? `(${esc(v.color)})` : ''}</td>
        <td data-label="Emp ID">${esc(v.employee_code)}</td>
        <td data-label="Name">${esc(v.employee_name || '-')}</td>
        <td data-label="Department">${esc(v.department || '-')}</td>
        <td data-label="Action">
          <div class="status-group">
            ${isManager ? `<button type="button" class="btn-amber-sm" onclick="openVehiclePenaltyModal('${esc(v.employee_code)}', '${esc(v.vehicle_number)}', '${esc(v.vehicle_type)}')"><i class="fa-solid fa-gavel"></i> Penalty</button>` : ''}
            ${isManager ? `<button type="button" class="btn-danger-sm" onclick="deleteVehicle(${v.id})"><i class="fa-solid fa-trash"></i></button>` : ''}
            ${!isManager ? '<span class="muted-sm">-</span>' : ''}
          </div>
        </td>
      </tr>
    `).join('')
    : `<tr><td colspan="7" class="muted-sm">No vehicles matching this filter.</td></tr>`;
}

function renderSafetyHistoryTable() {
  const isManager = isManagerRole(state.user.role);
  document.getElementById('safetyHistoryBody').innerHTML = state.safetyVerifications.length
    ? state.safetyVerifications.map((sv) => `
      <tr>
        <td data-label="Date & Time">${esc(sv.verification_date)} <span class="muted-sm">${esc(sv.verification_time)}</span></td>
        <td data-label="Employee"><strong>${esc(sv.employee_code)}</strong> ${isManager && sv.employee_code ? `<button type="button" class="emp-link-btn" onclick="openEmployeeProfileModal('${esc(sv.employee_code)}')">${esc(sv.employee_name || sv.employee_code)}</button>` : esc(sv.employee_name || '')}</td>
        <td data-label="Vehicle">${esc(sv.vehicle_number)} <span class="muted-sm">(${esc(sv.vehicle_type)})</span></td>
        <td data-label="Check">${esc(sv.check_type.toUpperCase())}</td>
        <td data-label="Status"><span class="badge ${Number(sv.compliant) ? 'badge-green' : 'badge-red'}">${esc(sv.status_label)}</span></td>
        <td data-label="Verified By">${esc(sv.guard_name)}</td>
        <td data-label="Action">
          <div class="status-group">
            ${sv.photo_evidence ? `<button class="btn-outline-sm" onclick="viewPhotoModal(${sv.id})"><i class="fa-regular fa-image"></i> View</button>` : ''}
            ${(isManager && !Number(sv.compliant)) ? `<button class="btn-amber-sm" onclick="openVehiclePenaltyModal('${esc(sv.employee_code)}', '${esc(sv.vehicle_number)}', '${esc(sv.vehicle_type)}', '${esc(sv.check_type)}')"><i class="fa-solid fa-gavel"></i> Penalty</button>` : ''}
            ${(!sv.photo_evidence && !(isManager && !Number(sv.compliant))) ? '<span class="muted-sm">None</span>' : ''}
          </div>
        </td>
      </tr>
    `).join('')
    : `<tr><td colspan="7" class="muted-sm">No safety verifications recorded yet.</td></tr>`;
}

window.openVehiclePenaltyModal = function (empCode, vehNum, vehType, checkType = '') {
  const emp = state.employees.find((e) => e.emp_code === empCode);
  const cat = checkType === 'seatbelt' || vehType === 'car'
    ? 'seatbelt'
    : (checkType === 'helmet' || vehType === 'bike' ? 'helmet' : 'other');
  const defaultAmt = cat === 'seatbelt' ? 500 : (cat === 'helmet' ? 500 : 200);
  openModal(`Issue Vehicle Penalty — ${emp ? emp.name : empCode}`, `
    <p class="muted-sm" style="margin:0;"><strong>Employee:</strong> ${esc(emp ? emp.name : empCode)} (#${esc(empCode)}) &bull; <strong>Vehicle:</strong> ${esc(vehNum || vehType)}</p>
    <div class="form-group">
      <label>Violation Category</label>
      <select id="vpCat">
        <option value="helmet" ${cat === 'helmet' ? 'selected' : ''}>Helmet Violation</option>
        <option value="seatbelt" ${cat === 'seatbelt' ? 'selected' : ''}>Seat Belt Violation</option>
        <option value="other" ${cat === 'other' ? 'selected' : ''}>Other Vehicle / Safety Violation</option>
      </select>
    </div>
    <div class="form-row-2">
      <div class="form-group">
        <label>Penalty Policy</label>
        <select id="vpMode">
          <option value="auto">Auto 3-Strike (2 Warnings &rarr; 3rd Penalty)</option>
          <option value="force_penalty">Direct Penalty Now (+WhatsApp)</option>
        </select>
      </div>
      <div class="form-group">
        <label>Amount (${state.currency})</label>
        <input type="number" id="vpAmount" value="${defaultAmt}" min="0" />
      </div>
    </div>
    <div class="form-group">
      <label>Reason / Details</label>
      <input type="text" id="vpReason" value="Safety violation for vehicle ${esc(vehNum || vehType)}" />
    </div>
    <button type="button" class="btn-primary btn-full" onclick="submitVehiclePenalty('${esc(empCode)}')">
      <i class="fa-brands fa-whatsapp"></i> Save Penalty &amp; Send WhatsApp
    </button>
  `);
};

window.submitVehiclePenalty = async function (empCode) {
  try {
    const res = await api('/api/penalties/quick-whatsapp', {
      method: 'POST',
      body: {
        employee_code: empCode,
        category: document.getElementById('vpCat').value,
        mode: document.getElementById('vpMode').value,
        amount: Number(document.getElementById('vpAmount').value || 0),
        reason: document.getElementById('vpReason').value.trim()
      }
    });
    closeModal();
    showToast('Vehicle penalty logged! Opening WhatsApp...', 3500);
    if (res.whatsapp_link) window.open(res.whatsapp_link, '_blank', 'noopener');
    await refreshNotifications();
    await loadSafetyTab();
  } catch (err) {
    showToast(err.message);
  }
};

window.viewPhotoModal = function (svId) {
  const sv = state.safetyVerifications.find((s) => s.id === svId);
  if (!sv || !sv.photo_evidence) return;
  openModal(`Safety Photo Evidence — ${sv.vehicle_number}`, `
    <p class="muted-sm">${esc(sv.status_label)} • ${esc(sv.verification_date)} ${esc(sv.verification_time)} • Guard: ${esc(sv.guard_name)}</p>
    <img src="${sv.photo_evidence}" alt="Evidence" style="width:100%;border-radius:12px;max-height:360px;object-fit:contain;background:#000;" />
  `);
};

window.deleteVehicle = async function (id) {
  try {
    await api(`/api/safety/vehicles/${id}`, { method: 'DELETE' });
    showToast('Vehicle removed');
    await loadSafetyTab();
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById('vehEmpSelect')?.addEventListener('change', (e) => {
  if (e.target.value) document.getElementById('vehEmpCode').value = e.target.value;
});
document.getElementById('vehSearchInput')?.addEventListener('input', renderVehiclesTable);
document.getElementById('svEmpSelect')?.addEventListener('change', (e) => {
  const code = e.target.value;
  if (!code) return;
  const veh = state.vehicles.find((v) => v.employee_code === code);
  selectForSafety(code, veh?.vehicle_number || '', veh?.vehicle_type || 'bike');
});

function updateSvPenaltyOptionVisibility() {
  const wrap = document.getElementById('svPenaltyOptionWrap');
  if (!wrap) return;
  const isManager = isManagerRole(state.user?.role);
  const isViolation = document.querySelector('input[name="svCompliant"]:checked')?.value === '0';
  wrap.classList.toggle('hidden', !(isManager && isViolation));
}
document.querySelectorAll('input[name="svCompliant"]').forEach((el) => {
  el.addEventListener('change', updateSvPenaltyOptionVisibility);
});

document.getElementById('registerVehicleForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/safety/vehicles', {
      method: 'POST',
      body: {
        employee_code: document.getElementById('vehEmpCode').value.trim(),
        vehicle_type: document.getElementById('vehType').value,
        vehicle_number: document.getElementById('vehNumber').value.trim(),
        model_name: document.getElementById('vehModel').value.trim(),
        color: document.getElementById('vehColor').value.trim()
      }
    });
    e.target.reset();
    showToast('Vehicle registered successfully!');
    await loadSafetyTab();
  } catch (err) {
    showToast(err.message);
  }
});

// Guard search & auto-fill
async function runGuardLookup() {
  const q = document.getElementById('guardSearchInput').value.trim();
  const res = await api(`/api/safety/lookup?q=${encodeURIComponent(q)}`);
  const box = document.getElementById('guardLookupResults');
  if (!res.results.length) {
    box.innerHTML = `<p class="muted-sm">No matching employees or vehicles found.</p>`;
    return;
  }
  box.innerHTML = res.results.map((emp) => `
    <div class="lookup-item" onclick="selectForSafety('${esc(emp.emp_code)}', '${esc(emp.vehicles[0]?.vehicle_number || '')}', '${esc(emp.vehicles[0]?.vehicle_type || 'bike')}')">
      <div class="lookup-item-head">
        <strong>${esc(emp.name)} (ID: ${esc(emp.emp_code)})</strong>
        <span class="badge badge-muted">${esc(emp.department)}</span>
      </div>
      <div class="lookup-veh-chips">
        ${emp.vehicles.length
          ? emp.vehicles.map((v) => `<span class="veh-chip" onclick="event.stopPropagation(); selectForSafety('${esc(emp.emp_code)}', '${esc(v.vehicle_number)}', '${esc(v.vehicle_type)}')">${esc(v.vehicle_type.toUpperCase())}: ${esc(v.vehicle_number)}</span>`).join('')
          : `<span class="muted-sm">No registered vehicle</span>`}
      </div>
    </div>
  `).join('');
}

window.selectForSafety = function (empCode, vehNum, vehType) {
  document.getElementById('svEmpCode').value = empCode;
  const sel = document.getElementById('svEmpSelect');
  if (sel) sel.value = empCode;
  document.getElementById('svVehicleNumber').value = vehNum;
  document.getElementById('svVehicleType').value = vehType || 'bike';
  const checkSel = document.getElementById('svCheckType');
  checkSel.value = vehType === 'car' ? 'seatbelt' : (vehType === 'bike' ? 'helmet' : 'general');
  updateComplianceLabels();
};

function updateComplianceLabels() {
  const type = document.getElementById('svCheckType').value;
  const passEl = document.getElementById('svPassLabel');
  const failEl = document.getElementById('svFailLabel');
  if (type === 'helmet') {
    passEl.textContent = 'Helmet Worn';
    failEl.textContent = 'Helmet Not Worn';
  } else if (type === 'seatbelt') {
    passEl.textContent = 'Seat Belt Worn';
    failEl.textContent = 'Seat Belt Not Worn';
  } else {
    passEl.textContent = 'Safety Compliant';
    failEl.textContent = 'Safety Violation';
  }
}
document.getElementById('svCheckType').addEventListener('change', updateComplianceLabels);
document.getElementById('svVehicleType').addEventListener('change', (e) => {
  const vt = e.target.value;
  document.getElementById('svCheckType').value = vt === 'car' ? 'seatbelt' : (vt === 'bike' ? 'helmet' : 'general');
  updateComplianceLabels();
});
document.getElementById('guardSearchInput').addEventListener('input', runGuardLookup);
document.getElementById('svFilterType').addEventListener('change', loadSafetyTab);
document.getElementById('svFilterStatus').addEventListener('change', loadSafetyTab);

// Client-side image compression for optional photo evidence
document.getElementById('svPhotoInput').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const maxW = 720;
      const scale = img.width > maxW ? maxW / img.width : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const compressed = canvas.toDataURL('image/jpeg', 0.72);
      state.photoEvidenceBase64 = compressed;
      document.getElementById('svPhotoPreview').src = compressed;
      document.getElementById('svPhotoPreviewWrap').classList.remove('hidden');
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
});

document.getElementById('svClearPhotoBtn').addEventListener('click', () => {
  state.photoEvidenceBase64 = null;
  document.getElementById('svPhotoInput').value = '';
  document.getElementById('svPhotoPreviewWrap').classList.add('hidden');
});

document.getElementById('safetyVerifyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const compliant = document.querySelector('input[name="svCompliant"]:checked')?.value === '1';
    const penMode = document.getElementById('svPenaltyMode')?.value || 'auto';
    const penAmt = document.getElementById('svPenaltyAmount')?.value;
    const res = await api('/api/safety/verify', {
      method: 'POST',
      body: {
        employee_code: document.getElementById('svEmpCode').value.trim(),
        vehicle_number: document.getElementById('svVehicleNumber').value.trim(),
        vehicle_type: document.getElementById('svVehicleType').value,
        check_type: document.getElementById('svCheckType').value,
        compliant,
        force_penalty: !compliant && penMode === 'force',
        penalty_amount: !compliant && penAmt !== '' ? Number(penAmt) : undefined,
        remarks: document.getElementById('svRemarks').value.trim(),
        photo_evidence: state.photoEvidenceBase64
      }
    });
    if (compliant) {
      showToast(`Saved: ${res.verification.status_label}`);
    } else if (res.whatsapp_link && penMode === 'force') {
      showToast(`Penalty logged (${res.verification.status_label}) — Opening WhatsApp notice...`, 3500);
      window.open(res.whatsapp_link, '_blank', 'noopener');
    } else {
      showToast(`Violation logged (${res.verification.status_label}) — sent to Admin for penalty review`);
    }
    e.target.reset();
    state.photoEvidenceBase64 = null;
    document.getElementById('svPhotoPreviewWrap').classList.add('hidden');
    updateComplianceLabels();
    updateSvPenaltyOptionVisibility();
    await refreshNotifications();
    await loadSafetyTab();
  } catch (err) {
    showToast(err.message);
  }
});

/* ==================== PENALTY MANAGEMENT TAB ==================== */
function renderTierBadge(p) {
  if (p.tier_action === 'auto_waived_1st') return '<span class="badge badge-green">1st Warning (Waived)</span>';
  if (p.tier_action === 'whatsapp_warning_2nd') return '<span class="badge badge-amber">2nd Final Warning WA</span>';
  if (p.tier_action === 'whatsapp_pay_3rd') return '<span class="badge badge-red">3rd+ Pay Penalty WA</span>';
  return '';
}

function populatePenaltyEmployeeDropdowns() {
  populateEmployeeSelect('waEmpSelect', '-- Select Employee Name --');
  populateEmployeeSelect('mpEmpSelect', '-- Or Pick Employee Name --');
}

async function updateWaStrikePreview() {
  const empCode = document.getElementById('waEmpSelect')?.value;
  const cat = document.getElementById('waCategorySelect')?.value || 'late';
  const badge = document.getElementById('waStrikePreviewBadge');
  const amtInp = document.getElementById('waAmountInput');
  if (!badge) return;
  if (!empCode) {
    badge.className = 'badge badge-muted';
    badge.textContent = 'Select an employee to view strike level';
    return;
  }
  try {
    const res = await api(`/api/penalties/employee-strikes/${encodeURIComponent(empCode)}`);
    const prior = Number(res.counts[cat] || 0);
    const defaultAmt = res.defaults[cat] ?? 200;
    if (amtInp && !amtInp.value) amtInp.value = String(defaultAmt);
    const phoneNote = res.employee.phone ? `WA: ${res.employee.phone}` : 'No phone saved (uses company WA)';
    if (prior === 0) {
      badge.className = 'badge badge-green';
      badge.textContent = `0 prior → Next: 1st Warning (Waived ₹0) • ${phoneNote}`;
    } else if (prior === 1) {
      badge.className = 'badge badge-amber';
      badge.textContent = `1 prior → Next: 2nd Final Warning (WA) • ${phoneNote}`;
    } else {
      badge.className = 'badge badge-red';
      badge.textContent = `${prior} prior → Next: 3rd+ PAY PENALTY (${res.currency}${defaultAmt}) • ${phoneNote}`;
    }
  } catch {
    badge.className = 'badge badge-muted';
    badge.textContent = 'Could not load strike count';
  }
}

async function sendQuickWhatsAppNotice(mode) {
  const empCode = document.getElementById('waEmpSelect')?.value;
  if (!empCode) {
    showToast('Please select an employee name first!');
    return;
  }
  const category = document.getElementById('waCategorySelect')?.value || 'late';
  const amountVal = document.getElementById('waAmountInput')?.value;
  const reason = document.getElementById('waReasonInput')?.value.trim();

  try {
    const res = await api('/api/penalties/quick-whatsapp', {
      method: 'POST',
      body: {
        employee_code: empCode,
        category,
        mode,
        amount: amountVal !== '' ? Number(amountVal) : undefined,
        reason
      }
    });
    const stageLabel = res.tier_action === 'auto_waived_1st'
      ? '1st Warning (Waived)'
      : res.tier_action === 'whatsapp_warning_2nd'
        ? '2nd Final Warning'
        : 'Pay Penalty Notice';
    showToast(`${stageLabel} ready! Opening WhatsApp...`, 3500);
    window.open(res.whatsapp_link, '_blank', 'noopener');
    document.getElementById('waReasonInput').value = '';
    await refreshNotifications();
    await loadPenaltiesTab();
    await updateWaStrikePreview();
  } catch (err) {
    showToast(err.message);
  }
}

document.getElementById('waEmpSelect')?.addEventListener('change', updateWaStrikePreview);
document.getElementById('waCategorySelect')?.addEventListener('change', () => {
  const amtInp = document.getElementById('waAmountInput');
  if (amtInp) amtInp.value = '';
  updateWaStrikePreview();
});
document.getElementById('sendAutoStrikeWaBtn')?.addEventListener('click', () => sendQuickWhatsAppNotice('auto'));
document.getElementById('sendDirectPenaltyWaBtn')?.addEventListener('click', () => sendQuickWhatsAppNotice('force_penalty'));
document.getElementById('mpEmpSelect')?.addEventListener('change', (e) => {
  if (e.target.value) document.getElementById('mpEmpCode').value = e.target.value;
});

async function loadPenaltiesTab() {
  const st = document.getElementById('penFilterStatus').value;
  const cat = document.getElementById('penFilterCategory').value;
  const isManager = isManagerRole(state.user.role);

  const [res, empRes] = await Promise.all([
    api(`/api/penalties?status=${encodeURIComponent(st)}&category=${encodeURIComponent(cat)}`),
    isManager ? api('/api/employees') : Promise.resolve(null)
  ]);
  if (empRes?.employees) {
    state.employees = empRes.employees;
    populatePenaltyEmployeeDropdowns();
    updateWaStrikePreview();
  }
  state.penalties = res.penalties || [];

  const waNum = res.company_whatsapp_number || '9104630598';
  const waBadge = document.getElementById('companyWaBadge');
  if (waBadge) waBadge.innerHTML = `<i class="fa-brands fa-whatsapp"></i> Company WA: ${esc(waNum)}`;

  document.getElementById('penPendingCount').textContent = res.summary.pending;
  document.getElementById('penApprovedCount').textContent = res.summary.approved;
  document.getElementById('penRepeatCount').textContent = res.summary.repeatOffenders;
  document.getElementById('penTotalAmount').textContent = `${state.currency}${res.summary.totalApprovedAmount}`;

  document.getElementById('penaltiesTableBody').innerHTML = state.penalties.length
    ? state.penalties.map((p) => {
      const finalAmt = p.adjusted_amount !== null ? p.adjusted_amount : p.amount;
      const badgeCls = p.status === 'pending' ? 'badge-amber' : p.status === 'waived' ? 'badge-muted' : 'badge-green';
      return `
        <tr>
          <td data-label="Date">${esc(p.violation_date)}</td>
          <td data-label="Employee"><strong>${esc(p.employee_code)}</strong> ${esc(p.employee_name || '')}</td>
          <td data-label="Category"><span class="badge badge-blue">${esc(p.category.toUpperCase())}</span></td>
          <td data-label="Details">
            ${esc(p.reason)}
            ${renderTierBadge(p)}
            ${Number(p.is_repeat_offender) ? `<span class="badge badge-red">Repeat #${p.repeat_count}</span>` : `<span class="muted-sm">(#${p.repeat_count})</span>`}
          </td>
          <td data-label="Amount"><strong>${state.currency}${finalAmt}</strong></td>
          <td data-label="Status"><span class="badge ${badgeCls}">${esc(p.status.toUpperCase())}</span></td>
          <td data-label="Reviewed By">${esc(p.reviewed_by || '-')}</td>
          <td data-label="Actions">
            ${isManager
              ? `<div class="status-group">
                   <button class="btn-outline-sm" onclick="openPenaltyReview(${p.id})"><i class="fa-solid fa-pen-to-square"></i> Review</button>
                   <button class="btn-wa-sm" onclick="sendPenaltyWhatsApp(${p.id})" title="Send WhatsApp Alert from ${esc(waNum)}"><i class="fa-brands fa-whatsapp"></i> Send</button>
                 </div>`
              : (p.admin_notes ? `<span class="muted-sm">${esc(p.admin_notes)}</span>` : '-')}
          </td>
        </tr>
      `;
    }).join('')
    : `<tr><td colspan="8" class="muted-sm">No penalty records found.</td></tr>`;
}

window.sendPenaltyWhatsApp = async function (penaltyId) {
  try {
    const res = await api(`/api/penalties/${penaltyId}/whatsapp-send`, { method: 'POST', body: {} });
    showToast('WhatsApp penalty notice logged! Opening WhatsApp...');
    window.open(res.whatsapp_link, '_blank', 'noopener');
    await loadPenaltiesTab();
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById('penFilterStatus').addEventListener('change', loadPenaltiesTab);
document.getElementById('penFilterCategory').addEventListener('change', loadPenaltiesTab);

document.getElementById('manualPenaltyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/penalties', {
      method: 'POST',
      body: {
        employee_code: document.getElementById('mpEmpCode').value.trim(),
        category: document.getElementById('mpCategory').value,
        amount: Number(document.getElementById('mpAmount').value),
        reason: document.getElementById('mpReason').value.trim()
      }
    });
    e.target.reset();
    showToast('Penalty logged (Pending Admin Review)');
    await loadPenaltiesTab();
  } catch (err) {
    showToast(err.message);
  }
});

window.openPenaltyReview = function (penaltyId) {
  const p = state.penalties.find((item) => item.id === penaltyId);
  if (!p) return;
  openModal('Review & Approve Penalty', `
    <p><strong>Employee:</strong> ${esc(p.employee_name || p.employee_code)} (${esc(p.employee_code)})</p>
    <p><strong>Violation:</strong> ${esc(p.category.toUpperCase())} on ${esc(p.violation_date)}</p>
    <p class="muted-sm">${esc(p.reason)}</p>
    <div class="form-group">
      <label>Decision</label>
      <select id="revDecision">
        <option value="approve">Approve Standard Penalty (${state.currency}${p.amount})</option>
        <option value="adjust">Adjust / Correct Amount</option>
        <option value="waive">Waive / Dismiss Penalty (${state.currency}0)</option>
      </select>
    </div>
    <div class="form-group">
      <label>Corrected Amount (${state.currency})</label>
      <input type="number" id="revAmount" value="${p.adjusted_amount !== null ? p.adjusted_amount : p.amount}" min="0" />
    </div>
    <div class="form-group">
      <label>Admin Notes</label>
      <input type="text" id="revNotes" value="${esc(p.admin_notes || '')}" placeholder="Reason for approval, correction, or waiver..." />
    </div>
    <button type="button" class="btn-primary btn-full" onclick="submitPenaltyReview(${p.id})">Save Review Decision</button>
  `);
};

window.submitPenaltyReview = async function (penaltyId) {
  try {
    await api(`/api/penalties/${penaltyId}/review`, {
      method: 'PATCH',
      body: {
        decision: document.getElementById('revDecision').value,
        adjusted_amount: Number(document.getElementById('revAmount').value),
        admin_notes: document.getElementById('revNotes').value.trim()
      }
    });
    closeModal();
    showToast('Penalty review saved & employee notified');
    await loadPenaltiesTab();
  } catch (err) {
    showToast(err.message);
  }
};

/* ==================== EMPLOYEES & USERS TAB ==================== */
async function loadMembersAndUsersTab() {
  const [empRes, usrRes] = await Promise.all([api('/api/employees'), api('/api/auth/users')]);
  state.employees = empRes.employees || [];
  state.users = usrRes.users || [];

  document.getElementById('membersListBody').innerHTML = state.employees.map((m) => `
    <tr>
      <td data-label="ID"><strong>${esc(m.emp_code)}</strong></td>
      <td data-label="Name">
        <button type="button" class="emp-link-btn" onclick="openEmployeeProfileModal('${esc(m.emp_code)}')" title="View Employee Profile, Skills & Work History">
          ${esc(m.name)}
        </button>
        ${(Number(m.is_remote) || m.work_mode === 'online') ? '<span class="badge badge-purple" style="margin-left:5px;">Remote</span>' : ''}
        <div class="muted-sm">${esc(m.primary_skill || (Array.isArray(m.skills) && m.skills.length ? m.skills.join(', ') : ''))}</div>
      </td>
      <td data-label="Department">${esc(m.department)}</td>
      <td data-label="Designation">${esc(m.designation || 'Staff')} <span class="muted-sm">(${m.experience_years ?? 1}y)</span></td>
      <td data-label="Contact">${esc(m.phone || m.email || '-')}</td>
      <td data-label="Action">
        <div class="status-group">
          <button class="btn-outline-sm" onclick="openEmployeeProfileModal('${esc(m.emp_code)}')" title="Profile & AI Work History">
            <i class="fa-solid fa-id-card"></i> Profile
          </button>
          <button class="btn-outline-sm" onclick="openEditMemberModal('${esc(m.emp_code)}')">
            <i class="fa-solid fa-pen"></i> Edit
          </button>
          <button class="btn-danger-sm" onclick="deleteMember('${esc(m.emp_code)}')">
            <i class="fa-solid fa-trash"></i> Remove
          </button>
        </div>
      </td>
    </tr>
  `).join('');

  document.getElementById('usersTableBody').innerHTML = state.users.map((u) => `
    <tr>
      <td data-label="Username"><strong>${esc(u.username)}</strong></td>
      <td data-label="Full Name">${u.employee_code ? `<button type="button" class="emp-link-btn" onclick="openEmployeeProfileModal('${esc(u.employee_code)}')">${esc(u.full_name)}</button>` : esc(u.full_name)}</td>
      <td data-label="Role"><span class="badge badge-blue">${esc(u.role.toUpperCase())}</span></td>
      <td data-label="Emp ID">${esc(u.employee_code || '-')}</td>
      <td data-label="Last Login">${u.last_login ? esc(u.last_login.slice(0, 16).replace('T', ' ')) : 'Never'}</td>
      <td data-label="Status"><span class="badge ${Number(u.is_active) ? 'badge-green' : 'badge-red'}">${Number(u.is_active) ? 'Active' : 'Disabled'}</span></td>
      <td data-label="Action">
        <div class="status-group">
          <button class="btn-outline-sm" onclick="openResetUserPasswordModal(${u.id}, '${esc(u.username)}')">
            <i class="fa-solid fa-key"></i> Password
          </button>
          <button class="btn-outline-sm" onclick="toggleUserActive(${u.id}, ${Number(u.is_active) ? 'false' : 'true'})">
            ${Number(u.is_active) ? 'Disable' : 'Enable'}
          </button>
        </div>
      </td>
    </tr>
  `).join('');
}

window.openEditMemberModal = function (empCode) {
  const m = state.employees.find((e) => e.emp_code === empCode);
  if (!m) return;
  const skillStr = Array.isArray(m.skills) ? m.skills.join(', ') : '';
  openModal(`Edit Employee — ${m.name} (${m.emp_code})`, `
    <div class="form-row-2">
      <div class="form-group">
        <label>Full Name</label>
        <input type="text" id="edEmpName" value="${esc(m.name)}" required />
      </div>
      <div class="form-group">
        <label>Department</label>
        <input type="text" id="edEmpDept" list="aiDeptList" value="${esc(m.department)}" required />
      </div>
    </div>
    <div class="form-row-2">
      <div class="form-group">
        <label>Designation</label>
        <input type="text" id="edEmpDesig" value="${esc(m.designation || 'Employee')}" />
      </div>
      <div class="form-group">
        <label>Primary Skill</label>
        <input type="text" id="edEmpPrimarySkill" list="aiDeptList" value="${esc(m.primary_skill || '')}" />
      </div>
    </div>
    <div class="form-row-2">
      <div class="form-group">
        <label>Skills (comma-separated)</label>
        <input type="text" id="edEmpSkills" value="${esc(skillStr)}" />
      </div>
      <div class="form-group">
        <label>Experience (Years)</label>
        <input type="number" id="edEmpExp" min="0" max="50" step="0.5" value="${Number(m.experience_years ?? 1)}" />
      </div>
    </div>
    <div class="form-row-2">
      <div class="form-group">
        <label>WhatsApp / Phone Number</label>
        <input type="text" id="edEmpPhone" value="${esc(m.phone || '')}" placeholder="e.g. 9876543210" />
      </div>
      <div class="form-group">
        <label>Email</label>
        <input type="email" id="edEmpEmail" value="${esc(m.email || '')}" />
      </div>
    </div>
    <div class="form-row-2">
      <div class="form-group">
        <label>Attendance Mode</label>
        <select id="edEmpWorkMode">
          <option value="both" ${(!m.work_mode || m.work_mode === 'both') ? 'selected' : ''}>Both (Company Wi-Fi + Online GPS)</option>
          <option value="office" ${m.work_mode === 'office' ? 'selected' : ''}>Office Only (Company Wi-Fi Required)</option>
          <option value="online" ${m.work_mode === 'online' ? 'selected' : ''}>Online / Remote (Digital + GPS)</option>
        </select>
      </div>
      <div class="form-group" style="justify-content:flex-end;">
        <label class="checkbox-pill">
          <input type="checkbox" id="edEmpIsRemote" ${Number(m.is_remote) || m.work_mode === 'online' ? 'checked' : ''} />
          <span>Remote Digital Employee</span>
        </label>
      </div>
    </div>
    <button type="button" class="btn-primary btn-full" onclick="submitEditMember('${esc(m.emp_code)}')">Save Employee Details</button>
  `);
};

window.submitEditMember = async function (empCode) {
  try {
    await api(`/api/employees/${encodeURIComponent(empCode)}`, {
      method: 'PUT',
      body: {
        name: document.getElementById('edEmpName').value.trim(),
        department: document.getElementById('edEmpDept').value.trim(),
        designation: document.getElementById('edEmpDesig').value.trim(),
        primary_skill: document.getElementById('edEmpPrimarySkill').value.trim(),
        skills: document.getElementById('edEmpSkills').value.split(',').map((s) => s.trim()).filter(Boolean),
        experience_years: Number(document.getElementById('edEmpExp').value || 1),
        phone: document.getElementById('edEmpPhone').value.trim(),
        email: document.getElementById('edEmpEmail').value.trim(),
        work_mode: document.getElementById('edEmpWorkMode').value,
        is_remote: document.getElementById('edEmpIsRemote').checked
      }
    });
    closeModal();
    showToast('Employee updated successfully!');
    await loadMembersAndUsersTab();
  } catch (err) {
    showToast(err.message);
  }
};

window.openResetUserPasswordModal = function (userId, username) {
  openModal(`Change Password — ${username}`, `
    <p class="muted-sm">Set a new login password for account <strong>${esc(username)}</strong> (min 6 characters).</p>
    <div class="form-group">
      <label>New Password</label>
      <input type="password" id="resetTargetPw" placeholder="Enter new password" minlength="6" />
    </div>
    <button type="button" class="btn-primary btn-full" onclick="submitResetUserPassword(${userId})">Update Account Password</button>
  `);
};

window.submitResetUserPassword = async function (userId) {
  try {
    const pw = document.getElementById('resetTargetPw').value;
    await api(`/api/auth/users/${userId}`, {
      method: 'PATCH',
      body: { new_password: pw }
    });
    closeModal();
    showToast('Account password updated successfully!');
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById('addMemberForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const rawSkills = document.getElementById('memSkills')?.value || '';
    const primarySkill = document.getElementById('memPrimarySkill')?.value.trim() || document.getElementById('memDept').value.trim();
    const res = await api('/api/employees', {
      method: 'POST',
      body: {
        emp_code: document.getElementById('memId').value.trim(),
        name: document.getElementById('memName').value.trim(),
        department: document.getElementById('memDept').value.trim(),
        designation: document.getElementById('memDesig').value.trim(),
        primary_skill: primarySkill,
        skills: rawSkills.split(',').map((s) => s.trim()).filter(Boolean),
        experience_years: Number(document.getElementById('memExpYears')?.value || 1),
        is_remote: Boolean(document.getElementById('memIsRemote')?.checked),
        phone: document.getElementById('memPhone').value.trim(),
        email: document.getElementById('memEmail').value.trim(),
        work_mode: document.getElementById('memWorkMode').value,
        create_login: document.getElementById('memCreateLogin').checked,
        password: document.getElementById('memLoginPass').value || undefined
      }
    });
    e.target.reset();
    document.getElementById('memCreateLogin').checked = true;
    showToast(res.loginInfo
      ? `Employee added! Login created: ${res.loginInfo.username}`
      : 'Employee added successfully!');
    await loadMembersAndUsersTab();
  } catch (err) {
    showToast(err.message);
  }
});

window.deleteMember = async function (code) {
  try {
    const res = await api(`/api/employees/${encodeURIComponent(code)}`, { method: 'DELETE' });
    showToast(res.message);
    await loadMembersAndUsersTab();
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById('createUserForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/auth/users', {
      method: 'POST',
      body: {
        username: document.getElementById('uUsername').value.trim(),
        email: document.getElementById('uEmail').value.trim(),
        full_name: document.getElementById('uFullName').value.trim(),
        role: document.getElementById('uRole').value,
        employee_code: document.getElementById('uEmpCode').value.trim() || null,
        password: document.getElementById('uPassword').value
      }
    });
    e.target.reset();
    showToast('Portal user account created!');
    await loadMembersAndUsersTab();
  } catch (err) {
    showToast(err.message);
  }
});

window.toggleUserActive = async function (id, nextActive) {
  try {
    await api(`/api/auth/users/${id}`, { method: 'PATCH', body: { is_active: nextActive } });
    showToast('User status updated');
    await loadMembersAndUsersTab();
  } catch (err) {
    showToast(err.message);
  }
};

/* ==================== REPORTS & EXPORTS ==================== */
async function initReportsTab() {
  if (!document.getElementById('repFrom').value) {
    const d = state.selectedDate;
    document.getElementById('repFrom').value = d.slice(0, 8) + '01';
    document.getElementById('repTo').value = d;
  }
  await runReport();
}

async function runReport() {
  const kind = document.getElementById('repKind').value;
  const period = document.getElementById('repPeriod').value;
  const from = document.getElementById('repFrom').value;
  const to = document.getElementById('repTo').value;
  const status = document.getElementById('repStatusFilter').value;
  const q = document.getElementById('repSearch').value.trim();

  const params = new URLSearchParams({ period, date: state.selectedDate, q });
  if (period === 'custom' && from && to) {
    params.set('from', from);
    params.set('to', to);
  }

  if (kind === 'attendance') {
    if (status) params.set('status', status);
    const data = await api(`/api/reports/attendance?${params.toString()}`);
    state.reportData = { kind: 'attendance', ...data };
    document.getElementById('reportSectionTitle').textContent = `${period.toUpperCase()} Attendance Summary`;
    document.getElementById('reportRangeLabel').textContent = `${data.from} to ${data.to}`;

    document.getElementById('reportTableHead').innerHTML = `
      <tr>
        <th>ID</th><th>Name</th><th>Department</th><th>Present</th><th>Absent</th><th>Late</th><th>Worked Hrs</th><th>Attendance %</th>
      </tr>
    `;
    document.getElementById('reportTableBody').innerHTML = data.employeeSummary.map((r) => `
      <tr>
        <td data-label="ID"><strong>${esc(r.emp_code)}</strong></td>
        <td data-label="Name">${esc(r.name)}</td>
        <td data-label="Department">${esc(r.department)}</td>
        <td data-label="Present">${r.present}</td>
        <td data-label="Absent">${r.absent}</td>
        <td data-label="Late">${r.late}</td>
        <td data-label="Worked Hrs">${r.total_hours}h</td>
        <td data-label="Attendance %"><span class="pct-badge ${r.attendance_pct >= 75 ? 'pct-good' : 'pct-low'}">${r.attendance_pct}%</span></td>
      </tr>
    `).join('');
  } else {
    const data = await api(`/api/reports/safety?${params.toString()}`);
    state.reportData = { kind: 'safety', ...data };
    document.getElementById('reportSectionTitle').textContent = `${period.toUpperCase()} Safety & Vehicle Report`;
    document.getElementById('reportRangeLabel').textContent = `${data.from} to ${data.to}`;

    document.getElementById('reportTableHead').innerHTML = `
      <tr>
        <th>Date</th><th>Time</th><th>Employee</th><th>Vehicle</th><th>Check Type</th><th>Outcome</th><th>Guard</th>
      </tr>
    `;
    document.getElementById('reportTableBody').innerHTML = data.verifications.length
      ? data.verifications.map((v) => `
        <tr>
          <td data-label="Date">${esc(v.verification_date)}</td>
          <td data-label="Time">${esc(v.verification_time)}</td>
          <td data-label="Employee"><strong>${esc(v.employee_code)}</strong> ${esc(v.employee_name || '')}</td>
          <td data-label="Vehicle">${esc(v.vehicle_number)} (${esc(v.vehicle_type)})</td>
          <td data-label="Check">${esc(v.check_type.toUpperCase())}</td>
          <td data-label="Outcome"><span class="badge ${Number(v.compliant) ? 'badge-green' : 'badge-red'}">${esc(v.status_label)}</span></td>
          <td data-label="Guard">${esc(v.guard_name)}</td>
        </tr>
      `).join('')
      : `<tr><td colspan="7" class="muted-sm">No safety records in this period.</td></tr>`;
  }
}

document.getElementById('runReportBtn').addEventListener('click', runReport);
document.getElementById('repKind').addEventListener('change', runReport);
document.getElementById('repPeriod').addEventListener('change', runReport);

async function exportReportExcel() {
  if (typeof XLSX === 'undefined') return showToast('Excel library not loaded');
  if (!state.reportData) await initReportsTab();

  const d = state.reportData;
  let rows = [];
  let sheetName = 'Report';
  if (d.kind === 'attendance') {
    sheetName = 'AttendanceSummary';
    rows = d.employeeSummary.map((r) => ({
      'Employee ID': r.emp_code,
      Name: r.name,
      Department: r.department,
      Present: r.present,
      Absent: r.absent,
      Late: r.late,
      'Total Hours': r.total_hours,
      'Attendance %': `${r.attendance_pct}%`
    }));
  } else {
    sheetName = 'SafetyReport';
    rows = d.verifications.map((v) => ({
      Date: v.verification_date,
      Time: v.verification_time,
      'Employee ID': v.employee_code,
      Name: v.employee_name || '',
      Vehicle: v.vehicle_number,
      Type: v.vehicle_type,
      'Check Type': v.check_type,
      Outcome: v.status_label,
      Guard: v.guard_name
    }));
  }

  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  XLSX.writeFile(wb, `AttendX_${sheetName}_${d.from}_to_${d.to}.xlsx`);
  showToast('Excel report downloaded!');
}

document.getElementById('exportReportExcelBtn').addEventListener('click', exportReportExcel);
document.getElementById('exportExcelBtn').addEventListener('click', exportReportExcel);

document.getElementById('exportReportPdfBtn').addEventListener('click', async () => {
  if (!window.jspdf) return showToast('PDF library not loaded');
  if (!state.reportData) await initReportsTab();
  const d = state.reportData;
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ orientation: 'landscape' });

  doc.setFontSize(16);
  doc.text(`${state.officeSettings?.company_name || 'AttendX Pro'} — ${d.kind.toUpperCase()} REPORT`, 14, 16);
  doc.setFontSize(10);
  doc.text(`Period: ${d.from} to ${d.to} | Generated: ${new Date().toLocaleString()}`, 14, 23);

  if (d.kind === 'attendance') {
    doc.autoTable({
      startY: 28,
      head: [['ID', 'Name', 'Department', 'Present', 'Absent', 'Late', 'Worked Hrs', 'Attendance %']],
      body: d.employeeSummary.map((r) => [r.emp_code, r.name, r.department, r.present, r.absent, r.late, `${r.total_hours}h`, `${r.attendance_pct}%`])
    });
  } else {
    doc.autoTable({
      startY: 28,
      head: [['Date', 'Time', 'Emp ID', 'Name', 'Vehicle', 'Check', 'Outcome', 'Guard']],
      body: d.verifications.map((v) => [v.verification_date, v.verification_time, v.employee_code, v.employee_name || '', v.vehicle_number, v.check_type, v.status_label, v.guard_name])
    });
  }

  doc.save(`AttendX_${d.kind}_Report_${d.from}.pdf`);
  showToast('PDF report downloaded!');
});

document.getElementById('printReportBtn').addEventListener('click', () => window.print());

/* ==================== SETTINGS, AUDIT & BACKUPS ==================== */
async function loadSettingsTab() {
  const [setRes, backupRes, auditRes] = await Promise.all([
    api('/api/settings'),
    api('/api/backups'),
    api('/api/audit-logs')
  ]);
  const s = setRes.settings;
  document.getElementById('setCompanyName').value = s.company_name;
  document.getElementById('setTimezone').value = s.timezone;
  document.getElementById('setStartTime').value = s.office_start_time;
  document.getElementById('setEndTime').value = s.office_end_time;
  document.getElementById('setGraceMin').value = s.grace_period_minutes;
  document.getElementById('setWifiLabel').value = s.office_wifi_label;
  document.getElementById('setEnforceNet').checked = Boolean(s.enforce_office_network);
  document.getElementById('setStrictWifiOnly').checked = Boolean(s.strict_wifi_only);
  document.getElementById('setAuthorizedIps').value = (s.authorized_ips_list || []).join('\n');
  document.getElementById('detectedIpLabel').textContent = setRes.your_ip || 'unknown';
  document.getElementById('setCurrency').value = s.currency_symbol;
  document.getElementById('setLatePenalty').value = s.late_penalty_amount;
  document.getElementById('setHelmetPenalty').value = s.helmet_penalty_amount;
  document.getElementById('setSeatbeltPenalty').value = s.seatbelt_penalty_amount;
  document.getElementById('setRepeatThreshold').value = s.repeat_violation_threshold;
  document.getElementById('setCompanyWaNumber').value = s.company_whatsapp_number || '9104630598';
  document.getElementById('setAutoWaiveFirst').checked = Boolean(s.auto_waive_first_penalty);
  document.getElementById('setWaSecond').checked = Boolean(s.whatsapp_on_second_penalty);
  document.getElementById('setWaThird').checked = Boolean(s.whatsapp_on_third_penalty);
  document.getElementById('setWorkingDays').value = s.working_days || 'Mon,Tue,Wed,Thu,Fri,Sat';
  document.getElementById('setAutoAbsentTime').value = s.auto_mark_absent_after || '12:00';
  document.getElementById('setAutoCheckoutTime').value = s.auto_checkout_time || '19:30';
  document.getElementById('setAutoAbsentEnabled').checked = Boolean(s.auto_mark_absent_enabled);
  document.getElementById('setAutoCheckoutEnabled').checked = Boolean(s.auto_checkout_enabled);
  document.getElementById('setWebhookUrl').value = s.webhook_url || '';
  document.getElementById('setEmailEnabled').checked = Boolean(s.email_enabled);
  document.getElementById('setWhatsappEnabled').checked = Boolean(s.whatsapp_enabled);

  document.getElementById('backupsList').innerHTML = backupRes.backups.length
    ? backupRes.backups.map((b) => `
      <div class="feed-item">
        <div>
          <strong>${esc(b.filename)}</strong>
          <p>${esc(b.record_summary)} • ${Math.round((b.size_bytes || 0) / 1024)} KB</p>
        </div>
        <a class="btn-outline-sm" style="text-decoration:none;" href="/api/backups/${encodeURIComponent(b.filename)}/download">Download</a>
      </div>
    `).join('')
    : `<p class="muted-sm">No manual backups created yet.</p>`;

  document.getElementById('auditLogsList').innerHTML = auditRes.logs.slice(0, 30).map((l) => `
    <div class="feed-item">
      <div>
        <strong>${esc(l.action)} (${esc(l.username)})</strong>
        <p>${esc(l.details)} • IP: ${esc(l.ip_address || '-')}</p>
      </div>
      <span class="muted-sm">${esc(l.created_at.slice(0, 16).replace('T', ' '))}</span>
    </div>
  `).join('');
}

document.getElementById('addMyIpBtn').addEventListener('click', async () => {
  try {
    await authorizeCurrentOfficeWifi('exact');
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('addMySubnetBtn')?.addEventListener('click', async () => {
  try {
    await authorizeCurrentOfficeWifi('subnet');
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const ips = document.getElementById('setAuthorizedIps').value.split('\n').map((s) => s.trim()).filter(Boolean);
    const res = await api('/api/settings', {
      method: 'PUT',
      body: {
        company_name: document.getElementById('setCompanyName').value.trim(),
        timezone: document.getElementById('setTimezone').value.trim(),
        office_start_time: document.getElementById('setStartTime').value,
        office_end_time: document.getElementById('setEndTime').value,
        grace_period_minutes: Number(document.getElementById('setGraceMin').value),
        office_wifi_label: document.getElementById('setWifiLabel').value.trim(),
        enforce_office_network: document.getElementById('setEnforceNet').checked,
        strict_wifi_only: document.getElementById('setStrictWifiOnly').checked,
        authorized_ips_list: ips,
        currency_symbol: document.getElementById('setCurrency').value.trim() || '₹',
        late_penalty_amount: Number(document.getElementById('setLatePenalty').value),
        helmet_penalty_amount: Number(document.getElementById('setHelmetPenalty').value),
        seatbelt_penalty_amount: Number(document.getElementById('setSeatbeltPenalty').value),
        repeat_violation_threshold: Number(document.getElementById('setRepeatThreshold').value),
        company_whatsapp_number: document.getElementById('setCompanyWaNumber').value.trim() || '9104630598',
        auto_waive_first_penalty: document.getElementById('setAutoWaiveFirst').checked,
        whatsapp_on_second_penalty: document.getElementById('setWaSecond').checked,
        whatsapp_on_third_penalty: document.getElementById('setWaThird').checked,
        working_days: document.getElementById('setWorkingDays').value.trim() || 'Mon,Tue,Wed,Thu,Fri,Sat',
        auto_mark_absent_after: document.getElementById('setAutoAbsentTime').value || '12:00',
        auto_checkout_time: document.getElementById('setAutoCheckoutTime').value || '19:30',
        auto_mark_absent_enabled: document.getElementById('setAutoAbsentEnabled').checked,
        auto_checkout_enabled: document.getElementById('setAutoCheckoutEnabled').checked,
        webhook_url: document.getElementById('setWebhookUrl').value.trim(),
        email_enabled: document.getElementById('setEmailEnabled').checked,
        whatsapp_enabled: document.getElementById('setWhatsappEnabled').checked
      }
    });
    state.officeSettings = res.settings;
    state.currency = res.settings.currency_symbol;
    document.getElementById('brandCompanyName').textContent = res.settings.company_name;
    showToast('Settings saved successfully!');
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('createBackupBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/backups', { method: 'POST', body: {} });
    showToast(`Backup created: ${res.backup.filename}`);
    await loadSettingsTab();
  } catch (err) {
    showToast(err.message);
  }
});

/* ==================== REAL-TIME CROSS-DEVICE SYNC & NOTIFICATIONS ==================== */
let notifPollTimer = null;
let syncDebounceTimer = null;
let lastSyncAt = 0;

function scheduleLiveTabSync(force = false) {
  if (!state.user || document.hidden) return;
  const syncableTabs = ['dashboardTab', 'markTab', 'safetyTab', 'penaltiesTab', 'aiTasksTab', 'myWorkTab', 'remoteHubTab', 'gpsAttendanceTab', 'adminGpsTab', 'documentsTab'];
  if (!syncableTabs.includes(state.activeTab)) return;
  const now = Date.now();
  if (!force && now - lastSyncAt < 2000) return;

  clearTimeout(syncDebounceTimer);
  syncDebounceTimer = setTimeout(() => {
    lastSyncAt = Date.now();
    loadActiveTabData();
    refreshNotifications();
  }, 220);
}

function startNotificationPolling(intervalMs = 5000) {
  if (notifPollTimer) return;
  notifPollTimer = setInterval(() => {
    if (state.user && !document.hidden) {
      refreshNotifications();
      if (['dashboardTab', 'markTab', 'safetyTab', 'penaltiesTab', 'aiTasksTab', 'myWorkTab', 'remoteHubTab'].includes(state.activeTab)) {
        lastSyncAt = Date.now();
        loadActiveTabData();
      }
    }
  }, intervalMs);
}

window.addEventListener('focus', () => scheduleLiveTabSync(false));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) scheduleLiveTabSync(false);
});

function connectNotificationStream() {
  if (state.eventSource) state.eventSource.close();
  // Use fast 5s polling on serverless deployments (vercel.app) to keep phone & laptop synced
  if (location.hostname.endsWith('.vercel.app')) {
    startNotificationPolling(5000);
    return;
  }
  // Safety-net background poll (12s) alongside SSE so devices never drift out of sync
  startNotificationPolling(12000);
  try {
    let errors = 0;
    const es = new EventSource('/api/notifications/stream');
    es.addEventListener('notification', (ev) => {
      errors = 0;
      const n = JSON.parse(ev.data);
      state.notifications.unshift(n);
      renderNotificationsUI();
      showToast(`${n.title}: ${n.message}`, 4500);
      if (state.activeTab === 'dashboardTab') renderRecentDashboardFeed();
      scheduleLiveTabSync(true);
    });
    es.addEventListener('sync', () => {
      errors = 0;
      scheduleLiveTabSync(true);
    });
    es.onerror = () => {
      errors += 1;
      if (errors >= 2) {
        es.close();
        state.eventSource = null;
        if (notifPollTimer) {
          clearInterval(notifPollTimer);
          notifPollTimer = null;
        }
        startNotificationPolling(5000);
      }
    };
    state.eventSource = es;
  } catch {
    startNotificationPolling(5000);
  }
}

async function refreshNotifications() {
  if (!state.user) return;
  try {
    const res = await api('/api/notifications');
    state.notifications = res.notifications || [];
    renderNotificationsUI();
  } catch {}
}

function renderNotificationsUI() {
  const unread = state.notifications.filter((n) => Number(n.is_read) === 0).length;
  const badge = document.getElementById('notifBadgeCount');
  badge.textContent = unread > 99 ? '99+' : String(unread);
  badge.classList.toggle('hidden', unread === 0);

  const body = document.getElementById('notifDrawerBody');
  body.innerHTML = state.notifications.length
    ? state.notifications.map((n) => `
      <div class="feed-item" style="${Number(n.is_read) ? 'opacity:0.72;' : 'border-color:var(--primary);'}">
        <div>
          <strong>${esc(n.title)}</strong>
          <p>${esc(n.message)}</p>
          <span class="muted-sm">${esc(n.created_at.slice(0, 19).replace('T', ' '))}</span>
        </div>
        ${!Number(n.is_read) ? `<button class="btn-outline-sm" onclick="markNotifRead(${n.id})">Read</button>` : ''}
      </div>
    `).join('')
    : `<p class="muted-sm">No notifications yet.</p>`;
}

window.markNotifRead = async function (id) {
  await api(`/api/notifications/${id}/read`, { method: 'PATCH' });
  const item = state.notifications.find((n) => n.id === id);
  if (item) item.is_read = 1;
  renderNotificationsUI();
};

function openNotifDrawer() {
  document.getElementById('notifDrawer').classList.remove('hidden');
}
document.getElementById('notifBellBtn').addEventListener('click', openNotifDrawer);
document.getElementById('closeNotifDrawerBtn').addEventListener('click', () => {
  document.getElementById('notifDrawer').classList.add('hidden');
});
document.getElementById('markAllNotifsReadBtn').addEventListener('click', async () => {
  await api('/api/notifications/read-all', { method: 'POST' });
  state.notifications.forEach((n) => (n.is_read = 1));
  renderNotificationsUI();
});

/* ==================== MODAL & ACCOUNT PASSWORD ==================== */
function openModal(title, html, opts = {}) {
  const card = document.querySelector('#modalOverlay .modal-card');
  if (card) card.classList.toggle('modal-wide', Boolean(opts && opts.wide));
  document.getElementById('modalTitle').textContent = title;
  document.getElementById('modalBody').innerHTML = html;
  document.getElementById('modalOverlay').classList.remove('hidden');
}
function closeModal() {
  document.getElementById('modalOverlay').classList.add('hidden');
}
document.getElementById('closeModalBtn').addEventListener('click', closeModal);
document.getElementById('modalOverlay').addEventListener('click', (e) => {
  if (e.target.id === 'modalOverlay') closeModal();
});

const openChangePasswordModal = () => {
  openModal('Account Security — Change Password', `
    <p class="muted-sm">Signed in as <strong>${esc(state.user.full_name)}</strong> (${esc(state.user.username)})</p>
    <div class="form-group">
      <label>Current Password</label>
      <input type="password" id="cpCurrent" placeholder="Current password" />
    </div>
    <div class="form-group">
      <label>New Password (min 6 chars)</label>
      <input type="password" id="cpNew" placeholder="New password" />
    </div>
    <button type="button" class="btn-primary btn-full" onclick="submitPasswordChange()">Update Password</button>
  `);
};

document.getElementById('openAccountModalBtn').addEventListener('click', openChangePasswordModal);
document.getElementById('sidebarChangePasswordBtn').addEventListener('click', openChangePasswordModal);
document.getElementById('empChangePasswordBtn')?.addEventListener('click', openChangePasswordModal);

document.getElementById('inlineChangePasswordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/auth/change-password', {
      method: 'POST',
      body: {
        currentPassword: document.getElementById('inlineCpCurrent').value,
        newPassword: document.getElementById('inlineCpNew').value
      }
    });
    e.target.reset();
    showToast('Your password has been updated!');
  } catch (err) {
    showToast(err.message);
  }
});

window.submitPasswordChange = async function () {
  try {
    await api('/api/auth/change-password', {
      method: 'POST',
      body: {
        currentPassword: document.getElementById('cpCurrent').value,
        newPassword: document.getElementById('cpNew').value
      }
    });
    closeModal();
    showToast('Password updated successfully!');
  } catch (err) {
    showToast(err.message);
  }
};

/* ==================== INIT ==================== */
bootstrapSession();
