// State Plane California Zone 6 (EPSG:2230, NAD83, US survey feet) -> WGS84.
//
// SanGIS publishes X_COORD / Y_COORD in this projection, NOT in degrees. The
// GeoJSON version of the same dataset carries lng/lat directly, but its 697 MB
// download kept dying, so the coordinates are converted here instead.
//
// This is the standard inverse Lambert Conformal Conic (two standard parallels)
// from Snyder, "Map Projections — A Working Manual", pp. 106-110. No dependency
// is added for it: proj4 would be one more thing to keep current for forty
// lines of arithmetic that has not changed since 1987.
//
// It is checked, not assumed: tools/check_sangis_coords.cjs compares the output
// against coordinates Google already produced for the same parcels.

const FT_TO_M = 1200 / 3937;          // US survey foot, exactly

// GRS80
const A = 6378137.0;
const F = 1 / 298.257222101;
const E = Math.sqrt(2 * F - F * F);

// EPSG:2230 defining parameters
const PHI1 = (33 + 53 / 60) * Math.PI / 180;   // 33°53'N
const PHI2 = (32 + 47 / 60) * Math.PI / 180;   // 32°47'N
const PHI0 = (32 + 10 / 60) * Math.PI / 180;   // 32°10'N  (false origin)
const LAM0 = -116.25 * Math.PI / 180;          // 116°15'W
const FE = 6561666.667 * FT_TO_M;              // 2,000,000 m
// The NAD83 California zones put the false origin 500,000 m north, not on the
// origin parallel. Leaving this at zero puts San Diego in Nevada, 500 km out —
// which is exactly what the first run of this file did.
const FN = 1640416.667 * FT_TO_M;             // 500,000 m

const m = (phi) => Math.cos(phi) / Math.sqrt(1 - E * E * Math.sin(phi) ** 2);
const t = (phi) => {
  const s = E * Math.sin(phi);
  return Math.tan(Math.PI / 4 - phi / 2) / Math.pow((1 - s) / (1 + s), E / 2);
};

const m1 = m(PHI1), m2 = m(PHI2);
const t0 = t(PHI0), t1 = t(PHI1), t2 = t(PHI2);
const N = Math.log(m1 / m2) / Math.log(t1 / t2);
const BIGF = m1 / (N * Math.pow(t1, N));
const RHO0 = A * BIGF * Math.pow(t0, N);

// San Diego County, generously. Anything outside this is not a coordinate this
// dataset can legitimately hold, whatever the arithmetic produced.
const BOUNDS = { minLat: 32.4, maxLat: 33.7, minLng: -117.8, maxLng: -116.0 };

function stateplane6ToLatLng(xFeet, yFeet) {
  if (!Number.isFinite(xFeet) || !Number.isFinite(yFeet)) return null;
  // Some rows carry 0/0, meaning no coordinate was recorded. Projected, that
  // lands 2,000 km out in the Pacific — which is how these were found: 65
  // parcels sat exactly 1,993 km from where Google had put them.
  if (xFeet === 0 && yFeet === 0) return null;
  const x = xFeet * FT_TO_M - FE;
  const y = yFeet * FT_TO_M - FN;

  const rho = Math.sign(N) * Math.hypot(x, RHO0 - y);
  const theta = Math.atan2(x, RHO0 - y);
  const tt = Math.pow(rho / (A * BIGF), 1 / N);

  // Snyder 3-5: φ has no closed form, so it is iterated. It settles in three
  // or four passes at this latitude; the cap is there so bad input can't spin.
  let phi = Math.PI / 2 - 2 * Math.atan(tt);
  for (let i = 0; i < 12; i++) {
    const s = E * Math.sin(phi);
    const next = Math.PI / 2 - 2 * Math.atan(tt * Math.pow((1 - s) / (1 + s), E / 2));
    if (Math.abs(next - phi) < 1e-12) { phi = next; break; }
    phi = next;
  }
  const lam = theta / N + LAM0;
  const out = { lat: phi * 180 / Math.PI, lng: lam * 180 / Math.PI };
  if (out.lat < BOUNDS.minLat || out.lat > BOUNDS.maxLat
    || out.lng < BOUNDS.minLng || out.lng > BOUNDS.maxLng) return null;
  return out;
}

// Metres between two WGS84 points — only used to check the conversion.
function metresBetween(a, b) {
  const R = 6371000;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const la1 = a.lat * Math.PI / 180, la2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

module.exports = { stateplane6ToLatLng, metresBetween };
