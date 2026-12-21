/* ==================== AI WORKSPACE, TASKS, PROJECTS, PROFILE & DOCS ==================== */
(function () {
  const aiState = {
    meta: { departments: [], projects: [] },
    subTab: 'board',
    page: 1,
    limit: 12,
    tasks: [],
    pagination: { page: 1, total_pages: 1, total: 0 },
    analytics: null,
    projects: [],
    myDashboard: null,
    documents: [],
    deptChart: null
  };

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      if (!file) return resolve(null);
      if (file.size > 2.5 * 1024 * 1024) {
        return reject(new Error('File exceeds maximum size of 2.5 MB.'));
      }
      const reader = new FileReader();
      reader.onload = () => resolve({
        name: file.name,
        type: file.type || 'application/octet-stream',
        size: file.size,
        data: reader.result
      });
      reader.onerror = () => reject(new Error('Failed to read selected file.'));
      reader.readAsDataURL(file);
    });
  }

  function triggerBase64Download(fileName, base64Data, mime = 'application/octet-stream') {
    if (!base64Data) return showToast('No file content available.');
    const href = String(base64Data).startsWith('data:')
      ? base64Data
      : `data:${mime};base64,${base64Data}`;
    const a = document.createElement('a');
    a.href = href;
    a.download = fileName || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function formatShortDt(iso) {
    if (!iso) return '-';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return String(iso).slice(0, 16).replace('T', ' ');
    try {
      return new Intl.DateTimeFormat('en-IN', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
      }).format(new Date(ms));
    } catch {
      return String(iso).slice(0, 16).replace('T', ' ');
    }
  }

  function formatDurationMin(mins) {
    const m = Math.max(0, Math.round(Number(mins || 0)));
    if (!m) return '0m';
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return h > 0 ? (rem > 0 ? `${h}h ${rem}m` : `${h}h`) : `${rem}m`;
  }

  function formatTaskStatusBadge(status) {
    const map = {
      pending: ['badge-muted', 'Pending'],
      in_progress: ['badge-blue', 'In Progress'],
      under_review: ['badge-purple', 'Under Review'],
      flagged: ['badge-red', 'AI Flagged (>30%)'],
      approved: ['badge-green', 'Approved'],
      needs_revision: ['badge-amber', 'Needs Revision'],
      rejected: ['badge-red', 'Rejected']
    };
    const [cls, label] = map[status] || ['badge-muted', status || 'Unknown'];
    return `<span class="badge ${cls}">${esc(label)}</span>`;
  }

  function formatPriorityBadge(priority) {
    const map = {
      urgent: 'badge-red',
      high: 'badge-amber',
      medium: 'badge-blue',
      low: 'badge-muted'
    };
    return `<span class="badge ${map[priority] || 'badge-muted'}">${esc((priority || 'medium').toUpperCase())}</span>`;
  }

  function renderEmployeeCompletionBadge(t) {
    const subCount = Number(t?.submission_count || (t?.latest_submission ? 1 : 0));
    const isApproved = t?.status === 'approved';
    const isDone = Boolean(t?.employee_done || subCount > 0 || t?.actual_completed_at || isApproved);
    if (isApproved) {
      return `<span class="emp-completion-pill done"><i class="fa-solid fa-circle-check"></i> Task Done &amp; Approved</span>`;
    }
    if (isDone) {
      return `<span class="emp-completion-pill submitted"><i class="fa-solid fa-cloud-arrow-up"></i> Submitted (${subCount || 1}x)</span>`;
    }
    return `<span class="emp-completion-pill pending"><i class="fa-solid fa-hourglass-half"></i> Not Done Yet</span>`;
  }

  function empLinkHtml(empCode, name) {
    if (!empCode) return esc(name || '-');
    if (isManagerRole(state.user?.role)) {
      return `<button type="button" class="emp-link-btn" onclick="openEmployeeProfileModal('${esc(empCode)}')">${esc(name || empCode)}</button>`;
    }
    return `<strong>${esc(name || empCode)}</strong>`;
  }

  function fillDepartmentSelects(depts = []) {
    const opts = depts.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
    const tskDept = document.getElementById('tskDept');
    if (tskDept && !tskDept.options.length) {
      tskDept.innerHTML = opts;
    }
    const prjDept = document.getElementById('prjDept');
    if (prjDept && !prjDept.options.length) {
      prjDept.innerHTML = opts;
    }
    const docDept = document.getElementById('docDept');
    if (docDept && !docDept.options.length) {
      docDept.innerHTML = `<option value="General">General</option>${opts}`;
    }
    const filterDept = document.getElementById('aiFilterDept');
    if (filterDept) {
      const prev = filterDept.value;
      filterDept.innerHTML = `<option value="">All Departments</option>${opts}`;
      if (prev) filterDept.value = prev;
    }
  }

  function fillProjectSelects(projects = []) {
    const opts = projects.map((p) => `<option value="${p.id}">${esc(p.name)} (${esc(p.department)})</option>`).join('');
    const tskPrj = document.getElementById('tskProject');
    if (tskPrj) {
      const prev = tskPrj.value;
      tskPrj.innerHTML = `<option value="">No Specific Project</option>${opts}`;
      if (prev) tskPrj.value = prev;
    }
    const filterPrj = document.getElementById('aiFilterProject');
    if (filterPrj) {
      const prev = filterPrj.value;
      filterPrj.innerHTML = `<option value="">All Projects</option>${opts}`;
      if (prev) filterPrj.value = prev;
    }
  }

  function fillEmployeePickers(employees = []) {
    const opts = employees.map((e) => {
      const remoteTag = (Number(e.is_remote) || e.work_mode === 'online') ? ' [Remote]' : '';
      return `<option value="${esc(e.emp_code)}">${esc(e.name)} (#${esc(e.emp_code)} • ${esc(e.primary_skill || e.department)}${remoteTag})</option>`;
    }).join('');
    const a = document.getElementById('tskAssignees');
    if (a) a.innerHTML = opts;
    const m = document.getElementById('prjMembers');
    if (m) m.innerHTML = opts;
  }

  function defaultTaskDeadlineValue() {
    const d = new Date(Date.now() + 24 * 3600000);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }

  /* ==================== SUB-TABS & TASK BOARD (ADMIN/MANAGER) ==================== */
  document.querySelectorAll('#aiSubTabBar .mode-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      aiState.subTab = btn.dataset.aisub;
      document.querySelectorAll('#aiSubTabBar .mode-tab').forEach((b) => b.classList.toggle('active', b === btn));
      document.getElementById('aiSubViewBoard')?.classList.toggle('hidden', aiState.subTab !== 'board');
      document.getElementById('aiSubViewAssign')?.classList.toggle('hidden', aiState.subTab !== 'assign');
      document.getElementById('aiSubViewProjects')?.classList.toggle('hidden', aiState.subTab !== 'projects');
      document.getElementById('aiSubViewAnalytics')?.classList.toggle('hidden', aiState.subTab !== 'analytics');
    });
  });

  window.loadAiTasksTab = async function () {
    const search = document.getElementById('aiTaskSearch')?.value.trim() || '';
    const dept = document.getElementById('aiFilterDept')?.value || '';
    const projectId = document.getElementById('aiFilterProject')?.value || '';
    const status = document.getElementById('aiFilterStatus')?.value || '';
    const priority = document.getElementById('aiFilterPriority')?.value || '';

    const params = new URLSearchParams({ page: String(aiState.page), limit: String(aiState.limit) });
    if (search) params.set('q', search);
    if (dept) params.set('department', dept);
    if (projectId) params.set('project_id', projectId);
    if (status) params.set('status', status);
    if (priority) params.set('priority', priority);

    const [metaRes, tasksRes, analyticsRes, projectsRes, empRes, rulesRes] = await Promise.all([
      api('/api/tasks/meta'),
      api(`/api/tasks?${params.toString()}`),
      api('/api/tasks/admin-analytics'),
      api('/api/projects'),
      state.employees.length ? Promise.resolve({ employees: state.employees }) : api('/api/employees'),
      api('/api/tasks/auto-rules').catch(() => ({ rules: [] }))
    ]);

    aiState.meta = metaRes;
    aiState.tasks = tasksRes.tasks || [];
    aiState.pagination = tasksRes.pagination || { page: 1, total_pages: 1, total: 0 };
    aiState.analytics = analyticsRes;
    aiState.projects = projectsRes.projects || [];
    if (empRes?.employees) state.employees = empRes.employees;

    fillDepartmentSelects(metaRes.departments || []);
    fillProjectSelects(metaRes.projects || []);
    fillEmployeePickers(state.employees || []);
    const dl = document.getElementById('tskDeadline');
    if (dl && !dl.value) dl.value = defaultTaskDeadlineValue();

    renderAiAnalyticsKpis(analyticsRes);
    renderAiTasksBoard();
    renderProjectsList();
    renderAnalyticsSubView(analyticsRes);
    renderAutoTaskRules(rulesRes.rules || []);
  };

  function renderAiAnalyticsKpis(a) {
    const wrap = document.getElementById('aiAnalyticsKpis');
    if (!wrap || !a) return;
    const wf = a.workforce || {};
    const tk = a.tasks || {};
    const ai = a.ai_verification_stats || {};
    wrap.innerHTML = `
      <div class="stat-card blue"><div class="stat-icon"><i class="fa-solid fa-users"></i></div><div><span>Online / On-Site Staff</span><h3>${wf.remote_employees || 0} / ${wf.onsite_employees || 0}</h3></div></div>
      <div class="stat-card purple"><div class="stat-icon"><i class="fa-solid fa-list-check"></i></div><div><span>Assigned / Completed</span><h3>${tk.total || 0} / ${tk.completed || 0}</h3></div></div>
      <div class="stat-card amber"><div class="stat-icon"><i class="fa-solid fa-hourglass-half"></i></div><div><span>Review / Delayed</span><h3>${tk.awaiting_approval || 0} / ${tk.delayed || 0}</h3></div></div>
      <div class="stat-card green"><div class="stat-icon"><i class="fa-solid fa-shield-check"></i></div><div><span>70/30 Policy Compliance</span><h3>${ai.policy_compliance_rate ?? 100}%</h3></div></div>
    `;
  }

  function renderTaskCardHtml(t, { employeeMode = false } = {}) {
    const scoreBadge = t.latest_score !== null && t.latest_score !== undefined
      ? `<span class="badge ${t.latest_score >= 75 ? 'badge-green' : t.latest_score >= 55 ? 'badge-amber' : 'badge-red'}">AI Score: ${t.latest_score}/100</span>`
      : '';
    const delayedBadge = t.is_delayed && t.status !== 'approved'
      ? `<span class="badge badge-red"><i class="fa-solid fa-clock"></i> Delayed</span>`
      : '';
    const remoteBadge = t.is_remote_task
      ? `<span class="badge badge-purple"><i class="fa-solid fa-laptop-code"></i> Remote</span>`
      : '';
    const windowBadge = t.upload_window_hours > 0
      ? `<span class="badge ${t.upload_window_expired ? 'badge-amber' : 'badge-muted'}"><i class="fa-solid fa-hourglass-end"></i> ${t.upload_window_hours}h Lock${t.upload_window_expired ? ' Expired' : ''}</span>`
      : '';
    const lockBadge = t.effective_upload_locked
      ? `<span class="badge badge-red"><i class="fa-solid fa-lock"></i> Upload Locked (${t.late_task_strikes || 0}/2 Used)</span>`
      : (t.late_task_strikes > 0 ? `<span class="badge badge-amber">Late Strikes: ${t.late_task_strikes}/2</span>` : '');
    const flagged = t.status === 'flagged' || t.latest_ai_status === 'flagged';

    return `
      <div class="ai-task-card ${flagged || t.effective_upload_locked ? 'flagged' : ''}">
        <div class="ai-task-top">
          <div>
            <div class="muted-sm">${esc(t.task_code)} &bull; ${esc(t.department)}${t.project_name ? ` &bull; ${esc(t.project_name)}` : ''}</div>
            <h4 class="ai-task-title" onclick="openTaskDetailModal(${t.id})">${esc(t.title)}</h4>
          </div>
          ${formatTaskStatusBadge(t.status)}
        </div>
        <div class="ai-task-meta-row">
          ${renderEmployeeCompletionBadge(t)}
          ${formatPriorityBadge(t.priority)}
          ${remoteBadge}
          ${delayedBadge}
          ${windowBadge}
          ${lockBadge}
          ${scoreBadge}
          <span class="skill-chip">${esc(t.required_skill || t.department)}</span>
        </div>
        ${t.effective_upload_locked ? `<div class="muted-sm" style="color:#f87171;"><strong><i class="fa-solid fa-ban"></i> Locked after ${t.upload_window_hours || 24}h window:</strong> Max 2 late chances exceeded (3rd late attempt blocked &amp; email alert sent).</div>` : ''}
        <div class="muted-sm">
          Assignee: ${empLinkHtml(t.assigned_to_code, t.assigned_to_name)} (#${esc(t.assigned_to_code)})
          &bull; Deadline: <strong>${esc(formatShortDt(t.deadline_at))}</strong>
          ${t.last_submitted_at ? ` &bull; Submitted: <strong>${esc(formatShortDt(t.last_submitted_at))}</strong>` : ''}
          ${t.last_file_name ? ` &bull; File: <strong>${esc(t.last_file_name)}</strong>` : ''}
        </div>
        <div>
          <div class="ai-task-meta-row" style="justify-content:space-between;margin-bottom:4px;">
            <span class="muted-sm">Progress: <strong>${t.progress_pct || 0}%</strong> (${t.time_spent_minutes || 0}m spent)</span>
            <span class="muted-sm">Est: ${t.expected_hours || 4}h</span>
          </div>
          <div class="ai-progress-track"><div class="ai-progress-fill" style="width:${Math.min(100, t.progress_pct || 0)}%"></div></div>
        </div>
        <div class="ai-task-actions">
          <button type="button" class="btn-outline-sm" onclick="openTaskDetailModal(${t.id})">
            <i class="fa-solid fa-magnifying-glass-chart"></i> ${isManagerRole(state.user?.role) && !employeeMode ? 'Inspect & Review' : 'Details & AI'}
          </button>
          ${t.status !== 'approved' && !t.effective_upload_locked ? `
            <button type="button" class="btn-outline-sm" onclick="openTaskProgressModal(${t.id})">
              <i class="fa-solid fa-sliders"></i> Progress
            </button>
            <button type="button" class="btn-primary" style="padding:6px 10px;font-size:12px;" onclick="openSubmitWorkModal(${t.id})">
              <i class="fa-solid fa-upload"></i> Submit Work
            </button>` : ''}
          ${t.effective_upload_locked && isEmployeeRole(state.user?.role) ? `
            <button type="button" class="btn-outline-sm" disabled title="Locked after 3rd late strike">
              <i class="fa-solid fa-lock"></i> Locked
            </button>` : ''}
          ${isManagerRole(state.user?.role) && !employeeMode && t.effective_upload_locked ? `
            <button type="button" class="btn-amber-sm" onclick="unlockTaskUpload(${t.id})">
              <i class="fa-solid fa-unlock"></i> Unlock Upload
            </button>` : ''}
          ${isManagerRole(state.user?.role) && !employeeMode && t.status !== 'approved' ? `
            <button type="button" class="btn-outline-sm" onclick="openReassignTaskModal(${t.id})">
              <i class="fa-solid fa-right-left"></i> Reassign
            </button>` : ''}
        </div>
      </div>
    `;
  }

  function renderAiTasksBoard() {
    const grid = document.getElementById('aiTasksBoardList');
    if (!grid) return;
    grid.innerHTML = aiState.tasks.length
      ? aiState.tasks.map((t) => renderTaskCardHtml(t)).join('')
      : `<div class="card-box form-pad"><p class="muted-sm" style="margin:0;">No tasks found for current filters. Create one under <strong>AI Task Assign</strong>.</p></div>`;

    const pag = document.getElementById('aiTasksPagination');
    if (pag) {
      const p = aiState.pagination;
      pag.innerHTML = p.total_pages > 1 ? `
        <button type="button" class="btn-outline-sm" ${p.page <= 1 ? 'disabled' : ''} onclick="aiChangePage(${p.page - 1})">Prev</button>
        <span class="muted-sm">Page ${p.page} of ${p.total_pages} (${p.total} tasks)</span>
        <button type="button" class="btn-outline-sm" ${p.page >= p.total_pages ? 'disabled' : ''} onclick="aiChangePage(${p.page + 1})">Next</button>
      ` : `<span class="muted-sm">${p.total} task(s)</span>`;
    }
  }

  window.aiChangePage = function (nextPage) {
    aiState.page = Math.max(1, nextPage);
    window.loadAiTasksTab();
  };

  ['aiTaskSearch', 'aiFilterDept', 'aiFilterProject', 'aiFilterStatus', 'aiFilterPriority'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener(id === 'aiTaskSearch' ? 'input' : 'change', () => {
        aiState.page = 1;
        window.loadAiTasksTab();
      });
    }
  });
  document.getElementById('aiRefreshBtn')?.addEventListener('click', () => window.loadAiTasksTab());

  async function runAiRecommendationPreview() {
    const department = document.getElementById('tskDept')?.value || '';
    const skill = document.getElementById('tskSkill')?.value.trim() || department;
    const res = await api(`/api/tasks/recommend?department=${encodeURIComponent(department)}&skill=${encodeURIComponent(skill)}`);
    const box = document.getElementById('aiRecommendResults');
    if (!box) return res;
    if (!res.candidates?.length) {
      box.innerHTML = `<p class="muted-sm">No active employees found to rank.</p>`;
      return res;
    }
    box.innerHTML = res.candidates.slice(0, 8).map((c, idx) => `
      <div class="ai-rec-card ${idx === 0 ? 'top' : ''}">
        <div class="ai-task-top">
          <div>
            <strong>${idx === 0 ? '<i class="fa-solid fa-star"></i> Best Match: ' : `#${idx + 1} `}${esc(c.name)} (#${esc(c.emp_code)})</strong>
            <div class="muted-sm">${esc(c.department)} &bull; Exp: ${c.experience_years}y &bull; Perf: ${c.performance_score}/100</div>
          </div>
          <span class="badge ${c.overloaded ? 'badge-red' : idx === 0 ? 'badge-green' : 'badge-blue'}">${c.match_score}% Match</span>
        </div>
        <div class="muted-sm" style="margin:6px 0;">${esc(c.reason)}</div>
        <button type="button" class="btn-outline-sm" onclick="selectRecommendedEmployee('${esc(c.emp_code)}')">
          <i class="fa-solid fa-check"></i> Select ${esc(c.name)}
        </button>
      </div>
    `).join('');
    return res;
  }

  window.selectRecommendedEmployee = function (empCode) {
    const sel = document.getElementById('tskAssignees');
    if (!sel) return;
    Array.from(sel.options).forEach((o) => {
      if (o.value === empCode) o.selected = true;
    });
    showToast(`Selected #${empCode} for assignment!`);
  };

  document.getElementById('aiRecommendBtn')?.addEventListener('click', () => {
    runAiRecommendationPreview().catch((err) => showToast(err.message));
  });

  async function submitCreateTask(autoAssign = false) {
    const title = document.getElementById('tskTitle').value.trim();
    if (!title) return showToast('Enter a task title first.');
    const department = document.getElementById('tskDept').value;
    const requiredSkill = document.getElementById('tskSkill').value.trim() || department;
    const selectedCodes = Array.from(document.getElementById('tskAssignees').selectedOptions).map((o) => o.value);
    if (!autoAssign && !selectedCodes.length) {
      return showToast('Select at least one employee or click AI Auto-Assign.');
    }

    const fileInput = document.getElementById('tskRefFile');
    const fileObj = fileInput?.files?.[0] ? await readFileAsBase64(fileInput.files[0]) : null;
    const deadlineRaw = document.getElementById('tskDeadline').value;

    const res = await api('/api/tasks', {
      method: 'POST',
      body: {
        title,
        department,
        required_skill: requiredSkill,
        project_id: document.getElementById('tskProject').value || null,
        milestone_name: document.getElementById('tskMilestone').value.trim(),
        description: document.getElementById('tskDesc').value.trim(),
        expected_output: document.getElementById('tskExpectedOutput').value.trim(),
        evaluation_criteria: document.getElementById('tskCriteria').value.trim(),
        priority: document.getElementById('tskPriority').value,
        expected_hours: Number(document.getElementById('tskExpectedHours').value || 4),
        upload_window_hours: Number(document.getElementById('tskUploadWindowHours')?.value ?? 24),
        deadline_at: deadlineRaw ? new Date(deadlineRaw).toISOString() : undefined,
        github_repo_url: document.getElementById('tskGithubUrl').value.trim(),
        is_remote_task: document.getElementById('tskRemoteFlag').checked,
        reference_file_name: fileObj ? fileObj.name : '',
        reference_file_data: fileObj ? fileObj.data : null,
        assigned_to_codes: autoAssign ? [] : selectedCodes,
        auto_assign: autoAssign
      }
    });

    document.getElementById('aiCreateTaskForm').reset();
    document.getElementById('tskDeadline').value = defaultTaskDeadlineValue();
    showToast(`${res.count} AI task(s) assigned and notifications sent!`, 3500);
    document.querySelector('#aiSubTabBar .mode-tab[data-aisub="board"]')?.click();
    await window.loadAiTasksTab();
    await refreshNotifications();
  }

  document.getElementById('aiCreateTaskForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    submitCreateTask(false).catch((err) => showToast(err.message));
  });
  document.getElementById('aiAutoAssignBtn')?.addEventListener('click', () => {
    submitCreateTask(true).catch((err) => showToast(err.message));
  });

  document.getElementById('aiSelectAllOnlineBtn')?.addEventListener('click', () => {
    const sel = document.getElementById('tskAssignees');
    if (!sel) return;
    const onlineCodes = new Set(
      (state.employees || [])
        .filter((e) => Number(e.is_remote) === 1 || e.work_mode === 'online' || e.work_mode === 'both')
        .map((e) => e.emp_code)
    );
    let picked = 0;
    Array.from(sel.options).forEach((opt) => {
      opt.selected = onlineCodes.has(opt.value);
      if (opt.selected) picked++;
    });
    const remoteChk = document.getElementById('tskRemoteFlag');
    if (remoteChk) remoteChk.checked = true;
    showToast(`Selected ${picked} online-eligible employee(s)!`);
  });

  function renderAutoTaskRules(rules = []) {
    const box = document.getElementById('aiAutoRulesList');
    if (!box) return;
    box.innerHTML = rules.length
      ? rules.map((r) => `
        <div class="ai-hist-item">
          <div class="ai-task-top">
            <div>
              <strong>${esc(r.title)}</strong>
              <div class="muted-sm">${esc(r.department)} &bull; ${r.upload_window_hours}h Lock &bull; Target: ${r.target_mode === 'all_online' ? 'All Online Employees' : `${(r.target_emp_codes || []).length} Selected`}</div>
              <div class="muted-sm">Last Dispatched: ${esc(r.last_dispatched_date || 'Pending')}</div>
            </div>
            <button type="button" class="btn-danger-sm" onclick="deleteAutoTaskRule(${r.id})" title="Disable Auto Rule"><i class="fa-solid fa-trash"></i></button>
          </div>
        </div>
      `).join('')
      : `<p class="muted-sm">No active auto-daily task rules yet. Fill Title/Details on the left and click <strong>Save Auto-Daily Rule</strong>.</p>`;
  }

  window.deleteAutoTaskRule = async function (ruleId) {
    try {
      await api(`/api/tasks/auto-rules/${ruleId}`, { method: 'DELETE' });
      showToast('Auto-daily rule disabled.');
      await window.loadAiTasksTab();
    } catch (err) {
      showToast(err.message);
    }
  };

  document.getElementById('aiSaveAutoRuleBtn')?.addEventListener('click', async () => {
    try {
      const title = document.getElementById('tskTitle').value.trim();
      if (!title) return showToast('Enter a task title first.');
      const selectedCodes = Array.from(document.getElementById('tskAssignees').selectedOptions).map((o) => o.value);
      const targetMode = selectedCodes.length ? 'selected' : 'all_online';
      const res = await api('/api/tasks/auto-rules', {
        method: 'POST',
        body: {
          title,
          department: document.getElementById('tskDept').value,
          required_skill: document.getElementById('tskSkill').value.trim() || document.getElementById('tskDept').value,
          description: document.getElementById('tskDesc').value.trim(),
          expected_output: document.getElementById('tskExpectedOutput').value.trim(),
          priority: document.getElementById('tskPriority').value,
          expected_hours: Number(document.getElementById('tskExpectedHours').value || 8),
          upload_window_hours: Number(document.getElementById('tskUploadWindowHours')?.value ?? 24),
          target_mode: targetMode,
          target_emp_codes: selectedCodes,
          dispatch_now: true
        }
      });
      showToast(`Auto-daily rule saved & dispatched ${res.dispatched_now} task(s)!`, 4000);
      await window.loadAiTasksTab();
    } catch (err) {
      showToast(err.message);
    }
  });

  /* ==================== PROJECTS & MILESTONES ==================== */
  function renderProjectsList() {
    const box = document.getElementById('aiProjectsList');
    if (!box) return;
    box.innerHTML = aiState.projects.length
      ? aiState.projects.map((p) => `
        <div class="ai-project-card">
          <div class="ai-task-top">
            <div>
              <strong>${esc(p.name)}</strong> <span class="badge badge-blue">${esc(p.code)}</span>
              <div class="muted-sm">${esc(p.department)} &bull; Members: ${(p.member_codes || []).length} &bull; Progress: ${p.task_stats?.progress_pct || 0}%</div>
            </div>
            <span class="badge ${p.status === 'completed' ? 'badge-green' : 'badge-purple'}">${esc((p.status || 'active').toUpperCase())}</span>
          </div>
          ${p.description ? `<p class="muted-sm" style="margin:6px 0;">${esc(p.description)}</p>` : ''}
          <div class="ai-progress-track" style="margin:6px 0;"><div class="ai-progress-fill" style="width:${p.task_stats?.progress_pct || 0}%"></div></div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">
            ${(p.milestones || []).map((m) => `
              <button type="button" class="milestone-pill ${m.completed ? 'done' : ''}" onclick="toggleProjectMilestone(${p.id}, ${m.id})">
                <i class="fa-solid ${m.completed ? 'fa-circle-check' : 'fa-regular fa-circle'}"></i> ${esc(m.title)}
              </button>
            `).join('') || '<span class="muted-sm">No milestones defined</span>'}
          </div>
        </div>
      `).join('')
      : `<p class="muted-sm">No active projects yet. Create one using the form.</p>`;
  }

  window.toggleProjectMilestone = async function (projectId, milestoneId) {
    try {
      const prj = aiState.projects.find((p) => p.id === projectId);
      if (!prj) return;
      const updated = (prj.milestones || []).map((m) => (m.id === milestoneId ? { ...m, completed: !m.completed } : m));
      await api(`/api/projects/${projectId}`, { method: 'PATCH', body: { milestones: updated } });
      showToast('Milestone updated!');
      await window.loadAiTasksTab();
    } catch (err) {
      showToast(err.message);
    }
  };

  document.getElementById('aiCreateProjectForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const members = Array.from(document.getElementById('prjMembers').selectedOptions).map((o) => o.value);
      await api('/api/projects', {
        method: 'POST',
        body: {
          name: document.getElementById('prjName').value.trim(),
          department: document.getElementById('prjDept').value,
          description: document.getElementById('prjDesc').value.trim(),
          start_date: document.getElementById('prjStartDate').value,
          target_date: document.getElementById('prjTargetDate').value,
          milestones: document.getElementById('prjMilestones').value.trim(),
          member_codes: members
        }
      });
      e.target.reset();
      showToast('Project created!');
      await window.loadAiTasksTab();
    } catch (err) {
      showToast(err.message);
    }
  });

  /* ==================== ANALYTICS, LEADERBOARD & EXPORTS ==================== */
  function renderAnalyticsSubView(a) {
    if (!a) return;
    const ai = a.ai_verification_stats || {};
    const statsBox = document.getElementById('aiPolicyStatsBox');
    if (statsBox) {
      statsBox.innerHTML = `
        <div class="ai-mini-stat"><span>Verified Submissions</span><strong>${ai.verified_count || 0}</strong></div>
        <div class="ai-mini-stat"><span>AI Flagged (&gt;30%)</span><strong style="color:#f87171;">${ai.flagged_count || 0}</strong></div>
        <div class="ai-mini-stat"><span>Avg Quality Score</span><strong>${ai.avg_score || 0}/100</strong></div>
        <div class="ai-mini-stat"><span>Avg Declared AI %</span><strong>${ai.avg_declared_ai_pct || 0}%</strong></div>
      `;
    }

    const monthlyBox = document.getElementById('aiMonthlyReportsBox');
    if (monthlyBox) {
      monthlyBox.innerHTML = (a.monthly_reports || []).length
        ? a.monthly_reports.map((m) => `
          <div class="ai-hist-item" style="display:flex;justify-content:space-between;align-items:center;">
            <strong>${esc(m.month)}</strong>
            <span class="muted-sm">Assigned: ${m.assigned} &bull; Done: ${m.completed} &bull; Delayed: ${m.delayed}</span>
            <span class="badge badge-blue">${m.avg_score !== null ? `${m.avg_score}/100` : '-'}</span>
          </div>
        `).join('')
        : `<p class="muted-sm">Monthly metrics will appear as tasks progress.</p>`;
    }

    const lbBody = document.getElementById('aiLeaderboardBody');
    if (lbBody) {
      lbBody.innerHTML = (a.leaderboard || []).map((r, idx) => `
        <tr>
          <td data-label="Rank"><strong>#${idx + 1}</strong></td>
          <td data-label="Employee">${empLinkHtml(r.emp_code, r.name)} <span class="muted-sm">#${esc(r.emp_code)}</span></td>
          <td data-label="Department">${esc(r.department)}</td>
          <td data-label="Tasks">${r.total_tasks}</td>
          <td data-label="Completed">${r.completed_tasks} (${r.completion_rate}%)</td>
          <td data-label="Quality Avg"><strong>${r.avg_quality_score}/100</strong></td>
          <td data-label="Reliability">${r.reliability_rate}%</td>
          <td data-label="AI Trust">${r.ai_trust_score}%</td>
          <td data-label="Index"><span class="badge ${r.leaderboard_score >= 80 ? 'badge-green' : 'badge-amber'}">${r.leaderboard_score}</span></td>
        </tr>
      `).join('');
    }

    const canvas = document.getElementById('aiDeptChart');
    if (canvas && typeof Chart !== 'undefined') {
      if (aiState.deptChart) aiState.deptChart.destroy();
      const depts = (a.department_performance || []).filter((d) => d.tasks > 0 || d.employees > 0).slice(0, 8);
      aiState.deptChart = new Chart(canvas, {
        type: 'bar',
        data: {
          labels: depts.map((d) => d.department),
          datasets: [
            { label: 'Total Tasks', data: depts.map((d) => d.tasks), backgroundColor: 'rgba(59,130,246,0.75)' },
            { label: 'Completed', data: depts.map((d) => d.completed), backgroundColor: 'rgba(16,185,129,0.85)' }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { labels: { color: '#94a3b8' } } },
          scales: {
            x: { ticks: { color: '#94a3b8' }, grid: { display: false } },
            y: { beginAtZero: true, ticks: { color: '#94a3b8', precision: 0 } }
          }
        }
      });
    }
  }

  document.getElementById('aiExportExcelBtn')?.addEventListener('click', () => {
    if (typeof XLSX === 'undefined') return showToast('Excel library not loaded yet.');
    const lb = aiState.analytics?.leaderboard || [];
    const ws = XLSX.utils.json_to_sheet(lb.map((r, i) => ({
      Rank: i + 1,
      'Emp ID': r.emp_code,
      Name: r.name,
      Department: r.department,
      'Total Tasks': r.total_tasks,
      Completed: r.completed_tasks,
      'Avg Quality Score': r.avg_quality_score,
      'Reliability %': r.reliability_rate,
      'AI Trust %': r.ai_trust_score,
      'Leaderboard Index': r.leaderboard_score
    })));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'AI_Performance');
    XLSX.writeFile(wb, `TEJASKP_AI_Performance_${state.selectedDate}.xlsx`);
    showToast('AI Performance Excel exported!');
  });

  document.getElementById('aiExportPdfBtn')?.addEventListener('click', () => {
    if (!window.jspdf?.jsPDF) return showToast('PDF library not loaded yet.');
    const doc = new window.jspdf.jsPDF();
    doc.setFontSize(14);
    doc.text('TEJASKP AI - Workforce Quality & Task Analytics Report', 14, 16);
    const lb = aiState.analytics?.leaderboard || [];
    doc.autoTable({
      startY: 22,
      head: [['#', 'ID', 'Name', 'Dept', 'Tasks', 'Done', 'Quality', 'AI Trust', 'Index']],
      body: lb.map((r, i) => [i + 1, r.emp_code, r.name, r.department, r.total_tasks, r.completed_tasks, `${r.avg_quality_score}/100`, `${r.ai_trust_score}%`, r.leaderboard_score])
    });
    doc.save(`TEJASKP_AI_Analytics_${state.selectedDate}.pdf`);
    showToast('AI Analytics PDF downloaded!');
  });

  /* ==================== MY WORK & EMPLOYEE AI DASHBOARD ==================== */
  window.loadMyWorkTab = async function () {
    const res = await api('/api/tasks/my-dashboard');
    aiState.myDashboard = res;
    const s = res.stats || {};
    const kpiBox = document.getElementById('myWorkKpis');
    if (kpiBox) {
      kpiBox.innerHTML = `
        <div class="stat-card blue"><div class="stat-icon"><i class="fa-solid fa-list-check"></i></div><div><span>Assigned / Pending</span><h3>${s.total || 0} / ${(s.pending || 0) + (s.in_progress || 0)}</h3></div></div>
        <div class="stat-card green"><div class="stat-icon"><i class="fa-solid fa-circle-check"></i></div><div><span>Completed / Review</span><h3>${s.approved || 0} / ${s.under_review || 0}</h3></div></div>
        <div class="stat-card red"><div class="stat-icon"><i class="fa-solid fa-triangle-exclamation"></i></div><div><span>Overdue / Rejected</span><h3>${s.overdue || 0} / ${s.rejected || 0}</h3></div></div>
        <div class="stat-card purple"><div class="stat-icon"><i class="fa-solid fa-star"></i></div><div><span>Perf / AI Trust</span><h3>${s.performance_score ?? 100} / ${s.ai_trust_score ?? 100}%</h3></div></div>
      `;
    }

    const filter = document.getElementById('myWorkStatusFilter')?.value || '';
    const filteredTasks = (res.tasks || []).filter((t) => !filter || t.status === filter);
    const taskBox = document.getElementById('myAssignedTasksList');
    if (taskBox) {
      taskBox.innerHTML = filteredTasks.length
        ? filteredTasks.map((t) => renderTaskCardHtml(t, { employeeMode: true })).join('')
        : `<p class="muted-sm">No tasks match this status filter yet.</p>`;
    }

    const histBox = document.getElementById('myWorkHistoryList');
    if (histBox) {
      histBox.innerHTML = (res.submissions || []).length
        ? res.submissions.map((sub) => {
          const v = sub.verification;
          return `
            <div class="ai-hist-item">
              <div class="ai-task-top">
                <div>
                  <strong>${esc(sub.task_title || sub.task_code)}</strong> <span class="badge badge-blue">v${sub.version_number}</span>
                  <div class="muted-sm">${esc(String(sub.submitted_at || '').slice(0, 16).replace('T', ' '))} &bull; Declared AI: ${sub.declared_ai_pct}%</div>
                </div>
                ${v ? `<span class="badge ${v.ai_flag_triggered ? 'badge-red' : 'badge-green'}">${v.total_score}/100</span>` : ''}
              </div>
              <p class="muted-sm" style="margin:6px 0;">${esc(sub.deliverable_summary || sub.submission_notes || '')}</p>
              ${v?.manager_feedback ? `<div class="muted-sm"><strong>Manager Feedback:</strong> ${esc(v.manager_feedback)}</div>` : ''}
              <div class="toolbar-actions" style="margin-top:8px;">
                <button type="button" class="btn-outline-sm" onclick="openTaskDetailModal(${sub.task_id})">View AI Report</button>
                ${sub.file_name ? `<button type="button" class="btn-outline-sm" onclick="downloadSubmissionFile(${sub.id})"><i class="fa-solid fa-download"></i> ${esc(sub.file_name)}</button>` : ''}
              </div>
            </div>
          `;
        }).join('')
        : `<p class="muted-sm">You have not submitted any deliverables yet. Click <strong>Submit Work</strong> on an assigned task.</p>`;
    }

    const skillBox = document.getElementById('mySkillAnalysisBox');
    const sa = res.skill_analysis;
    if (skillBox && sa) {
      skillBox.innerHTML = `
        <div class="ai-mini-stat" style="margin-bottom:10px;">
          <span>Overall Verified Score</span>
          <strong>${sa.overall_score}/100</strong>
          <div class="muted-sm" style="margin-top:4px;">Strengths: ${sa.strengths?.length ? sa.strengths.map(esc).join(', ') : 'Building verified history'}</div>
          ${sa.improvement_areas?.length ? `<div class="muted-sm" style="color:#fbbf24;margin-top:4px;">Focus Areas: ${sa.improvement_areas.map(esc).join(', ')}</div>` : ''}
        </div>
        ${(sa.learning_recommendations || []).map((lr) => `
          <div class="ai-hist-item" style="margin-bottom:8px;">
            <strong><i class="fa-solid fa-lightbulb"></i> ${esc(lr.area)}</strong>
            <ul style="margin:6px 0 0 18px;padding:0;font-size:12.5px;">
              ${(lr.resources || []).map((r) => `<li>${esc(r)}</li>`).join('')}
            </ul>
          </div>
        `).join('')}
      `;
    }
  };

  document.getElementById('myWorkStatusFilter')?.addEventListener('change', () => window.loadMyWorkTab());
  document.getElementById('myWorkRefreshBtn')?.addEventListener('click', () => window.loadMyWorkTab());

  let empDashFilter = 'all';

  function renderEmpDashTasksList() {
    const res = aiState.myDashboard;
    const taskListEl = document.getElementById('empDashTasksList');
    if (!res || !taskListEl) return;
    const allTasks = res.tasks || [];
    const tasks = allTasks.filter((t) => {
      if (empDashFilter === 'done') return Boolean(t.employee_done);
      if (empDashFilter === 'pending') return !t.employee_done;
      return true;
    });
    taskListEl.innerHTML = tasks.length
      ? tasks.slice(0, 8).map((t) => `
        <div class="ai-hist-item">
          <div class="ai-task-top">
            <div>
              <strong>${esc(t.task_code)}: ${esc(t.title)}</strong>
              <div class="emp-time-chips">
                ${renderEmployeeCompletionBadge(t)}
                <span class="emp-time-chip"><i class="fa-regular fa-calendar-plus"></i> Assigned: ${esc(formatShortDt(t.assigned_at || t.created_at))}</span>
                <span class="emp-time-chip"><i class="fa-regular fa-clock"></i> ${t.last_submitted_at ? `Done: ${esc(formatShortDt(t.last_submitted_at))}` : `Due: ${esc(formatShortDt(t.deadline_at))}`}</span>
                ${t.last_file_name ? `<span class="emp-time-chip"><i class="fa-regular fa-file-lines"></i> ${esc(t.last_file_name)}</span>` : ''}
              </div>
            </div>
            <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
              ${formatTaskStatusBadge(t.status)}
              ${t.latest_score !== null && t.latest_score !== undefined ? `<span class="badge badge-blue">${t.latest_score}/100</span>` : ''}
            </div>
          </div>
          <div class="toolbar-actions" style="margin-top:8px;">
            <button type="button" class="btn-outline-sm" onclick="openTaskDetailModal(${t.id})">Details</button>
            ${t.status !== 'approved' && !t.effective_upload_locked ? `
              <button type="button" class="btn-primary" style="padding:5px 10px;font-size:12px;" onclick="openSubmitWorkModal(${t.id})">
                <i class="fa-solid fa-upload"></i> ${t.employee_done ? 'Re-upload File' : 'Upload File'}
              </button>` : ''}
            ${t.effective_upload_locked ? `<span class="badge badge-red"><i class="fa-solid fa-lock"></i> Locked</span>` : ''}
          </div>
        </div>
      `).join('')
      : `<p class="muted-sm">${allTasks.length ? 'No tasks match this status filter.' : 'No assigned tasks yet. Use <strong>Upload Work File</strong> above to log &amp; upload your daily work anytime.'}</p>`;
  }

  window.loadEmployeeOverviewWork = async function () {
    const card = document.getElementById('employeeWorkUploadCard');
    if (!card || card.classList.contains('hidden')) return;
    try {
      const res = await api('/api/tasks/my-dashboard');
      aiState.myDashboard = res;
      const tasks = res.tasks || [];
      const submissions = res.submissions || [];
      const s = res.stats || {};
      const doneCount = s.done_count ?? tasks.filter((t) => t.employee_done).length;
      const notDoneCount = s.not_done_count ?? Math.max(0, tasks.length - doneCount);

      const summaryBar = document.getElementById('empDashTaskSummaryBar');
      if (summaryBar) {
        summaryBar.innerHTML = `
          <div class="emp-summary-pill"><span>Total Tasks</span><strong>${tasks.length}</strong></div>
          <div class="emp-summary-pill done"><span>Task Done ✓</span><strong>${doneCount}</strong></div>
          <div class="emp-summary-pill pending"><span>Not Done Yet</span><strong>${notDoneCount}</strong></div>
          <div class="emp-summary-pill files"><span>Files Uploaded</span><strong>${submissions.length}</strong></div>
        `;
      }

      const sel = document.getElementById('empDashTaskSelect');
      if (sel) {
        const submittable = tasks.filter((t) => t.status !== 'approved' && !t.effective_upload_locked);
        const taskOpts = submittable.map((t) =>
          `<option value="${t.id}">[${esc(t.task_code)}] ${esc(t.title)} — ${t.employee_done ? 'Submitted' : 'Not Done Yet'} (Due: ${esc(formatShortDt(t.deadline_at))})</option>`
        ).join('');
        sel.innerHTML = `${taskOpts}<option value="__SELF__">+ Log &amp; Upload Self Daily Work (Create &amp; Submit Now)</option>`;
      }

      renderEmpDashTasksList();

      const subListEl = document.getElementById('empDashSubmissionsList');
      if (subListEl) {
        subListEl.innerHTML = submissions.length
          ? submissions.slice(0, 6).map((sub) => {
            const v = sub.verification;
            return `
              <div class="ai-hist-item">
                <div class="ai-task-top">
                  <div>
                    <strong>${esc(sub.task_title || sub.task_code)}</strong> <span class="badge badge-blue">v${sub.version_number}</span>
                    <div class="emp-time-chips">
                      <span class="emp-time-chip"><i class="fa-regular fa-clock"></i> Uploaded: ${esc(formatShortDt(sub.submitted_at))}</span>
                      <span class="emp-time-chip"><i class="fa-solid fa-stopwatch"></i> ${esc(formatDurationMin(sub.time_spent_minutes))}</span>
                    </div>
                  </div>
                  ${v ? `<span class="badge ${v.ai_flag_triggered ? 'badge-red' : 'badge-green'}">${v.total_score}/100</span>` : ''}
                </div>
                <p class="muted-sm" style="margin:6px 0;">${esc(sub.deliverable_summary || sub.submission_notes || '')}</p>
                <div class="toolbar-actions">
                  ${sub.file_name ? `<button type="button" class="btn-outline-sm" onclick="downloadSubmissionFile(${sub.id})"><i class="fa-solid fa-download"></i> ${esc(sub.file_name)}</button>` : ''}
                  <button type="button" class="btn-outline-sm" onclick="openTaskDetailModal(${sub.task_id})">AI Report</button>
                </div>
              </div>
            `;
          }).join('')
          : `<p class="muted-sm">No work files uploaded yet.</p>`;
      }
    } catch (err) {
      showToast(err.message);
    }
  };

  window.openSelfWorkUploadModal = function () {
    const defaultStart = new Date(Date.now() - 3600000).toISOString().slice(0, 16);
    openModal('Upload Daily Work File — Employee Self-Log', `
      <p class="muted-sm">Log your completed work, duration, and upload your work file directly from your dashboard.</p>
      <div class="form-group">
        <label>Work / Task Title *</label>
        <input type="text" id="selfWorkTitle" placeholder="e.g. Completed API integration & bug fixes" required />
      </div>
      <div class="form-group">
        <label>Work Summary (What did you complete?)</label>
        <textarea id="selfWorkSummary" rows="3" placeholder="Describe what was completed today..." required></textarea>
      </div>
      <div class="form-row-2">
        <div class="form-group">
          <label>Upload Work File (PDF, DOCX, XLSX, PPTX, ZIP, Code, Image)</label>
          <input type="file" id="selfWorkFileInput" accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.py,.js,.ts,.tsx,.jsx,.html,.css,.sql,.json,.txt,.md,.png,.jpg,.jpeg,.webp,image/*" />
        </div>
        <div class="form-group">
          <label>Or Capture Photo Evidence (Camera)</label>
          <input type="file" id="selfWorkCameraInput" accept="image/*" capture="environment" />
        </div>
      </div>
      <div class="form-row-2">
        <div class="form-group">
          <label>Work Started Time</label>
          <input type="datetime-local" id="selfWorkStartedAt" value="${defaultStart}" />
        </div>
        <div class="form-group">
          <label>Total Time Spent (Minutes)</label>
          <input type="number" id="selfWorkTimeMin" min="5" value="60" />
        </div>
      </div>
      <div class="form-row-2">
        <div class="form-group">
          <label>GitHub / Live Project URL (Optional)</label>
          <input type="url" id="selfWorkPrUrl" placeholder="https://github.com/..." />
        </div>
        <div class="form-group">
          <label>Declared AI Assistance % (0 - 100)</label>
          <input type="number" id="selfWorkAiPct" min="0" max="100" value="10" />
        </div>
      </div>
      <div id="selfWorkProgressBox" class="hidden">
        <div class="ai-task-meta-row" style="justify-content:space-between;">
          <span class="muted-sm" id="selfWorkProgressText">Uploading... 0%</span>
        </div>
        <div class="upload-progress-wrap"><div class="upload-progress-bar" id="selfWorkProgressBar"></div></div>
      </div>
      <button type="button" id="selfWorkSubmitBtn" class="btn-primary btn-full" onclick="submitSelfWorkDeliverable()">
        <i class="fa-solid fa-cloud-arrow-up"></i> Upload Work &amp; Save History
      </button>
    `);
  };

  window.submitSelfWorkDeliverable = async function () {
    const btn = document.getElementById('selfWorkSubmitBtn');
    const progBox = document.getElementById('selfWorkProgressBox');
    const progBar = document.getElementById('selfWorkProgressBar');
    const progTxt = document.getElementById('selfWorkProgressText');
    try {
      const title = document.getElementById('selfWorkTitle')?.value.trim();
      const summary = document.getElementById('selfWorkSummary')?.value.trim();
      if (!title) return showToast('Please enter a work title.');
      const pickedFile = document.getElementById('selfWorkFileInput')?.files?.[0] || document.getElementById('selfWorkCameraInput')?.files?.[0];
      const fileObj = pickedFile ? await readFileAsBase64(pickedFile) : null;
      const startVal = document.getElementById('selfWorkStartedAt')?.value;
      const startedIso = startVal ? new Date(startVal).toISOString() : undefined;

      if (btn) btn.disabled = true;
      if (progBox) progBox.classList.remove('hidden');

      const res = await postWithUploadProgress(
        '/api/tasks/self-work',
        {
          title,
          deliverable_summary: summary || title,
          started_at: startedIso,
          time_spent_minutes: Number(document.getElementById('selfWorkTimeMin')?.value || 60),
          github_pr_url: document.getElementById('selfWorkPrUrl')?.value.trim() || '',
          declared_ai_pct: Number(document.getElementById('selfWorkAiPct')?.value || 0),
          file_name: fileObj ? fileObj.name : '',
          file_mime: fileObj ? fileObj.type : 'application/octet-stream',
          file_content_base64: fileObj ? fileObj.data : ''
        },
        (pct) => {
          if (progBar) progBar.style.width = `${pct}%`;
          if (progTxt) progTxt.textContent = pct >= 100 ? 'Saving & running AI verification...' : `Uploading... ${pct}%`;
        }
      );
      closeModal();
      showToast(`Work file uploaded & AI verified (${res.verification?.total_score || 0}/100)!`, 4500);
      await loadActiveTabData();
      await refreshNotifications();
    } catch (err) {
      if (btn) btn.disabled = false;
      showToast(err.message, 5000);
    }
  };

  document.getElementById('empDashUploadBtn')?.addEventListener('click', () => {
    const val = document.getElementById('empDashTaskSelect')?.value;
    if (val && val !== '__SELF__') {
      window.openSubmitWorkModal(Number(val));
    } else {
      window.openSelfWorkUploadModal();
    }
  });
  document.getElementById('empDashWorkRefreshBtn')?.addEventListener('click', () => window.loadEmployeeOverviewWork());
  document.getElementById('empDashOpenMyWorkBtn')?.addEventListener('click', () => switchTab('myWorkTab'));
  document.getElementById('empDashTaskFilterBar')?.querySelectorAll('.mode-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('empDashTaskFilterBar')?.querySelectorAll('.mode-tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      empDashFilter = btn.dataset.empFilter || 'all';
      renderEmpDashTasksList();
    });
  });

  /* ==================== REMOTE DIGITAL WORK HUB ==================== */
  window.loadRemoteHubTab = async function () {
    const res = await api('/api/tasks?is_remote_task=true&limit=50');
    const tasks = res.tasks || [];
    const kpiBox = document.getElementById('remoteHubKpis');
    if (kpiBox) {
      kpiBox.innerHTML = `
        <div class="stat-card purple"><div class="stat-icon"><i class="fa-solid fa-laptop-code"></i></div><div><span>Remote Digital Tasks</span><h3>${tasks.length}</h3></div></div>
        <div class="stat-card green"><div class="stat-icon"><i class="fa-solid fa-circle-check"></i></div><div><span>Approved Digitally</span><h3>${tasks.filter((t) => t.status === 'approved').length}</h3></div></div>
        <div class="stat-card amber"><div class="stat-icon"><i class="fa-solid fa-magnifying-glass"></i></div><div><span>Awaiting Verification</span><h3>${tasks.filter((t) => ['under_review', 'flagged'].includes(t.status)).length}</h3></div></div>
        <div class="stat-card blue"><div class="stat-icon"><i class="fa-brands fa-github"></i></div><div><span>With Repo / Milestones</span><h3>${tasks.filter((t) => t.github_repo_url || t.milestone_name).length}</h3></div></div>
      `;
    }
    const list = document.getElementById('remoteTasksList');
    if (list) {
      list.innerHTML = tasks.length
        ? tasks.map((t) => renderTaskCardHtml(t)).join('')
        : `<p class="muted-sm">No active Remote Digital tasks yet.</p>`;
    }
  };
  document.getElementById('remoteHubRefreshBtn')?.addEventListener('click', () => window.loadRemoteHubTab());

  /* ==================== PROGRESS UPDATE & WORK SUBMISSION MODALS ==================== */
  window.openTaskProgressModal = async function (taskId) {
    try {
      const { task } = await api(`/api/tasks/${taskId}`);
      openModal(`Update Progress — ${task.task_code}`, `
        <p class="muted-sm"><strong>${esc(task.title)}</strong></p>
        <div class="form-row-2">
          <div class="form-group">
            <label>Progress % (0 - 100)</label>
            <input type="number" id="updProgPct" min="0" max="100" value="${task.progress_pct || 0}" />
          </div>
          <div class="form-group">
            <label>Total Time Spent (Minutes)</label>
            <input type="number" id="updTimeMin" min="0" value="${task.time_spent_minutes || 0}" />
          </div>
        </div>
        <div class="form-group">
          <label>Delay Reason (Required if past deadline)</label>
          <input type="text" id="updDelayReason" value="${esc(task.delay_reason || '')}" placeholder="e.g. Waiting on external dataset or integration testing" />
        </div>
        <button type="button" class="btn-primary btn-full" onclick="submitTaskProgress(${task.id})">Save Progress</button>
      `);
    } catch (err) {
      showToast(err.message);
    }
  };

  window.submitTaskProgress = async function (taskId) {
    try {
      await api(`/api/tasks/${taskId}/progress`, {
        method: 'PATCH',
        body: {
          progress_pct: Number(document.getElementById('updProgPct').value || 0),
          time_spent_minutes: Number(document.getElementById('updTimeMin').value || 0),
          delay_reason: document.getElementById('updDelayReason').value.trim()
        }
      });
      closeModal();
      showToast('Task progress saved!');
      loadActiveTabData();
    } catch (err) {
      showToast(err.message);
    }
  };

  window.openSubmitWorkModal = async function (taskId) {
    try {
      const { task } = await api(`/api/tasks/${taskId}`);
      openModal(`Submit Work for AI Verification — ${task.task_code}`, `
        <p class="muted-sm"><strong>${esc(task.title)}</strong> &bull; Policy: Min 70% Human Contribution, Max 30% Declared AI Assistance</p>
        <div class="form-group">
          <label>Deliverable Summary (What you built / solved)</label>
          <textarea id="subSummary" rows="3" placeholder="Summarize implemented requirements and deliverables..." required></textarea>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Upload Deliverable (PDF, DOCX, XLSX, PPTX, ZIP, Code, Image — max 2.5 MB)</label>
            <input type="file" id="subFileInput" accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.py,.js,.ts,.tsx,.jsx,.html,.css,.sql,.json,.txt,.md,.png,.jpg,.jpeg,.webp,image/*" />
          </div>
          <div class="form-group">
            <label>Or Capture Photo Evidence (Camera)</label>
            <input type="file" id="subCameraInput" accept="image/*" capture="environment" />
          </div>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Time Spent (Minutes)</label>
            <input type="number" id="subTimeMin" min="1" value="${Math.max(15, task.time_spent_minutes || 45)}" />
          </div>
          <div class="form-group">
            <label>GitHub / Live Project URL</label>
            <input type="url" id="subPrUrl" placeholder="https://github.com/org/repo/pull/1" />
          </div>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Declared AI Assistance % (0 - 100)</label>
            <input type="number" id="subAiPct" min="0" max="100" value="15" oninput="document.getElementById('subAiWarn').classList.toggle('hidden', Number(this.value) <= 30)" />
            <small id="subAiWarn" class="hidden" style="color:#f87171;">Exceeds 30% policy limit — submission will be flagged for Manager review.</small>
          </div>
          <div class="form-group">
            <label>AI Tools Used (if any)</label>
            <input type="text" id="subAiTools" placeholder="e.g. None, or Copilot for boilerplate" />
          </div>
        </div>
        <div class="form-group">
          <label>Work Process History / Version Steps</label>
          <textarea id="subProcessLog" rows="2" placeholder="Step 1: Analyzed schema... Step 2: Wrote logic & ran tests..."></textarea>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Git Commit IDs / Edit History</label>
            <input type="text" id="subGitCommits" placeholder="e.g. a1b2c3d, v2 draft review" />
          </div>
          <div class="form-group">
            <label>Submission Notes / Context</label>
            <input type="text" id="subNotes" placeholder="Testing results or notes for Manager..." />
          </div>
        </div>
        <div id="subUploadProgressBox" class="hidden">
          <div class="ai-task-meta-row" style="justify-content:space-between;">
            <span class="muted-sm" id="subUploadProgressText">Uploading... 0%</span>
          </div>
          <div class="upload-progress-wrap"><div class="upload-progress-bar" id="subUploadProgressBar"></div></div>
        </div>
        <button type="button" id="subSubmitWorkBtn" class="btn-primary btn-full" onclick="submitWorkDeliverable(${task.id})">
          <i class="fa-solid fa-robot"></i> Upload &amp; Run AI Verification
        </button>
      `);
    } catch (err) {
      showToast(err.message);
    }
  };

  function postWithUploadProgress(url, payload, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(Math.round((ev.loaded / ev.total) * 100));
        }
      };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText || '{}'); } catch {}
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new Error(data.error || `Upload failed (HTTP ${xhr.status})`));
      };
      xhr.onerror = () => reject(new Error('Network error during file upload.'));
      xhr.send(JSON.stringify(payload));
    });
  }

  window.submitWorkDeliverable = async function (taskId) {
    const btn = document.getElementById('subSubmitWorkBtn');
    const progBox = document.getElementById('subUploadProgressBox');
    const progBar = document.getElementById('subUploadProgressBar');
    const progTxt = document.getElementById('subUploadProgressText');
    try {
      const pickedFile = document.getElementById('subFileInput')?.files?.[0] || document.getElementById('subCameraInput')?.files?.[0];
      const fileObj = pickedFile ? await readFileAsBase64(pickedFile) : null;
      if (btn) btn.disabled = true;
      if (progBox) progBox.classList.remove('hidden');

      const res = await postWithUploadProgress(
        `/api/tasks/${taskId}/submit`,
        {
          deliverable_summary: document.getElementById('subSummary').value.trim(),
          submission_notes: document.getElementById('subNotes').value.trim(),
          file_name: fileObj ? fileObj.name : '',
          file_mime: fileObj ? fileObj.type : 'application/octet-stream',
          file_content_base64: fileObj ? fileObj.data : '',
          declared_ai_pct: Number(document.getElementById('subAiPct').value || 0),
          ai_tools_used: document.getElementById('subAiTools').value.trim(),
          work_process_log: document.getElementById('subProcessLog').value.trim(),
          git_commit_refs: document.getElementById('subGitCommits').value.trim(),
          edit_history_summary: document.getElementById('subProcessLog').value.trim(),
          github_pr_url: document.getElementById('subPrUrl').value.trim(),
          time_spent_minutes: Number(document.getElementById('subTimeMin').value || 30)
        },
        (pct) => {
          if (progBar) progBar.style.width = `${pct}%`;
          if (progTxt) progTxt.textContent = pct >= 100 ? 'Running AI verification...' : `Uploading... ${pct}%`;
        }
      );
      showToast(
        res.late_upload_warning
          ? res.late_upload_warning.message
          : (res.verification?.ai_flag_triggered
            ? `Uploaded! AI Flagged (>30% AI signal) — Score ${res.verification.total_score}/100.`
            : `Uploaded & AI Verified cleanly (${res.verification?.total_score || 0}/100)!`),
        5500
      );
      await loadActiveTabData();
      await refreshNotifications();
      await window.openTaskDetailModal(taskId);
    } catch (err) {
      if (btn) btn.disabled = false;
      showToast(err.message, 5000);
    }
  };

  window.unlockTaskUpload = async function (taskId) {
    try {
      await api(`/api/tasks/${taskId}/unlock`, {
        method: 'PATCH',
        body: { extend_hours: 24, reset_strikes: false }
      });
      showToast('Task upload unlocked (+24h window) & employee notified!');
      await loadActiveTabData();
    } catch (err) {
      showToast(err.message);
    }
  };

  window.downloadSubmissionFile = async function (subId) {
    try {
      const res = await api(`/api/tasks/submissions/${subId}/download`);
      triggerBase64Download(res.file_name, res.file_content_base64, res.file_mime);
    } catch (err) {
      showToast(err.message);
    }
  };

  window.downloadTaskReferenceFile = async function (taskId) {
    try {
      const res = await api(`/api/tasks/${taskId}/reference-download`);
      triggerBase64Download(res.file_name, res.file_content_base64);
    } catch (err) {
      showToast(err.message);
    }
  };

  /* ==================== TASK DETAIL, AI EVALUATION & MANAGER REVIEW ==================== */
  window.openTaskDetailModal = async function (taskId) {
    try {
      const res = await api(`/api/tasks/${taskId}`);
      const t = res.task;
      const subs = res.submissions || [];
      const verifs = res.verifications || [];
      const latestV = verifs[0] || null;
      const isMgr = isManagerRole(state.user?.role);

      const verifHtml = latestV ? `
        <div class="ai-project-card" style="border-color:${latestV.ai_flag_triggered ? 'rgba(239,68,68,0.55)' : 'rgba(16,185,129,0.45)'};">
          <div class="ai-task-top">
            <div>
              <strong><i class="fa-solid fa-robot"></i> AI Evaluation &amp; 70/30 Usage Report</strong>
              <div class="muted-sm">${esc(latestV.confidence_note)}</div>
            </div>
            <span class="badge ${latestV.ai_flag_triggered ? 'badge-red' : 'badge-green'}" style="font-size:13px;">
              Score ${latestV.total_score}/100 &bull; Human ${latestV.human_contribution_pct}%
            </span>
          </div>
          <div class="ai-score-breakdown" style="margin:10px 0;">
            <div class="ai-dim-box"><span>Completion</span><strong>${latestV.completion_score}/25</strong></div>
            <div class="ai-dim-box"><span>Accuracy</span><strong>${latestV.accuracy_score}/20</strong></div>
            <div class="ai-dim-box"><span>Quality</span><strong>${latestV.quality_score}/20</strong></div>
            <div class="ai-dim-box"><span>Originality</span><strong>${latestV.originality_score}/15</strong></div>
            <div class="ai-dim-box"><span>Instructions</span><strong>${latestV.instruction_score}/10</strong></div>
            <div class="ai-dim-box"><span>Timeliness</span><strong>${latestV.timeliness_score}/10</strong></div>
          </div>
          <div class="muted-sm">
            <strong>Evidence Inspected:</strong>
            ${(latestV.evidence_checked || []).map((ev) => `${esc(ev.source)}: ${esc(ev.detail)}`).join(' | ')}
          </div>
          ${(latestV.completed_requirements || []).length ? `<div class="muted-sm" style="margin-top:6px;"><strong>Completed:</strong> ${latestV.completed_requirements.map(esc).join(' • ')}</div>` : ''}
          ${(latestV.missing_requirements || []).length ? `<div class="muted-sm" style="color:#fbbf24;margin-top:4px;"><strong>Missing / Review:</strong> ${latestV.missing_requirements.map(esc).join(' • ')}</div>` : ''}
          ${(latestV.mistakes_found || []).length ? `<div class="muted-sm" style="color:#f87171;margin-top:4px;"><strong>Flags / Issues:</strong> ${latestV.mistakes_found.map(esc).join(' • ')}</div>` : ''}
          ${(latestV.suggestions || []).length ? `<div class="muted-sm" style="margin-top:4px;"><strong>Suggestions:</strong> ${latestV.suggestions.map(esc).join(' • ')}</div>` : ''}
          ${latestV.manager_feedback || latestV.override_reason ? `<div class="muted-sm" style="margin-top:8px;padding-top:6px;border-top:1px solid rgba(148,163,184,0.2);"><strong>Manager Decision (${esc(latestV.manager_decision)}):</strong> ${esc(latestV.manager_feedback)} ${latestV.override_reason ? `<em>(Override: ${esc(latestV.override_reason)})</em>` : ''}</div>` : ''}
        </div>
      ` : `<p class="muted-sm">No deliverable submitted yet for AI verification.</p>`;

      const reviewHtml = isMgr ? `
        <div class="ai-project-card" style="margin-top:10px;">
          <strong><i class="fa-solid fa-gavel"></i> Manager / Admin Review &amp; AI Override</strong>
          <div class="form-row-2" style="margin-top:8px;">
            <div class="form-group">
              <label>Decision</label>
              <select id="revTaskDecision">
                <option value="approved">Approve Task</option>
                <option value="needs_revision">Needs Revision</option>
                <option value="rejected">Reject Submission</option>
                <option value="override_approved">Override AI Flag &amp; Approve</option>
              </select>
            </div>
            <div class="form-group">
              <label>Override Score (Optional 0-100)</label>
              <input type="number" id="revTaskScore" min="0" max="100" value="${latestV ? latestV.total_score : ''}" placeholder="Leave blank to keep AI score" />
            </div>
          </div>
          <div class="form-group">
            <label>Manager Feedback to Employee</label>
            <input type="text" id="revTaskFeedback" placeholder="Constructive review notes..." />
          </div>
          <div class="form-group">
            <label>Audit Reason (Required if overriding AI flag)</label>
            <input type="text" id="revTaskOverrideReason" placeholder="Explain manual verification reason..." />
          </div>
          <button type="button" class="btn-primary btn-full" onclick="submitTaskReview(${t.id})">Save Review Decision</button>
        </div>
      ` : '';

      openModal(`Task ${t.task_code} — ${t.title}`, `
        <div style="display:flex;flex-direction:column;gap:12px;">
          <div class="ai-task-meta-row">
            ${formatTaskStatusBadge(t.status)}
            ${formatPriorityBadge(t.priority)}
            <span class="skill-chip">${esc(t.department)}</span>
            ${t.required_skill ? `<span class="skill-chip">${esc(t.required_skill)}</span>` : ''}
            ${t.is_remote_task ? '<span class="badge badge-purple">Remote Digital</span>' : ''}
            ${t.is_delayed ? '<span class="badge badge-red">Delayed</span>' : ''}
          </div>
          <div class="muted-sm">
            Assignee: <strong>${esc(t.assigned_to_name)} (#${esc(t.assigned_to_code)})</strong> &bull;
            Assigned: ${esc(String(t.assigned_at || '').slice(0, 16).replace('T', ' '))} &bull;
            Deadline: ${esc(String(t.deadline_at || '').slice(0, 16).replace('T', ' '))}
          </div>
          ${t.description ? `<div><strong>Description:</strong><p class="muted-sm" style="margin:4px 0 0;">${esc(t.description)}</p></div>` : ''}
          ${t.expected_output ? `<div class="muted-sm"><strong>Expected Output:</strong> ${esc(t.expected_output)}</div>` : ''}
          ${t.has_reference_file ? `<div><button type="button" class="btn-outline-sm" onclick="downloadTaskReferenceFile(${t.id})"><i class="fa-solid fa-paperclip"></i> Download Reference: ${esc(t.reference_file_name)}</button></div>` : ''}
          ${verifHtml}
          <div>
            <strong>Submission History (${subs.length})</strong>
            <div class="ai-history-list" style="margin-top:6px;">
              ${subs.length ? subs.map((s) => `
                <div class="ai-hist-item">
                  <div class="ai-task-top">
                    <strong>Version v${s.version_number}</strong>
                    <span class="muted-sm">${esc(String(s.submitted_at || '').slice(0, 16).replace('T', ' '))} &bull; AI Declared: ${s.declared_ai_pct}%</span>
                  </div>
                  <p class="muted-sm" style="margin:4px 0;">${esc(s.deliverable_summary)}</p>
                  ${s.git_commit_refs ? `<div class="muted-sm">Commits/History: ${esc(s.git_commit_refs)}</div>` : ''}
                  ${s.github_pr_url ? `<div class="muted-sm">PR/URL: <a href="${esc(s.github_pr_url)}" target="_blank" rel="noopener">${esc(s.github_pr_url)}</a></div>` : ''}
                  ${s.file_name ? `<button type="button" class="btn-outline-sm" style="margin-top:6px;" onclick="downloadSubmissionFile(${s.id})"><i class="fa-solid fa-download"></i> ${esc(s.file_name)}</button>` : ''}
                </div>
              `).join('') : '<p class="muted-sm">No deliverables submitted yet.</p>'}
            </div>
          </div>
          ${reviewHtml}
        </div>
      `, { wide: true });
    } catch (err) {
      showToast(err.message);
    }
  };

  window.submitTaskReview = async function (taskId) {
    try {
      await api(`/api/tasks/${taskId}/review`, {
        method: 'PATCH',
        body: {
          decision: document.getElementById('revTaskDecision').value,
          override_score: document.getElementById('revTaskScore').value,
          feedback: document.getElementById('revTaskFeedback').value.trim(),
          override_reason: document.getElementById('revTaskOverrideReason').value.trim()
        }
      });
      closeModal();
      showToast('Review decision saved & employee notified!');
      await loadActiveTabData();
      await refreshNotifications();
    } catch (err) {
      showToast(err.message);
    }
  };

  window.openReassignTaskModal = async function (taskId) {
    try {
      const [{ task }, empsRes] = await Promise.all([
        api(`/api/tasks/${taskId}`),
        state.employees.length ? Promise.resolve({ employees: state.employees }) : api('/api/employees')
      ]);
      const emps = empsRes.employees || [];
      openModal(`Reassign Task ${task.task_code}`, `
        <p class="muted-sm">Currently assigned to <strong>${esc(task.assigned_to_name)} (#${esc(task.assigned_to_code)})</strong></p>
        <div class="form-group">
          <label>New Assignee</label>
          <select id="reassNewEmp">
            ${emps.map((e) => `<option value="${esc(e.emp_code)}" ${e.emp_code === task.assigned_to_code ? 'selected' : ''}>${esc(e.name)} (#${esc(e.emp_code)} • ${esc(e.department)})</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label>Reassignment Reason</label>
          <input type="text" id="reassReason" value="Workload balancing / employee availability" />
        </div>
        <button type="button" class="btn-primary btn-full" onclick="submitTaskReassign(${task.id})">Confirm Reassignment</button>
      `);
    } catch (err) {
      showToast(err.message);
    }
  };

  window.submitTaskReassign = async function (taskId) {
    try {
      await api(`/api/tasks/${taskId}/reassign`, {
        method: 'PATCH',
        body: {
          assigned_to_code: document.getElementById('reassNewEmp').value,
          reason: document.getElementById('reassReason').value.trim()
        }
      });
      closeModal();
      showToast('Task reassigned & notifications sent!');
      await loadActiveTabData();
    } catch (err) {
      showToast(err.message);
    }
  };

  /* ==================== ADMIN EMPLOYEE PROFILE & WORK HISTORY ==================== */
  window.openEmployeeProfileModal = async function (empCode, filters = {}) {
    try {
      const params = new URLSearchParams();
      if (filters.status) params.set('status', filters.status);
      if (filters.department) params.set('department', filters.department);
      if (filters.project_id) params.set('project_id', filters.project_id);
      if (filters.date_from) params.set('date_from', filters.date_from);
      if (filters.date_to) params.set('date_to', filters.date_to);

      const qs = params.toString();
      const [data, projectsRes] = await Promise.all([
        api(`/api/tasks/employee-profile/${encodeURIComponent(empCode)}${qs ? `?${qs}` : ''}`),
        aiState.projects.length ? Promise.resolve({ projects: aiState.projects }) : api('/api/projects').catch(() => ({ projects: [] }))
      ]);

      const e = data.employee;
      const sum = data.summary || {};
      const sa = data.skill_analysis || {};
      const projects = projectsRes.projects || [];
      const depts = Array.from(new Set([e.department, ...(data.tasks || []).map((t) => t.department).filter(Boolean)]));

      openModal(`Employee Profile & Work History — ${e.name}`, `
        <div style="display:flex;flex-direction:column;gap:12px;">
          <div class="ai-profile-hero">
            <div>
              <h3 style="margin:0;">${esc(e.name)} <span class="badge badge-blue">#${esc(e.emp_code)}</span></h3>
              <div class="muted-sm" style="margin-top:3px;">
                ${esc(e.department)} &bull; ${esc(e.designation || 'Staff')} &bull; Exp: ${e.experience_years ?? 1}y
                ${e.is_remote ? ' &bull; <span class="badge badge-purple">Remote Employee</span>' : ''}
              </div>
              <div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:6px;">
                ${(e.skills || [e.primary_skill || e.department]).filter(Boolean).map((sk) => `<span class="skill-chip">${esc(sk)}</span>`).join('')}
              </div>
            </div>
            <div style="text-align:right;">
              <div class="badge badge-green" style="font-size:13px;">Perf Score: ${e.performance_score ?? 100}/100</div>
              <div class="badge badge-blue" style="font-size:13px;margin-top:5px;display:block;">AI Trust: ${e.ai_trust_score ?? 100}%</div>
            </div>
          </div>

          <div class="ai-score-breakdown">
            <div class="ai-dim-box"><span>Assigned / Total</span><strong>${sum.assigned || 0}</strong></div>
            <div class="ai-dim-box"><span>Completed</span><strong style="color:#34d399;">${sum.completed || 0}</strong></div>
            <div class="ai-dim-box"><span>Pending / Active</span><strong>${sum.pending || 0}</strong></div>
            <div class="ai-dim-box"><span>Uploaded Files</span><strong style="color:#60a5fa;">${sum.files_uploaded ?? (data.submissions || []).length}</strong></div>
            <div class="ai-dim-box"><span>Total Work Time</span><strong style="color:#fbbf24;">${esc(formatDurationMin(sum.total_time_minutes))}</strong></div>
            <div class="ai-dim-box"><span>Attendance (P / A)</span><strong>${sum.attendance_present || 0} / ${sum.attendance_absent || 0}</strong></div>
          </div>

          <div class="ai-filter-bar ai-profile-filters">
            <select id="profFilterStatus" onchange="reloadEmpProfileFilters('${esc(e.emp_code)}')">
              <option value="">All Task Status</option>
              ${['pending', 'in_progress', 'under_review', 'flagged', 'approved', 'needs_revision', 'rejected'].map((st) => `<option value="${st}" ${filters.status === st ? 'selected' : ''}>${st}</option>`).join('')}
            </select>
            <select id="profFilterDept" onchange="reloadEmpProfileFilters('${esc(e.emp_code)}')">
              <option value="">All Departments</option>
              ${depts.map((d) => `<option value="${esc(d)}" ${filters.department === d ? 'selected' : ''}>${esc(d)}</option>`).join('')}
            </select>
            <select id="profFilterProj" onchange="reloadEmpProfileFilters('${esc(e.emp_code)}')">
              <option value="">All Projects</option>
              ${projects.map((p) => `<option value="${p.id}" ${Number(filters.project_id) === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
            </select>
            <input type="date" id="profFilterDateFrom" value="${esc(filters.date_from || '')}" onchange="reloadEmpProfileFilters('${esc(e.emp_code)}')" title="Assigned From Date" />
          </div>

          <div class="mode-switcher" id="profSubTabBar" style="flex-wrap:wrap;">
            <button type="button" class="mode-tab active" onclick="switchProfSubTab(this, 'profTabTasks')">Work &amp; Timeline (${(data.tasks || []).length})</button>
            <button type="button" class="mode-tab" onclick="switchProfSubTab(this, 'profTabFiles')">Uploaded Files (${(data.submissions || []).length})</button>
            <button type="button" class="mode-tab" onclick="switchProfSubTab(this, 'profTabSkills')">Skills &amp; Feedback</button>
            <button type="button" class="mode-tab" onclick="switchProfSubTab(this, 'profTabAtt')">Attendance (${(data.attendance_history || []).length})</button>
          </div>

          <div id="profTabTasks" class="prof-subpanel">
            ${(data.tasks || []).length ? data.tasks.map((t) => {
              const latest = t.latest_submission;
              const files = Array.isArray(t.uploaded_files) ? t.uploaded_files : [];
              const workSummary = latest?.deliverable_summary || t.description || '';
              return `
                <div class="emp-work-timeline-item">
                  <div class="ai-task-top">
                    <div style="cursor:pointer;" onclick="openTaskDetailModal(${t.id})">
                      <strong>${esc(t.task_code)}: ${esc(t.title)}</strong>
                      <div class="muted-sm">${esc(t.department)}${t.project_name ? ` &bull; ${esc(t.project_name)}` : ''}</div>
                    </div>
                    <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                      ${renderEmployeeCompletionBadge({ ...t, submission_count: t.submission_count })}
                      ${formatTaskStatusBadge(t.status)}
                      ${t.latest_score !== null && t.latest_score !== undefined ? `<span class="badge badge-blue">${t.latest_score}/100</span>` : ''}
                    </div>
                  </div>
                  <div class="emp-time-chips">
                    <span class="emp-time-chip"><i class="fa-regular fa-calendar-plus"></i> Started / Assigned: ${esc(formatShortDt(t.assigned_at || t.created_at))}</span>
                    <span class="emp-time-chip"><i class="fa-regular fa-calendar-check"></i> Completed / Uploaded: ${esc(t.completed_at_display ? formatShortDt(t.completed_at_display) : 'Ongoing')}</span>
                    <span class="emp-time-chip"><i class="fa-regular fa-hourglass-half"></i> Deadline: ${esc(formatShortDt(t.deadline_at))}</span>
                    <span class="emp-time-chip"><i class="fa-solid fa-stopwatch"></i> Time Worked: ${esc(formatDurationMin(t.time_spent_minutes))}</span>
                  </div>
                  ${workSummary ? `<p class="muted-sm" style="margin:8px 0 4px;">${esc(workSummary)}</p>` : ''}
                  <div class="toolbar-actions" style="margin-top:8px;">
                    <button type="button" class="btn-outline-sm" onclick="openTaskDetailModal(${t.id})"><i class="fa-solid fa-magnifying-glass-chart"></i> Full Work &amp; AI Report</button>
                    ${files.map((f) => `<button type="button" class="btn-outline-sm" onclick="downloadSubmissionFile(${f.submission_id})"><i class="fa-solid fa-file-arrow-down"></i> ${esc(f.file_name)} (v${f.version_number})</button>`).join('')}
                    ${latest?.github_pr_url ? `<a href="${esc(latest.github_pr_url)}" target="_blank" rel="noopener" class="btn-outline-sm" style="text-decoration:none;"><i class="fa-brands fa-github"></i> Link</a>` : ''}
                  </div>
                </div>
              `;
            }).join('') : '<p class="muted-sm">No tasks or work entries match these filters.</p>'}
          </div>

          <div id="profTabFiles" class="prof-subpanel hidden">
            ${(data.submissions || []).length ? data.submissions.map((s) => `
              <div class="ai-hist-item" style="margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <div>
                  <strong>${esc(s.file_name || `Submission v${s.version_number}`)}</strong>
                  <div class="muted-sm">Task #${s.task_id} &bull; ${esc(String(s.submitted_at || '').slice(0, 16).replace('T', ' '))} &bull; Declared AI: ${s.declared_ai_pct}%</div>
                  <div class="muted-sm">${esc(s.deliverable_summary)}</div>
                </div>
                ${s.file_name ? `<button type="button" class="btn-outline-sm" onclick="downloadSubmissionFile(${s.id})"><i class="fa-solid fa-download"></i> Download</button>` : ''}
              </div>
            `).join('') : '<p class="muted-sm">No uploaded deliverables yet.</p>'}
          </div>

          <div id="profTabSkills" class="prof-subpanel hidden">
            <div class="ai-hist-item" style="margin-bottom:10px;">
              <strong>AI Skill Analysis</strong>
              <p class="muted-sm" style="margin:4px 0;">Strengths: ${sa.strengths?.length ? sa.strengths.map(esc).join(', ') : 'Developing track record'}</p>
              ${sa.improvement_areas?.length ? `<p class="muted-sm" style="color:#fbbf24;">Areas Needing Focus: ${sa.improvement_areas.map(esc).join(', ')}</p>` : ''}
            </div>
            ${(data.manager_feedback || []).map((f) => `
              <div class="ai-hist-item" style="margin-bottom:8px;">
                <strong>Task #${f.task_id} — ${esc(f.decision)}</strong>
                <div class="muted-sm">${esc(f.feedback)} ${f.override_reason ? `(Override: ${esc(f.override_reason)})` : ''} &bull; By ${esc(f.reviewed_by || '-')}</div>
              </div>
            `).join('') || '<p class="muted-sm">No manager review feedback logged yet.</p>'}
          </div>

          <div id="profTabAtt" class="prof-subpanel hidden">
            <div class="table-wrap">
              <table>
                <thead><tr><th>Date</th><th>Status</th><th>Mode</th><th>In</th><th>Out</th><th>Hours</th></tr></thead>
                <tbody>
                  ${(data.attendance_history || []).slice(0, 20).map((a) => `
                    <tr>
                      <td>${esc(a.date)}</td>
                      <td>${esc(a.status)}</td>
                      <td>${esc(a.attendance_mode || 'office')}</td>
                      <td>${esc(a.check_in_hhmm || a.marked_time || '-')}</td>
                      <td>${esc(a.check_out_hhmm || '-')}</td>
                      <td>${a.working_hours || 0}h</td>
                    </tr>
                  `).join('') || '<tr><td colspan="6" class="muted-sm">No attendance logs yet.</td></tr>'}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `, { wide: true });
    } catch (err) {
      showToast(err.message);
    }
  };

  window.switchProfSubTab = function (btn, panelId) {
    btn.closest('#profSubTabBar')?.querySelectorAll('.mode-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    btn.closest('.modal-body')?.querySelectorAll('.prof-subpanel').forEach((p) => p.classList.toggle('hidden', p.id !== panelId));
  };

  window.reloadEmpProfileFilters = function (empCode) {
    window.openEmployeeProfileModal(empCode, {
      status: document.getElementById('profFilterStatus')?.value || '',
      department: document.getElementById('profFilterDept')?.value || '',
      project_id: document.getElementById('profFilterProj')?.value || '',
      date_from: document.getElementById('profFilterDateFrom')?.value || ''
    });
  };

  /* ==================== COMPANY DOCUMENT MANAGEMENT ==================== */
  window.loadDocumentsTab = async function () {
    const q = document.getElementById('docSearchInput')?.value.trim() || '';
    const category = document.getElementById('docFilterCat')?.value || '';
    const [metaRes, docsRes] = await Promise.all([
      aiState.meta.departments.length ? Promise.resolve(aiState.meta) : api('/api/tasks/meta'),
      api(`/api/documents?q=${encodeURIComponent(q)}&category=${encodeURIComponent(category)}`)
    ]);
    aiState.meta = metaRes;
    aiState.documents = docsRes.documents || [];
    fillDepartmentSelects(metaRes.departments || []);

    const list = document.getElementById('documentsVaultList');
    if (list) {
      list.innerHTML = aiState.documents.length
        ? aiState.documents.map((d) => `
          <div class="ai-doc-item">
            <div class="ai-task-top">
              <div>
                <strong>${esc(d.title)}</strong>
                <div class="muted-sm">${esc(d.file_name)} &bull; ${esc(d.department)} &bull; ${(d.file_size_bytes / 1024).toFixed(1)} KB</div>
                <div class="muted-sm">Uploaded by ${esc(d.uploaded_by)} &bull; ${esc(String(d.created_at || '').slice(0, 16).replace('T', ' '))}</div>
              </div>
              <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;">
                <span class="badge badge-blue">${esc(d.category)}</span>
                <span class="badge badge-muted">${esc(d.access_level)}</span>
              </div>
            </div>
            <div class="toolbar-actions" style="margin-top:8px;">
              <button type="button" class="btn-outline-sm" onclick="downloadCompanyDoc(${d.id})"><i class="fa-solid fa-download"></i> Download</button>
              ${(isManagerRole(state.user?.role) || d.uploaded_by === state.user?.username) ? `<button type="button" class="btn-danger-sm" onclick="deleteCompanyDoc(${d.id})"><i class="fa-solid fa-trash"></i></button>` : ''}
            </div>
          </div>
        `).join('')
        : `<p class="muted-sm">No documents found in vault.</p>`;
    }
  };

  window.downloadCompanyDoc = async function (docId) {
    try {
      const res = await api(`/api/documents/${docId}/download`);
      triggerBase64Download(res.file_name, res.file_content_base64, res.file_mime);
    } catch (err) {
      showToast(err.message);
    }
  };

  window.deleteCompanyDoc = async function (docId) {
    try {
      await api(`/api/documents/${docId}`, { method: 'DELETE' });
      showToast('Document deleted.');
      await window.loadDocumentsTab();
    } catch (err) {
      showToast(err.message);
    }
  };

  document.getElementById('docUploadForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const fileInp = document.getElementById('docFile');
      const fileObj = await readFileAsBase64(fileInp?.files?.[0]);
      if (!fileObj) return showToast('Select a file to upload.');
      await api('/api/documents', {
        method: 'POST',
        body: {
          title: document.getElementById('docTitle').value.trim(),
          category: document.getElementById('docCategory').value,
          department: document.getElementById('docDept').value,
          access_level: document.getElementById('docAccess').value,
          file_name: fileObj.name,
          file_mime: fileObj.type,
          file_content_base64: fileObj.data
        }
      });
      e.target.reset();
      showToast('Company document uploaded!');
      await window.loadDocumentsTab();
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('docSearchInput')?.addEventListener('input', () => window.loadDocumentsTab());
  document.getElementById('docFilterCat')?.addEventListener('change', () => window.loadDocumentsTab());
})();
