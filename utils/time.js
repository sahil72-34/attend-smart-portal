/**
 * Server-side timezone-aware date & time utilities.
 * Uses Intl.DateTimeFormat so office attendance timings are computed
 * accurately in the configured company timezone regardless of host OS timezone.
 */

function getPartsInTimezone(date = new Date(), timeZone = 'Asia/Kolkata') {
  const tz = validateTimeZone(timeZone);
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  const parts = {};
  for (const p of dtf.formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    timeStr: `${hour}:${parts.minute}:${parts.second}`,
    hhmm: `${hour}:${parts.minute}`,
    minutesOfDay: parseInt(hour, 10) * 60 + parseInt(parts.minute, 10)
  };
}

function validateTimeZone(tz) {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz || 'Asia/Kolkata' });
    return tz || 'Asia/Kolkata';
  } catch {
    return 'Asia/Kolkata';
  }
}

function parseHHMMToMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return 9 * 60;
  const [h, m] = hhmm.split(':').map((n) => parseInt(n, 10));
  if (Number.isNaN(h) || Number.isNaN(m)) return 9 * 60;
  return h * 60 + m;
}

/**
 * Evaluates check-in status against office start time and grace period.
 * Example: start = 09:00, grace = 10 -> check-in at 09:10 is Present, 09:11+ is Late.
 */
function evaluateCheckInStatus(checkInMinutes, officeStartHHMM, graceMinutes) {
  const startMin = parseHHMMToMinutes(officeStartHHMM);
  const grace = Math.max(0, parseInt(graceMinutes, 10) || 0);
  const cutoff = startMin + grace;
  if (checkInMinutes > cutoff) {
    return {
      status: 'L',
      lateMinutes: checkInMinutes - startMin
    };
  }
  return {
    status: 'P',
    lateMinutes: 0
  };
}

function calculateWorkingHours(checkInIso, checkOutIso) {
  if (!checkInIso || !checkOutIso) return 0;
  const start = new Date(checkInIso).getTime();
  const end = new Date(checkOutIso).getTime();
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return 0;
  return Math.round(((end - start) / 3600000) * 100) / 100;
}

function getDateRangeBounds(period, baseDateStr, timeZone = 'Asia/Kolkata') {
  const today = baseDateStr || getPartsInTimezone(new Date(), timeZone).dateStr;
  const [y, m, d] = today.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));

  if (period === 'daily') {
    return { from: today, to: today };
  }
  if (period === 'weekly') {
    const dayOfWeek = dt.getUTCDay(); // 0=Sun..6=Sat
    const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const start = new Date(dt);
    start.setUTCDate(dt.getUTCDate() + diffToMon);
    const end = new Date(start);
    end.setUTCDate(start.getUTCDate() + 6);
    return {
      from: start.toISOString().slice(0, 10),
      to: end.toISOString().slice(0, 10)
    };
  }
  if (period === 'monthly') {
    const start = `${y}-${String(m).padStart(2, '0')}-01`;
    const endDt = new Date(Date.UTC(y, m, 0));
    return {
      from: start,
      to: endDt.toISOString().slice(0, 10)
    };
  }
  return { from: today, to: today };
}

module.exports = {
  getPartsInTimezone,
  validateTimeZone,
  parseHHMMToMinutes,
  evaluateCheckInStatus,
  calculateWorkingHours,
  getDateRangeBounds
};
