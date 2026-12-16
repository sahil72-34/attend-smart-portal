/* ==================== GPS GEOFENCING, HOME LOCATION, OFFLINE SYNC & ADMIN MAP ==================== */
(function () {
  const QUEUE_KEY = 'attendx_pending_gps_queue_v1';
  const gpsState = {
    myStatus: null,
    adminData: null,
    leaves: [],
    homeMap: null,
    homeMarker: null,
    homeCircle: null,
    adminMap: null,
    adminMarkers: []
  };

  function getPendingQueue() {
    try {
      const raw = localStorage.getItem(QUEUE_KEY);
      const parsed = JSON.parse(raw || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function savePendingQueue(list) {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(list));
    renderPendingQueueBanner();
  }

  function renderPendingQueueBanner() {
    const q = getPendingQueue();
    const banner = document.getElementById('gpsPendingSyncBanner');
    const txt = document.getElementById('gpsPendingSyncText');
    if (!banner || !txt) return;
    banner.classList.toggle('hidden', q.length === 0);
    if (q.length > 0) {
      txt.textContent = `${q.length} offline GPS attendance action(s) queued (Pending Sync). Original event time will be verified by the server without silent backdating.`;
    }
  }

  function detectConnectionType() {
    const sel = document.getElementById('gpsConnType');
    if (sel && sel.value) return sel.value;
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (conn?.type === 'cellular') return 'mobile_data';
    if (conn?.type === 'wifi') return state.network?.isAuthorizedNetwork ? 'company_wifi' : 'personal_wifi';
    return 'other';
  }

  function detectPlatform() {
    if (window.TejaskpAndroidBridge) return 'android_app';
    return window.innerWidth <= 900 ? 'mobile_browser' : 'desktop_browser';
  }

  async function captureHighPrecisionGps() {
    // 1. Prefer native Android Location Bridge when running inside the 3 signed Android APKs
    if (window.TejaskpAndroidBridge && typeof window.TejaskpAndroidBridge.getLastKnownJson === 'function') {
      try {
        const raw = window.TejaskpAndroidBridge.getLastKnownJson();
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Number.isFinite(Number(parsed.latitude)) && Number.isFinite(Number(parsed.longitude))) {
            return {
              latitude: Number(parsed.latitude),
              longitude: Number(parsed.longitude),
              accuracy: Number(parsed.accuracy || 15),
              is_mock_location: Boolean(parsed.isMock),
              integrity_signal: String(parsed.integrity || 'android-keystore'),
              device_platform: 'android_app'
            };
          }
        }
      } catch {}
    }

    // 2. Fallback to standard W3C Browser Geolocation API
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        return reject({ code: 'UNAVAILABLE', message: 'GPS geolocation unavailable on this device.' });
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: Math.round(pos.coords.accuracy || 0),
          is_mock_location: false,
          integrity_signal: 'web-geolocation',
          device_platform: detectPlatform()
        }),
        (err) => {
          reject({
            code: err.code === 1 ? 'PERMISSION_DENIED' : 'GPS_ERROR',
            message: err.code === 1
              ? 'Location permission denied (GREY status). Please allow GPS access.'
              : 'Could not determine GPS coordinates.'
          });
        },
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 10000 }
      );
    });
  }

  function renderFallbackMapBox(container, lat, lng, onSelect) {
    container.innerHTML = `
      <div style="padding:14px;display:flex;flex-direction:column;justify-content:center;align-items:center;height:100%;text-align:center;gap:8px;cursor:crosshair;">
        <i class="fa-solid fa-map-pin" style="font-size:24px;color:#60a5fa;"></i>
        <strong style="font-size:13px;">Interactive Coordinate Selector</strong>
        <span class="muted-sm">${Number.isFinite(lat) ? `Pinned: ${lat.toFixed(5)}, ${lng.toFixed(5)}` : 'Tap Use Current GPS or enter Latitude & Longitude below'}</span>
      </div>
    `;
    if (onSelect && Number.isFinite(lat) && Number.isFinite(lng)) {
      container.onclick = () => onSelect(lat, lng);
    }
  }

  function initOrUpdateHomeMap(lat, lng, radiusM = 200) {
    const box = document.getElementById('homeLocationMap');
    if (!box) return;
    const centerLat = Number.isFinite(Number(lat)) && Number(lat) !== 0 ? Number(lat) : 23.0225;
    const centerLng = Number.isFinite(Number(lng)) && Number(lng) !== 0 ? Number(lng) : 72.5714;

    if (typeof L === 'undefined') {
      renderFallbackMapBox(box, Number(lat), Number(lng));
      return;
    }

    if (!gpsState.homeMap) {
      gpsState.homeMap = L.map(box).setView([centerLat, centerLng], 15);
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19,
        attribution: '&copy; Esri &amp; OpenStreetMap Contributors'
      }).addTo(gpsState.homeMap);

      gpsState.homeMap.on('click', (ev) => {
        const la = Number(ev.latlng.lat.toFixed(6));
        const lo = Number(ev.latlng.lng.toFixed(6));
        const latInp = document.getElementById('homeRegLat');
        const lngInp = document.getElementById('homeRegLng');
        if (latInp) latInp.value = la;
        if (lngInp) lngInp.value = lo;
        initOrUpdateHomeMap(la, lo, radiusM);
      });
    } else {
      gpsState.homeMap.setView([centerLat, centerLng], 15);
    }

    if (Number.isFinite(Number(lat)) && Number(lat) !== 0) {
      if (gpsState.homeMarker) gpsState.homeMarker.remove();
      if (gpsState.homeCircle) gpsState.homeCircle.remove();
      gpsState.homeMarker = L.marker([centerLat, centerLng]).addTo(gpsState.homeMap);
      gpsState.homeCircle = L.circle([centerLat, centerLng], {
        radius: Number(radiusM || 200),
        color: '#3b82f6',
        fillOpacity: 0.16
      }).addTo(gpsState.homeMap);
    }
    setTimeout(() => gpsState.homeMap?.invalidateSize?.(), 150);
  }

  function renderGpsBadge(status) {
    const labels = {
      GREEN: 'GREEN • Inside Radius',
      RED: 'RED • Outside Radius',
      YELLOW: 'YELLOW • Low Accuracy',
      ORANGE: 'ORANGE • Verification Pending',
      GREY: 'GREY • Permission Unavailable'
    };
    const st = status || 'ORANGE';
    return `<span class="gps-badge gps-${esc(st)}">${esc(labels[st] || st)}</span>`;
  }

  window.loadGpsAttendanceTab = async function () {
    renderPendingQueueBanner();
    const [statusRes, leavesRes] = await Promise.all([
      api('/api/gps/my-status'),
      api('/api/leaves')
    ]);
    gpsState.myStatus = statusRes;
    gpsState.leaves = leavesRes.leaves || [];

    const consentBtn = document.getElementById('gpsGrantConsentBtn');
    if (consentBtn) {
      if (statusRes.consent_granted) {
        consentBtn.innerHTML = `<i class="fa-solid fa-circle-check"></i> Consent Recorded`;
        consentBtn.className = 'btn-outline-sm';
      } else {
        consentBtn.innerHTML = `<i class="fa-solid fa-check"></i> Grant Location Consent`;
        consentBtn.className = 'btn-success-sm';
      }
    }

    const hl = statusRes.home_location || {};
    const statusLine = document.getElementById('gpsHomeStatusLine');
    if (statusLine) {
      statusLine.textContent = hl.approval_status === 'approved'
        ? `Approved Location: ${hl.label || 'Home Office'} (Radius: ${hl.permitted_radius_meters}m)`
        : hl.approval_status === 'pending'
          ? 'Home location submitted — awaiting Admin approval (ORANGE)'
          : 'First-time setup: Select your Home/Work location on the map and submit for Admin approval.';
    }

    const radInput = document.getElementById('gpsAllowedRadiusInfo');
    if (radInput) radInput.value = `${hl.permitted_radius_meters || 200} m`;

    const latestEv = (statusRes.recent_events || [])[0];
    const pill = document.getElementById('gpsLiveStatusPill');
    if (pill) {
      const displayStatus = latestEv?.gps_status || (hl.approval_status === 'approved' ? 'ORANGE' : 'ORANGE');
      pill.outerHTML = `<span id="gpsLiveStatusPill" class="gps-badge gps-${esc(displayStatus)}">${esc(displayStatus)}${latestEv?.distance_m !== null && latestEv?.distance_m !== undefined ? ` • ${latestEv.distance_m}m` : ''}</span>`;
    }

    const latInp = document.getElementById('homeRegLat');
    const lngInp = document.getElementById('homeRegLng');
    if (latInp && !latInp.value && hl.latitude) latInp.value = hl.latitude;
    if (lngInp && !lngInp.value && hl.longitude) lngInp.value = hl.longitude;
    const lblInp = document.getElementById('homeRegLabel');
    if (lblInp && !lblInp.value && hl.label) lblInp.value = hl.label;

    initOrUpdateHomeMap(hl.latitude || latInp?.value, hl.longitude || lngInp?.value, hl.permitted_radius_meters || 200);

    // Recent GPS History & Requests
    const histBox = document.getElementById('myGpsHistoryList');
    if (histBox) {
      const evHtml = (statusRes.recent_events || []).slice(0, 10).map((ev) => `
        <div class="ai-hist-item">
          <div class="ai-task-top">
            <div>
              <strong>${esc(ev.event_type.replace('_', ' ').toUpperCase())}</strong> &bull; ${esc(String(ev.created_at || '').slice(0, 16).replace('T', ' '))}
              <div class="muted-sm">Dist: ${ev.distance_m !== null && ev.distance_m !== undefined ? `${ev.distance_m}m / ${ev.permitted_radius_m}m` : '-'} &bull; Accuracy: ${ev.accuracy_m !== null ? `±${Math.round(ev.accuracy_m)}m` : '-'} &bull; ${esc(ev.connection_type)}</div>
            </div>
            ${renderGpsBadge(ev.gps_status)}
          </div>
          ${ev.offline_queued ? `<span class="badge badge-amber" style="margin-top:4px;">Pending Sync Verified (${esc(ev.client_event_time || '')})</span>` : ''}
          ${ev.explanation ? `<div class="muted-sm" style="margin-top:4px;"><strong>Explanation:</strong> ${esc(ev.explanation)}</div>` : ''}
          ${ev.review_notes ? `<div class="muted-sm"><strong>Admin Review (${esc(ev.review_status)}):</strong> ${esc(ev.review_notes)}</div>` : ''}
        </div>
      `).join('');
      const reqHtml = (statusRes.requests || []).slice(0, 5).map((r) => `
        <div class="ai-hist-item">
          <div class="ai-task-top">
            <strong>Location Request: ${esc(r.address_label)}</strong>
            <span class="badge ${r.status === 'approved' ? 'badge-green' : r.status === 'rejected' ? 'badge-red' : 'badge-amber'}">${esc(r.status.toUpperCase())}</span>
          </div>
          <div class="muted-sm">${esc(r.request_type)} &bull; ${esc(String(r.created_at || '').slice(0, 16).replace('T', ' '))}${r.review_notes ? ` • Note: ${esc(r.review_notes)}` : ''}</div>
        </div>
      `).join('');
      histBox.innerHTML = (evHtml || reqHtml) ? `${evHtml}${reqHtml}` : `<p class="muted-sm">No GPS verification history yet.</p>`;
    }

    const lvBox = document.getElementById('myLeavesList');
    if (lvBox) {
      lvBox.innerHTML = gpsState.leaves.length
        ? gpsState.leaves.map((l) => `
          <div class="ai-hist-item">
            <div class="ai-task-top">
              <strong>${esc(l.leave_date)} (${esc(l.leave_type.toUpperCase())})</strong>
              <span class="badge ${l.status === 'approved' ? 'badge-green' : l.status === 'rejected' ? 'badge-red' : 'badge-amber'}">${esc(l.status.toUpperCase())}</span>
            </div>
            <div class="muted-sm">${esc(l.reason)}${l.review_notes ? ` • Review: ${esc(l.review_notes)}` : ''}</div>
          </div>
        `).join('')
        : `<p class="muted-sm">No leave requests submitted yet.</p>`;
    }

    const lvDate = document.getElementById('lvDate');
    if (lvDate && !lvDate.value) lvDate.value = state.selectedDate;
  };

  document.getElementById('gpsGrantConsentBtn')?.addEventListener('click', async () => {
    try {
      await api('/api/gps/consent', { method: 'POST', body: {} });
      showToast('Location verification privacy consent recorded!');
      await window.loadGpsAttendanceTab();
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('gpsViewPrivacyBtn')?.addEventListener('click', async () => {
    try {
      const p = await api('/api/gps/privacy-policy');
      openModal(`GPS Privacy & Data Protection Policy (v${p.version})`, `
        <p class="sub-text">Retention Period: <strong>${p.retention_days} days</strong> &bull; Default Geofence Radius: <strong>${p.default_radius_meters}m</strong></p>
        <ul style="padding-left:18px;display:flex;flex-direction:column;gap:8px;font-size:13.5px;">
          ${(p.points || []).map((pt) => `<li>${esc(pt)}</li>`).join('')}
        </ul>
      `);
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('gpsCaptureHomeBtn')?.addEventListener('click', async () => {
    try {
      const gps = await captureHighPrecisionGps();
      document.getElementById('homeRegLat').value = gps.latitude.toFixed(6);
      document.getElementById('homeRegLng').value = gps.longitude.toFixed(6);
      initOrUpdateHomeMap(gps.latitude, gps.longitude, gpsState.myStatus?.home_location?.permitted_radius_meters || 200);
      showToast(`GPS captured (±${Math.round(gps.accuracy || 0)}m)! Now tap Submit Location.`);
    } catch (err) {
      showToast(err.message || 'Could not capture current GPS.');
    }
  });

  document.getElementById('homeRegSubmitBtn')?.addEventListener('click', async () => {
    try {
      const lat = Number(document.getElementById('homeRegLat').value);
      const lng = Number(document.getElementById('homeRegLng').value);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return showToast('Click on the map or tap Use Current GPS first.');
      }
      await api('/api/gps/home-location', {
        method: 'POST',
        body: {
          latitude: lat,
          longitude: lng,
          address_label: document.getElementById('homeRegLabel').value.trim() || 'Home / Remote Office',
          reason: document.getElementById('homeRegReason').value.trim(),
          consent_accepted: document.getElementById('homeRegConsentCheck').checked
        }
      });
      showToast('Location submitted for Admin approval!', 3500);
      await window.loadGpsAttendanceTab();
      await refreshNotifications();
    } catch (err) {
      showToast(err.message);
    }
  });

  let lastMismatchEventId = null;
  async function performGpsAttendance(action) {
    let payload = {
      action,
      connection_type: detectConnectionType(),
      device_platform: detectPlatform()
    };

    try {
      const gps = await captureHighPrecisionGps();
      payload = { ...payload, ...gps };
    } catch (gpsErr) {
      if (gpsErr.code === 'PERMISSION_DENIED') {
        payload.permission_denied = true;
      } else {
        showToast(gpsErr.message || 'Location permission unavailable (GREY status).');
        payload.permission_denied = true;
      }
    }

    if (!navigator.onLine) {
      const q = getPendingQueue();
      q.push({ ...payload, offline_queued: true, client_event_time: new Date().toISOString() });
      savePendingQueue(q);
      showToast('No internet: Attendance queued locally as Pending Sync!', 4000);
      return;
    }

    try {
      const res = await api('/api/gps/attendance', { method: 'POST', body: payload });
      const g = res.geofence || {};
      const readout = document.getElementById('gpsLiveReadout');
      if (readout) {
        readout.innerHTML = `
          <div class="ai-task-top">
            <strong>${action === 'check_in' ? 'Checked In' : 'Checked Out'}</strong>
            ${renderGpsBadge(g.gps_status)}
          </div>
          <div class="muted-sm" style="margin-top:4px;">${esc(g.reason || '')}</div>
          ${res.security?.flags?.length ? `<div class="muted-sm" style="color:#fbbf24;margin-top:4px;">Security Flags: ${res.security.flags.map(esc).join(', ')}</div>` : ''}
        `;
      }

      const mismatchBox = document.getElementById('gpsMismatchAlertBox');
      if (mismatchBox) {
        if (g.gps_status === 'RED' || g.gps_status === 'YELLOW') {
          lastMismatchEventId = res.event?.id || null;
          document.getElementById('gpsMismatchReasonText').textContent = g.reason;
          mismatchBox.classList.remove('hidden');
        } else {
          mismatchBox.classList.add('hidden');
        }
      }

      showToast(`GPS ${action.replace('_', ' ')} recorded (${g.gps_status})`, 3500);
      await window.loadGpsAttendanceTab();
      await refreshNotifications();
    } catch (err) {
      if (err.message && /Failed to fetch|NetworkError/i.test(err.message)) {
        const q = getPendingQueue();
        q.push({ ...payload, offline_queued: true, client_event_time: new Date().toISOString() });
        savePendingQueue(q);
        showToast('Connection lost: Queued as Pending Sync!', 4000);
      } else {
        showToast(err.message);
      }
    }
  }

  document.getElementById('gpsCheckInBtn')?.addEventListener('click', () => performGpsAttendance('check_in'));
  document.getElementById('gpsCheckOutBtn')?.addEventListener('click', () => performGpsAttendance('check_out'));

  async function syncPendingGpsQueue() {
    const q = getPendingQueue();
    if (!q.length || !navigator.onLine) return;
    const remaining = [];
    for (const item of q) {
      try {
        await api('/api/gps/attendance', { method: 'POST', body: item });
      } catch {
        remaining.push(item);
      }
    }
    savePendingQueue(remaining);
    if (!remaining.length) {
      showToast('Offline Pending Sync attendance verified & synced with server!');
      if (state.activeTab === 'gpsAttendanceTab') await window.loadGpsAttendanceTab();
    }
  }
  document.getElementById('gpsSyncQueueBtn')?.addEventListener('click', syncPendingGpsQueue);
  window.addEventListener('online', syncPendingGpsQueue);

  document.getElementById('gpsSubmitExpBtn')?.addEventListener('click', async () => {
    try {
      const exp = document.getElementById('gpsMismatchExpInput').value.trim();
      if (!exp || !lastMismatchEventId) return showToast('Enter an explanation first.');
      await api(`/api/gps/events/${lastMismatchEventId}/explanation`, {
        method: 'POST',
        body: { explanation: exp }
      });
      document.getElementById('gpsMismatchExpInput').value = '';
      showToast('Explanation submitted to Admin!');
      await window.loadGpsAttendanceTab();
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('gpsFocusChangeReqBtn')?.addEventListener('click', () => {
    document.getElementById('homeRegReason')?.focus();
    document.getElementById('homeRegLabel')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    showToast('Select new location on the map, enter Reason, and submit for Admin approval.');
  });

  document.getElementById('leaveRequestForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/leaves', {
        method: 'POST',
        body: {
          leave_date: document.getElementById('lvDate').value,
          leave_type: document.getElementById('lvType').value,
          reason: document.getElementById('lvReason').value.trim()
        }
      });
      e.target.reset();
      showToast('Leave request submitted!');
      await window.loadGpsAttendanceTab();
    } catch (err) {
      showToast(err.message);
    }
  });

  /* ==================== ADMIN GPS DASHBOARD & MAP ==================== */
  function renderAdminGpsMap(data) {
    const box = document.getElementById('adminGpsMap');
    if (!box) return;
    if (!data.can_view_precise_coords) {
      box.innerHTML = `<div style="padding:20px;text-align:center;"><i class="fa-solid fa-lock"></i><p class="muted-sm">Precise GPS coordinates are restricted to Company Admins &amp; Super Admins for privacy protection.</p></div>`;
      return;
    }

    const points = [];
    for (const emp of data.employees || []) {
      if (emp.home_lat && emp.home_lng) {
        points.push({ lat: Number(emp.home_lat), lng: Number(emp.home_lng), label: `${emp.name} (${emp.emp_code}) Approved`, color: '#3b82f6', radius: emp.effective_radius_meters || 200 });
      }
    }
    for (const ev of (data.events || []).slice(0, 40)) {
      if (ev.captured_lat && ev.captured_lng) {
        const col = ev.gps_status === 'GREEN' ? '#10b981' : ev.gps_status === 'RED' ? '#ef4444' : '#f59e0b';
        points.push({ lat: Number(ev.captured_lat), lng: Number(ev.captured_lng), label: `${ev.employee_name || ev.employee_code} [${ev.gps_status}] ${ev.distance_m ?? '-'}m`, color: col });
      }
    }

    if (typeof L === 'undefined') {
      renderFallbackMapBox(box, points[0]?.lat, points[0]?.lng);
      return;
    }

    const cLat = points[0]?.lat || 23.0225;
    const cLng = points[0]?.lng || 72.5714;
    if (!gpsState.adminMap) {
      gpsState.adminMap = L.map(box).setView([cLat, cLng], 11);
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19,
        attribution: '&copy; Esri &amp; OpenStreetMap Contributors'
      }).addTo(gpsState.adminMap);
    } else {
      gpsState.adminMap.setView([cLat, cLng], 11);
    }

    for (const m of gpsState.adminMarkers) m.remove();
    gpsState.adminMarkers = [];
    for (const pt of points) {
      const m = L.circleMarker([pt.lat, pt.lng], { radius: 7, color: pt.color, fillColor: pt.color, fillOpacity: 0.8 }).bindPopup(esc(pt.label)).addTo(gpsState.adminMap);
      gpsState.adminMarkers.push(m);
      if (pt.radius) {
        const c = L.circle([pt.lat, pt.lng], { radius: pt.radius, color: pt.color, fillOpacity: 0.08 }).addTo(gpsState.adminMap);
        gpsState.adminMarkers.push(c);
      }
    }
    setTimeout(() => gpsState.adminMap?.invalidateSize?.(), 150);
  }

  window.loadAdminGpsTab = async function () {
    const q = document.getElementById('adminGpsSearch')?.value.trim() || '';
    const gpsSt = document.getElementById('adminGpsStatusFilter')?.value || '';
    const revSt = document.getElementById('adminGpsReviewFilter')?.value || '';
    const dt = document.getElementById('adminGpsDateFilter')?.value || '';

    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (gpsSt) params.set('gps_status', gpsSt);
    if (revSt) params.set('review_status', revSt);
    if (dt) params.set('date', dt);

    const [data, leavesRes] = await Promise.all([
      api(`/api/gps/admin/dashboard?${params.toString()}`),
      api('/api/leaves?status=pending')
    ]);
    gpsState.adminData = data;

    const s = data.summary || {};
    const kpiBox = document.getElementById('adminGpsKpis');
    if (kpiBox) {
      kpiBox.innerHTML = `
        <div class="stat-card blue"><div class="stat-icon"><i class="fa-solid fa-house-circle-check"></i></div><div><span>Approved Locations</span><h3>${s.approved_locations || 0}</h3></div></div>
        <div class="stat-card amber"><div class="stat-icon"><i class="fa-solid fa-clock"></i></div><div><span>Pending Approvals</span><h3>${s.pending_requests || 0}</h3></div></div>
        <div class="stat-card green"><div class="stat-icon"><i class="fa-solid fa-circle-check"></i></div><div><span>GREEN Verified</span><h3>${s.green_events || 0}</h3></div></div>
        <div class="stat-card red"><div class="stat-icon"><i class="fa-solid fa-triangle-exclamation"></i></div><div><span>Mismatch Alerts</span><h3>${s.alert_events || 0}</h3></div></div>
      `;
    }

    const stCfg = data.settings || {};
    if (document.getElementById('cfgGpsRadius')) document.getElementById('cfgGpsRadius').value = stCfg.default_gps_radius_meters || 200;
    if (document.getElementById('cfgGpsAccuracy')) document.getElementById('cfgGpsAccuracy').value = stCfg.min_gps_accuracy_meters || 100;
    if (document.getElementById('cfgGpsRetention')) document.getElementById('cfgGpsRetention').value = stCfg.gps_retention_days || 90;

    renderAdminGpsMap(data);

    const reqBox = document.getElementById('adminGpsRequestsList');
    if (reqBox) {
      reqBox.innerHTML = (data.requests || []).length
        ? data.requests.map((r) => `
          <div class="ai-hist-item">
            <div class="ai-task-top">
              <div>
                <strong>${esc(r.employee_name || r.employee_code)} (#${esc(r.employee_code)})</strong>
                <div class="muted-sm">${esc(r.address_label)} &bull; ${esc(r.request_type)}</div>
                ${r.requested_lat ? `<div class="muted-sm">${r.requested_lat.toFixed(5)}, ${r.requested_lng.toFixed(5)}</div>` : ''}
                ${r.reason ? `<div class="muted-sm">Reason: ${esc(r.reason)}</div>` : ''}
              </div>
              <span class="badge ${r.status === 'approved' ? 'badge-green' : r.status === 'rejected' ? 'badge-red' : 'badge-amber'}">${esc(r.status.toUpperCase())}</span>
            </div>
            ${r.status === 'pending' && ['admin', 'super_admin', 'hr'].includes(state.user?.role) ? `
              <div class="toolbar-actions" style="margin-top:8px;">
                <input type="number" id="reqRad_${r.id}" value="${stCfg.default_gps_radius_meters || 200}" min="25" max="25000" style="width:95px;" title="Radius (meters)" />
                <button type="button" class="btn-success-sm" onclick="reviewGpsRequest(${r.id}, 'approved')"><i class="fa-solid fa-check"></i> Approve</button>
                <button type="button" class="btn-danger-sm" onclick="reviewGpsRequest(${r.id}, 'rejected')"><i class="fa-solid fa-xmark"></i> Reject</button>
              </div>` : ''}
          </div>
        `).join('')
        : `<p class="muted-sm">No location requests pending or logged.</p>`;
    }

    const evBody = document.getElementById('adminGpsEventsBody');
    if (evBody) {
      evBody.innerHTML = (data.events || []).length
        ? data.events.map((ev) => `
          <tr>
            <td data-label="Employee"><strong>${esc(ev.employee_name || ev.employee_code)}</strong> <span class="muted-sm">#${esc(ev.employee_code)}</span></td>
            <td data-label="Status">${renderGpsBadge(ev.gps_status)}</td>
            <td data-label="Distance">${ev.distance_m !== null && ev.distance_m !== undefined ? `${ev.distance_m}m / ${ev.permitted_radius_m}m` : '-'}</td>
            <td data-label="Accuracy">${ev.accuracy_m !== null ? `±${Math.round(ev.accuracy_m)}m` : '-'}${(ev.security_flags || []).length ? `<div class="muted-sm" style="color:#fbbf24;">${ev.security_flags.map(esc).join(', ')}</div>` : ''}</td>
            <td data-label="Connection">${esc(ev.connection_type)} / ${esc(ev.device_platform)}</td>
            <td data-label="Time & Coords">${esc(String(ev.created_at || '').slice(0, 16).replace('T', ' '))}${ev.captured_lat ? `<div class="muted-sm">${ev.captured_lat.toFixed(4)}, ${ev.captured_lng.toFixed(4)}</div>` : ''}</td>
            <td data-label="Review">
              ${ev.explanation ? `<div class="muted-sm">"${esc(ev.explanation)}"</div>` : ''}
              ${ev.review_status === 'pending' ? `
                <div class="status-group" style="margin-top:4px;">
                  <button type="button" class="btn-success-sm" onclick="reviewGpsEvent(${ev.id}, 'approved')">Approve</button>
                  <button type="button" class="btn-danger-sm" onclick="reviewGpsEvent(${ev.id}, 'rejected')">Reject</button>
                </div>` : `<span class="badge badge-muted">${esc(ev.review_status || 'none')}</span>`}
            </td>
          </tr>
        `).join('')
        : `<tr><td colspan="7" class="muted-sm">No GPS verification events match filters.</td></tr>`;
    }

    const lvList = document.getElementById('adminLeavesList');
    if (lvList) {
      const pendingLv = leavesRes.leaves || [];
      lvList.innerHTML = pendingLv.length
        ? pendingLv.map((l) => `
          <div class="ai-hist-item" style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <div>
              <strong>${esc(l.employee_name || l.employee_code)} (#${esc(l.employee_code)})</strong> &bull; ${esc(l.leave_date)} (${esc(l.leave_type)})
              <div class="muted-sm">${esc(l.reason)}</div>
            </div>
            <div class="status-group">
              <button type="button" class="btn-success-sm" onclick="reviewLeaveRequest(${l.id}, 'approved')">Approve</button>
              <button type="button" class="btn-danger-sm" onclick="reviewLeaveRequest(${l.id}, 'rejected')">Reject</button>
            </div>
          </div>
        `).join('')
        : `<p class="muted-sm">No pending leave requests.</p>`;
    }
  };

  window.reviewGpsRequest = async function (reqId, decision) {
    try {
      const rad = Number(document.getElementById(`reqRad_${reqId}`)?.value || 200);
      await api(`/api/gps/admin/requests/${reqId}/review`, {
        method: 'PATCH',
        body: { decision, radius_meters: rad }
      });
      showToast(`Location request ${decision}!`);
      await window.loadAdminGpsTab();
    } catch (err) {
      showToast(err.message);
    }
  };

  window.reviewGpsEvent = async function (evId, decision) {
    try {
      await api(`/api/gps/admin/events/${evId}/review`, {
        method: 'PATCH',
        body: { decision, review_notes: decision === 'approved' ? 'Verified by Admin' : 'Flagged after review' }
      });
      showToast(`GPS event ${decision}!`);
      await window.loadAdminGpsTab();
    } catch (err) {
      showToast(err.message);
    }
  };

  window.reviewLeaveRequest = async function (lvId, decision) {
    try {
      await api(`/api/leaves/${lvId}/review`, { method: 'PATCH', body: { decision } });
      showToast(`Leave ${decision}!`);
      await window.loadAdminGpsTab();
    } catch (err) {
      showToast(err.message);
    }
  };

  document.getElementById('cfgGpsSaveBtn')?.addEventListener('click', async () => {
    try {
      await api('/api/gps/admin/radius', {
        method: 'PATCH',
        body: {
          radius_meters: Number(document.getElementById('cfgGpsRadius').value || 200),
          min_gps_accuracy_meters: Number(document.getElementById('cfgGpsAccuracy').value || 100),
          gps_retention_days: Number(document.getElementById('cfgGpsRetention').value || 90)
        }
      });
      showToast('GPS policy & retention settings saved!');
      await window.loadAdminGpsTab();
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('cfgGpsPurgeBtn')?.addEventListener('click', async () => {
    try {
      const days = Number(document.getElementById('cfgGpsRetention').value || 90);
      const res = await api(`/api/gps/admin/purge-expired?days=${days}`, { method: 'DELETE' });
      showToast(`Retention purge done (events: ${res.purged_events}, attendance: ${res.purged_attendance})`);
      await window.loadAdminGpsTab();
    } catch (err) {
      showToast(err.message);
    }
  });

  ['adminGpsSearch', 'adminGpsStatusFilter', 'adminGpsReviewFilter', 'adminGpsDateFilter'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener(id === 'adminGpsSearch' ? 'input' : 'change', () => window.loadAdminGpsTab());
  });
  document.getElementById('adminGpsRefreshBtn')?.addEventListener('click', () => window.loadAdminGpsTab());

  /* ==================== ANDROID APPS MODAL (3 SIGNED BUILDS) ==================== */
  document.getElementById('openAndroidAppsBtn')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/app-downloads');
      const apps = res.apps || [];
      openModal('TEJASKP AI — Individual Android Apps (APK)', `
        <p class="sub-text">Three dedicated signed Android applications connecting securely to this backend:</p>
        <div class="ai-history-list">
          ${apps.map((a) => `
            <div class="ai-hist-item" style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
              <div>
                <strong><i class="fa-brands fa-android" style="color:#34d399;"></i> ${esc(a.name)}</strong>
                <div class="muted-sm">${esc(a.package_id)}${a.size_bytes ? ` • ${(a.size_bytes / (1024 * 1024)).toFixed(2)} MB` : ''}</div>
              </div>
              ${a.available
                ? `<a class="btn-primary" style="padding:7px 12px;font-size:12px;text-decoration:none;" href="${esc(a.download_url)}"><i class="fa-solid fa-download"></i> Download APK</a>`
                : `<span class="badge badge-muted">Local APK Artifact</span>`}
            </div>
          `).join('')}
        </div>
      `);
    } catch (err) {
      showToast(err.message);
    }
  });
})();
