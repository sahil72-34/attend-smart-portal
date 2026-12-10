/**
 * Geolocation validation and Haversine distance calculations
 * for Online Attendance location tracking & regular-location comparison.
 */

function isValidCoordinates(lat, lng) {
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

module.exports = {
  isValidCoordinates,
  calculateDistanceMeters,
  formatDistance
};
