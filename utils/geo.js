/**
 * Geolocation validation, Haversine distance, 5-tier geofencing status (GREEN/RED/YELLOW/ORANGE/GREY),
 * and advisory location security heuristics (no standalone claim of proven fraud).
 */

function isValidCoordinates(lat, lng) {
  if (lat === null || lat === undefined || lng === null || lng === undefined || lat === '' || lng === '') {
    return false;
  }
  const la = Number(lat);
  const lo = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return false;
  if (la < -90 || la > 90 || lo < -180 || lo > 180) return false;
  if (la === 0 && lo === 0) return false;
  return true;
}

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Returns distance in meters between two WGS84 coordinates.
 */
function calculateDistanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

function formatDistance(meters) {
  const m = Number(meters);
  if (!Number.isFinite(m)) return '-';
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(2)} km`;
}

/**
 * Evaluates geofence attendance status:
 *  - GREY: Location permission unavailable / no valid coordinates
 *  - ORANGE: Home/work attendance location not yet approved by Admin
 *  - YELLOW: GPS accuracy is insufficient (> maxAccuracyM)
 *  - GREEN: Inside permitted radius with sufficient GPS accuracy
 *  - RED: Outside permitted radius
 */
function evaluateGpsGeofence({
  capturedLat,
  capturedLng,
  accuracyM,
  approvedLat,
  approvedLng,
  homeApprovalStatus = 'unregistered',
  permittedRadiusM = 200,
  minAccuracyM = 100,
  permissionDenied = false
}) {
  const hasCaptured = !permissionDenied && isValidCoordinates(capturedLat, capturedLng);
  if (!hasCaptured) {
    return {
      gps_status: 'GREY',
      inside_radius: false,
      distance_m: null,
      permitted_radius_m: Number(permittedRadiusM || 200),
      reason: 'Location permission unavailable or GPS coordinates missing.'
    };
  }

  const acc = accuracyM !== null && accuracyM !== undefined && accuracyM !== '' ? Number(accuracyM) : null;
  if (acc !== null && (!Number.isFinite(acc) || acc > Number(minAccuracyM || 100))) {
    const dist = isValidCoordinates(approvedLat, approvedLng)
      ? calculateDistanceMeters(Number(approvedLat), Number(approvedLng), Number(capturedLat), Number(capturedLng))
      : null;
    return {
      gps_status: 'YELLOW',
      inside_radius: false,
      distance_m: dist,
      permitted_radius_m: Number(permittedRadiusM || 200),
      reason: `GPS accuracy (±${Math.round(acc)}m) exceeds permitted threshold (${Math.round(Number(minAccuracyM || 100))}m).`
    };
  }

  if (homeApprovalStatus !== 'approved' || !isValidCoordinates(approvedLat, approvedLng)) {
    return {
      gps_status: 'ORANGE',
      inside_radius: false,
      distance_m: null,
      permitted_radius_m: Number(permittedRadiusM || 200),
      reason: homeApprovalStatus === 'pending'
        ? 'Home/work attendance location is pending Admin approval.'
        : 'Approved home/work attendance location is not registered yet.'
    };
  }

  const distanceM = calculateDistanceMeters(
    Number(approvedLat),
    Number(approvedLng),
    Number(capturedLat),
    Number(capturedLng)
  );
  const radius = Math.max(25, Number(permittedRadiusM || 200));

  if (distanceM <= radius) {
    return {
      gps_status: 'GREEN',
      inside_radius: true,
      distance_m: distanceM,
      permitted_radius_m: radius,
      reason: `Verified within approved radius (${formatDistance(distanceM)} <= ${formatDistance(radius)}).`
    };
  }

  return {
    gps_status: 'RED',
    inside_radius: false,
    distance_m: distanceM,
    permitted_radius_m: radius,
    reason: `Outside approved location radius by ${formatDistance(distanceM - radius)} (${formatDistance(distanceM)} > ${formatDistance(radius)}).`
  };
}

/**
 * Computes advisory security flags without asserting automatic fraud:
 * checks mock GPS provider signal, impossible location jumps, suspicious zero/poor accuracy,
 * repeated location changes, and unusual check-in timing/queue patterns.
 */
function analyzeLocationSecurity({
  capturedLat,
  capturedLng,
  accuracyM,
  isMockLocation = false,
  previousEvent = null,
  recentChangeRequestsCount = 0,
  gpsStatus = 'GREEN',
  minAccuracyM = 100,
  offlineQueued = false,
  clientEventTime = null,
  nowMs = Date.now()
}) {
  const flags = [];
  let isMockSuspected = 0;

  if (isMockLocation) {
    flags.push('mock_location_signal');
    isMockSuspected = 1;
  }

  const acc = accuracyM !== null && accuracyM !== undefined && accuracyM !== '' ? Number(accuracyM) : null;
  if (acc !== null && (acc < 0 || acc === 0)) {
    flags.push('invalid_zero_accuracy');
  } else if (acc !== null && acc > Number(minAccuracyM || 100)) {
    flags.push('insufficient_gps_accuracy');
  }

  if (gpsStatus === 'RED') {
    flags.push('outside_approved_radius');
  }

  if (previousEvent && isValidCoordinates(capturedLat, capturedLng) && isValidCoordinates(previousEvent.captured_lat, previousEvent.captured_lng)) {
    const prevMs = Date.parse(previousEvent.created_at || '');
    const elapsedSec = Number.isFinite(prevMs) ? Math.max(1, (nowMs - prevMs) / 1000) : null;
    const jumpDistM = calculateDistanceMeters(
      Number(previousEvent.captured_lat),
      Number(previousEvent.captured_lng),
      Number(capturedLat),
      Number(capturedLng)
    );
    // Flag speeds above ~160 km/h (45 m/s) over meaningful distances (>1km)
    if (elapsedSec && jumpDistM > 1000 && (jumpDistM / elapsedSec) > 45) {
      flags.push('suspicious_location_jump');
    }
  }

  if (Number(recentChangeRequestsCount) >= 3) {
    flags.push('repeated_location_changes');
  }

  if (offlineQueued && clientEventTime) {
    const clientMs = Date.parse(clientEventTime);
    if (!Number.isFinite(clientMs) || (nowMs - clientMs) > 30 * 60 * 1000 || clientMs > nowMs + 5 * 60 * 1000) {
      flags.push('stale_or_skewed_offline_queue');
    }
  }

  const needsReview = flags.some((f) => f !== 'insufficient_gps_accuracy') || gpsStatus === 'RED';
  return {
    flags,
    is_mock_suspected: isMockSuspected,
    review_status: needsReview ? 'pending' : 'none'
  };
}

module.exports = {
  isValidCoordinates,
  calculateDistanceMeters,
  formatDistance,
  evaluateGpsGeofence,
  analyzeLocationSecurity
};
