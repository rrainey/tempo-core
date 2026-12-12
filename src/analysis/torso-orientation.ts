// analysis/torso-orientation.ts
//
// Estimate the jumper's torso attitude from the Tempo-BT IMU + GNSS stream.
//
// The device rides loosely in a chest pocket or pouch, so the IMU frame is
// approximately rigid with respect to the torso, at an unknown mounting
// orientation. Two transforms make the AHRS quaternions ($PIM2, or offline
// 20 Hz AHRS on $PIMU for legacy v110 logs) meaningful in NED:
//
//   R(T←IMU)   how the device sits in the pocket. Preferred method: pocket-
//              agnostic two-regime specific-force calibration combining a quiet
//              canopy window (torso-down = -mean(f_canopy)) with a quiet
//              terminal belly-to-earth freefall window (torso-forward =
//              -mean(f_freefall), orthogonalized against torso-down). Falls
//              back to classical TRIAD assuming IMU ±Z ≈ fore/aft when no
//              coherent freefall window is available (e.g. hop-n-pops) or when
//              forwardSign is explicitly supplied.
//   ψ(t)       AHRS yaw offset + linear gyro yaw-drift rate:
//                ψ(t) = ψ_0 + ω_drift · (t - t_ref)
//              Estimated jointly with the canopy wind vector and canopy
//              airspeed across steady canopy segments when heading diversity is
//              sufficient (eliminating crosswind crab bias and tracking gyro
//              yaw drift). Falls back gracefully to final-approach (into-the-
//              wind) or quiet-window ground track when the canopy ride lacks
//              heading diversity.
//
// Torso attitude at any time t is then
//   R(NED←T)(t) = Rz(ψ(t)) · R(E←IMU)(t) · R(T←IMU)ᵀ
//
// Torso frame convention: X forward (out of the chest when upright), Y right,
// Z down (head-to-feet). "Upright" is defined directly by the steady canopy
// posture without imposing an assumed harness recline offset.
//
// Dependency-free on purpose (like nmea-hygiene.ts) so Jest can load it
// without the geodesy ESM chain.

import { runOfflineAhrs } from './offline-ahrs';

export type Vec3 = [number, number, number];
export type Mat3 = [Vec3, Vec3, Vec3]; // row-major

const G_MPS2 = 9.80665;
const DEG = 180 / Math.PI;
const MAX_DRIFT_EXTRAPOLATION_S = 300;

// ---------------------------------------------------------------------------
// Small linear-algebra kit
// ---------------------------------------------------------------------------

export function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function norm(a: Vec3): number {
  return Math.sqrt(dot(a, a));
}

export function normalize(a: Vec3): Vec3 {
  const n = norm(a);
  return [a[0] / n, a[1] / n, a[2] / n];
}

export function scale(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function matVec(m: Mat3, v: Vec3): Vec3 {
  return [dot(m[0], v), dot(m[1], v), dot(m[2], v)];
}

export function matMul(a: Mat3, b: Mat3): Mat3 {
  const r: number[][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      r[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
  return r as Mat3;
}

export function transpose(m: Mat3): Mat3 {
  return [
    [m[0][0], m[1][0], m[2][0]],
    [m[0][1], m[1][1], m[2][1]],
    [m[0][2], m[1][2], m[2][2]],
  ];
}

export function rotZ(deg: number): Mat3 {
  const c = Math.cos(deg / DEG), s = Math.sin(deg / DEG);
  return [[c, -s, 0], [s, c, 0], [0, 0, 1]];
}

/** Angle (deg) of the rotation represented by R. */
export function rotationAngle_deg(m: Mat3): number {
  const tr = m[0][0] + m[1][1] + m[2][2];
  return Math.acos(Math.min(1, Math.max(-1, (tr - 1) / 2))) * DEG;
}

/**
 * Rotation matrix from a unit quaternion (w, x, y, z). With the firmware's
 * Fusion AHRS (NED convention, sensor-relative-to-earth), this maps
 * sensor-frame vectors into the AHRS earth frame: v_e = R · v_s.
 */
export function quatToMat(w: number, x: number, y: number, z: number): Mat3 {
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
}

/** Inverse of quatToMat. Returns [w, x, y, z]. */
export function matToQuat(m: Mat3): [number, number, number, number] {
  const tr = m[0][0] + m[1][1] + m[2][2];
  let w: number, x: number, y: number, z: number;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    w = s / 4;
    x = (m[2][1] - m[1][2]) / s;
    y = (m[0][2] - m[2][0]) / s;
    z = (m[1][0] - m[0][1]) / s;
  } else if (m[0][0] > m[1][1] && m[0][0] > m[2][2]) {
    const s = Math.sqrt(1 + m[0][0] - m[1][1] - m[2][2]) * 2;
    w = (m[2][1] - m[1][2]) / s;
    x = s / 4;
    y = (m[0][1] + m[1][0]) / s;
    z = (m[0][2] + m[2][0]) / s;
  } else if (m[1][1] > m[2][2]) {
    const s = Math.sqrt(1 + m[1][1] - m[0][0] - m[2][2]) * 2;
    w = (m[0][2] - m[2][0]) / s;
    x = (m[0][1] + m[1][0]) / s;
    y = s / 4;
    z = (m[1][2] + m[2][1]) / s;
  } else {
    const s = Math.sqrt(1 + m[2][2] - m[0][0] - m[1][1]) * 2;
    w = (m[1][0] - m[0][1]) / s;
    x = (m[0][2] + m[2][0]) / s;
    y = (m[1][2] + m[2][1]) / s;
    z = s / 4;
  }
  const n = Math.hypot(w, x, y, z) || 1;
  return [w / n, x / n, y / n, z / n];
}

/**
 * Aerospace ZYX Euler angles from R(NED←body): yaw about Z (deg true),
 * pitch about Y, roll about X.
 */
export function eulerFromMatrix(m: Mat3): { roll_deg: number; pitch_deg: number; yaw_deg: number } {
  const pitch = -Math.asin(Math.min(1, Math.max(-1, m[2][0])));
  const roll = Math.atan2(m[2][1], m[2][2]);
  let yaw = Math.atan2(m[1][0], m[0][0]);
  if (yaw < 0) yaw += 2 * Math.PI;
  return { roll_deg: roll * DEG, pitch_deg: pitch * DEG, yaw_deg: yaw * DEG };
}

/** R(NED←body) from aerospace ZYX Euler angles — inverse of eulerFromMatrix. */
export function rotationFromEuler(roll_deg: number, pitch_deg: number, yaw_deg: number): Mat3 {
  const cr = Math.cos(roll_deg / DEG), sr = Math.sin(roll_deg / DEG);
  const cp = Math.cos(pitch_deg / DEG), sp = Math.sin(pitch_deg / DEG);
  const cy = Math.cos(yaw_deg / DEG), sy = Math.sin(yaw_deg / DEG);
  return [
    [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
    [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
    [-sp, cp * sr, cp * cr],
  ];
}

/** Yaw (deg) of the closest pure-Z rotation to R, and the residual tilt (deg). */
export function yawAndTiltResidual(m: Mat3): { yaw_deg: number; tilt_deg: number } {
  const yaw = Math.atan2(m[1][0] - m[0][1], m[0][0] + m[1][1]);
  const residual = matMul(rotZ(-yaw * DEG), m);
  return { yaw_deg: yaw * DEG, tilt_deg: rotationAngle_deg(residual) };
}

// ---------------------------------------------------------------------------
// Input sample types (plain data; callers adapt reader packets to these)
// ---------------------------------------------------------------------------

/** One raw $PIMU sample. t = seconds from log start; accel m/s²; gyro rad/s. */
export interface ImuSample {
  t: number;
  ax: number; ay: number; az: number;
  gx: number; gy: number; gz: number;
}

/** One GNSS velocity sample (from VTG/fix). */
export interface TrackSample {
  t: number;
  track_degT: number;
  speed_mps: number;
}

/** One $PIM2 AHRS quaternion sample (w, x, y, z). */
export interface QuatSample {
  t: number;
  w: number; x: number; y: number; z: number;
}

// ---------------------------------------------------------------------------
// Calibration-window searches (canopy & freefall)
// ---------------------------------------------------------------------------

export interface CalibrationWindow {
  t0: number;
  t1: number;
  score: number;
  meanF_imu: Vec3;          // mean specific force in the IMU frame (m/s²)
  meanTrack_degT: number;   // circular-mean ground track
  meanSpeed_mps: number;
  stats: {
    fMagMean_mps2: number;  // mean |f| — want ≈ 9.81
    fMagStd_mps2: number;   // pendulum / turbulence indicator
    gyroRms_rps: number;    // residual rotation
    trackStd_deg: number;   // ground-track linearity
    nImu: number;
    nTrack: number;
  };
}

export interface WindowSearchOptions {
  windowS?: number;      // default 5 (pendulum period is 2–4 s; don't alias it)
  stepS?: number;        // default 0.5
  minSpeed_mps?: number; // default 4 — track direction is meaningless when parked
  minImuSamples?: number;
  minTrackSamples?: number;
}

/**
 * Slide a window over [searchStart, searchEnd] and score each position for
 * "quiet, straight, unaccelerated": |mean|f| − g| and std|f| small, gyro
 * quiet, ground track linear. Returns the best window, or null if nothing
 * qualifies (no GNSS, too slow, too short).
 */
export function findCalibrationWindow(
  imu: ImuSample[],
  track: TrackSample[],
  searchStart_s: number,
  searchEnd_s: number,
  options: WindowSearchOptions = {},
): CalibrationWindow | null {
  const windowS = options.windowS ?? 5;
  const stepS = options.stepS ?? 0.5;
  const minSpeed = options.minSpeed_mps ?? 4;
  const minImu = options.minImuSamples ?? Math.max(8, windowS * 4);
  const minTrack = options.minTrackSamples ?? 3;

  let best: CalibrationWindow | null = null;
  let imuLo = 0;
  let trkLo = 0;

  for (let t0 = searchStart_s; t0 + windowS <= searchEnd_s; t0 += stepS) {
    const t1 = t0 + windowS;
    while (imuLo < imu.length && imu[imuLo].t < t0) imuLo++;
    while (trkLo < track.length && track[trkLo].t < t0) trkLo++;
    const win = evaluateWindowSlice(imu, imuLo, track, trkLo, t0, t1, minSpeed, minImu, minTrack);
    if (win && (!best || win.score < best.score)) best = win;
  }
  return best;
}

function evaluateWindowSlice(
  imu: ImuSample[],
  imuLo: number,
  track: TrackSample[],
  trkLo: number,
  t0: number,
  t1: number,
  minSpeed: number,
  minImu: number,
  minTrack: number,
): CalibrationWindow | null {
  let fx = 0, fy = 0, fz = 0;
  let fSum = 0, f2Sum = 0, g2Sum = 0;
  let nImu = 0;
  for (let i = imuLo; i < imu.length; i++) {
    const s = imu[i];
    if (s.t > t1) break;
    if (s.t < t0) continue;
    fx += s.ax; fy += s.ay; fz += s.az;
    const fm = Math.hypot(s.ax, s.ay, s.az);
    fSum += fm;
    f2Sum += fm * fm;
    g2Sum += s.gx * s.gx + s.gy * s.gy + s.gz * s.gz;
    nImu++;
  }
  if (nImu < minImu) return null;

  let sinSum = 0, cosSum = 0, speedSum = 0, nTrack = 0;
  for (let i = trkLo; i < track.length; i++) {
    const p = track[i];
    if (p.t > t1) break;
    if (p.t < t0) continue;
    const rad = p.track_degT / DEG;
    sinSum += Math.sin(rad); cosSum += Math.cos(rad);
    speedSum += p.speed_mps; nTrack++;
  }
  if (nTrack < minTrack) return null;
  const meanSpeed = speedSum / nTrack;
  if (meanSpeed < minSpeed) return null;

  const fMagMean = fSum / nImu;
  const fMagStd = Math.sqrt(Math.max(0, f2Sum / nImu - fMagMean * fMagMean));
  const gyroRms = Math.sqrt(g2Sum / nImu);
  const R = Math.sqrt(sinSum * sinSum + cosSum * cosSum) / nTrack;
  const trackStd_deg = Math.sqrt(Math.max(0, -2 * Math.log(Math.max(R, 1e-12)))) * DEG;
  let meanTrack = Math.atan2(sinSum, cosSum) * DEG;
  if (meanTrack < 0) meanTrack += 360;

  const score =
    Math.abs(fMagMean - G_MPS2) +
    fMagStd +
    5 * gyroRms +
    (trackStd_deg / DEG) * 8;

  return {
    t0, t1, score,
    meanF_imu: [fx / nImu, fy / nImu, fz / nImu],
    meanTrack_degT: meanTrack,
    meanSpeed_mps: meanSpeed,
    stats: { fMagMean_mps2: fMagMean, fMagStd_mps2: fMagStd, gyroRms_rps: gyroRms, trackStd_deg, nImu, nTrack },
  };
}

export interface FreefallWindow {
  t0: number;
  t1: number;
  score: number;
  meanF_imu: Vec3;
  stats: {
    fMagMean_mps2: number;
    fMagStd_mps2: number;
    gyroRms_rps: number;
    /** |mean(f)| / mean(|f|) — close to 1 means constant body attitude. */
    coherence: number;
    nImu: number;
  };
}

export interface FreefallWindowOptions {
  /** Window duration in seconds; adapts down to 2 s on short freefalls. */
  windowS?: number;
  stepS?: number;
  minCoherence?: number;
}

/**
 * Slide a window over a freefall interval [searchStart, searchEnd] to find the
 * most stable terminal-velocity segment (steady ~1 g drag, low rotation rate,
 * high vector coherence).
 */
export function findFreefallWindow(
  imu: ImuSample[],
  searchStart_s: number,
  searchEnd_s: number,
  options: FreefallWindowOptions = {},
): FreefallWindow | null {
  const span = searchEnd_s - searchStart_s;
  if (span < 2) return null;

  const windowS = options.windowS ?? Math.min(4, Math.max(2, span * 0.5));
  const stepS = options.stepS ?? 0.5;
  const minCoherence = options.minCoherence ?? 0.85;
  const minImu = Math.max(10, Math.floor(windowS * 10));

  let best: FreefallWindow | null = null;
  let imuLo = 0;

  for (let t0 = searchStart_s; t0 + windowS <= searchEnd_s + 1e-6; t0 += stepS) {
    const t1 = t0 + windowS;
    while (imuLo < imu.length && imu[imuLo].t < t0) imuLo++;

    let fx = 0, fy = 0, fz = 0;
    let fSum = 0, f2Sum = 0, g2Sum = 0;
    let n = 0;
    for (let i = imuLo; i < imu.length; i++) {
      const s = imu[i];
      if (s.t > t1) break;
      if (s.t < t0) continue;
      fx += s.ax; fy += s.ay; fz += s.az;
      const fm = Math.hypot(s.ax, s.ay, s.az);
      fSum += fm;
      f2Sum += fm * fm;
      g2Sum += s.gx * s.gx + s.gy * s.gy + s.gz * s.gz;
      n++;
    }
    if (n < minImu) continue;

    const fMagMean = fSum / n;
    if (fMagMean < 7.0 || fMagMean > 12.5) continue;

    const mfx = fx / n, mfy = fy / n, mfz = fz / n;
    const coherence = Math.hypot(mfx, mfy, mfz) / (fMagMean || 1);
    if (coherence < minCoherence) continue;

    const fMagStd = Math.sqrt(Math.max(0, f2Sum / n - fMagMean * fMagMean));
    const gyroRms = Math.sqrt(g2Sum / n);
    const score =
      Math.abs(fMagMean - G_MPS2) +
      fMagStd +
      4 * gyroRms +
      10 * (1 - coherence);

    if (!best || score < best.score) {
      best = {
        t0, t1, score,
        meanF_imu: [mfx, mfy, mfz],
        stats: { fMagMean_mps2: fMagMean, fMagStd_mps2: fMagStd, gyroRms_rps: gyroRms, coherence, nImu: n },
      };
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Pocket transforms (two-phase pocket-agnostic + classical TRIAD fallback)
// ---------------------------------------------------------------------------

/**
 * Sense of the logged $PIM2 quaternion. Firmware ≥ 1.2.0 (log version ≥ 112)
 * logs sensor→earth; 1.0.0 (110) logged an incompatible/conjugated stream.
 */
export type QuatConvention = 'sensor-to-earth' | 'earth-to-sensor';
export type MountMethod = 'two-phase' | 'triad-z-fallback';
export type AhrsSource = 'pim2' | 'offline-pimu';
export type YawCalibrationMethod = 'wind-fit' | 'final-approach' | 'single-window';

/** R(E←IMU) from a quaternion sample under a given logging convention. */
export function quatToEarthFromImu(q: QuatSample, convention: QuatConvention): Mat3 {
  const m = quatToMat(q.w, q.x, q.y, q.z);
  return convention === 'sensor-to-earth' ? m : transpose(m);
}

/**
 * Pocket-agnostic two-regime mounting transform R(T←IMU):
 *   - Torso +Z (down)    = normalize(-meanF_canopy)
 *   - Torso +X (chest)   = orthogonalized projection of normalize(-meanF_freefall)
 *                          (terminal drag pushes chest→back, so -f points out of chest)
 *   - Torso +Y (right)   = Z × X
 *
 * Requires the raw angle between the two specific-force axes to lie in
 * [45°, 125°] (real belly-to-earth jumps sit around 67°–93°). Returns null if
 * nearly collinear (e.g. jump was not belly-to-earth or freefall window invalid).
 */
export function twoPhasePocketTransform(
  meanF_canopy: Vec3,
  meanF_freefall: Vec3,
): { R_torso_from_imu: Mat3; interAxisAngle_deg: number } | null {
  if (norm(meanF_canopy) < 1e-6 || norm(meanF_freefall) < 1e-6) return null;

  const z = normalize(scale(meanF_canopy, -1));
  const xRaw = normalize(scale(meanF_freefall, -1));
  const cosAng = Math.min(1, Math.max(-1, dot(xRaw, z)));
  const interAxisAngle_deg = Math.acos(cosAng) * DEG;

  if (interAxisAngle_deg < 45 || interAxisAngle_deg > 125) return null;

  const xProj: Vec3 = [
    xRaw[0] - cosAng * z[0],
    xRaw[1] - cosAng * z[1],
    xRaw[2] - cosAng * z[2],
  ];
  if (norm(xProj) < 0.2) return null;

  const x = normalize(xProj);
  const y = normalize(cross(z, x));
  return { R_torso_from_imu: [x, y, z], interAxisAngle_deg };
}

/** Build R(T←IMU) for a given pocket sign assuming IMU ±Z ≈ torso fore/aft. */
export function triadPocketTransform(meanF_imu: Vec3, forwardSign: 1 | -1): Mat3 | null {
  const down = normalize(scale(meanF_imu, -1)); // specific force points up in 1 g flight
  const fwdAssumed: Vec3 = [0, 0, forwardSign]; // IMU ±Z = flat-face normal ≈ fore/aft
  const proj = dot(fwdAssumed, down);
  const xRaw: Vec3 = [
    fwdAssumed[0] - proj * down[0],
    fwdAssumed[1] - proj * down[1],
    fwdAssumed[2] - proj * down[2],
  ];
  // Degenerate if the flat face points near-vertically (device lying flat
  // relative to gravity) — the pocket assumption is broken; refuse.
  if (norm(xRaw) < 0.2) return null;
  const x = normalize(xRaw);
  const z = down;
  const y = cross(z, x);
  return [x, y, z]; // rows: torso axes expressed in IMU coordinates
}

// ---------------------------------------------------------------------------
// Quaternion lookup & window averaging
// ---------------------------------------------------------------------------

/** Nearest quaternion sample to time t (null if none within maxGap seconds). */
export function nearestQuat(quat: QuatSample[], t: number, maxGap = 1.0): QuatSample | null {
  if (quat.length === 0) return null;
  // Binary search when monotonic; linear scan fallback if short/unsorted.
  let lo = 0;
  let hi = quat.length - 1;
  if (quat[lo].t <= quat[hi].t) {
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (quat[mid].t <= t) lo = mid; else hi = mid;
    }
    const cand = Math.abs(quat[lo].t - t) <= Math.abs(quat[hi].t - t) ? quat[lo] : quat[hi];
    return Math.abs(cand.t - t) <= maxGap ? cand : null;
  }
  let best: QuatSample | null = null;
  let bestDt = Infinity;
  for (const q of quat) {
    const dt = Math.abs(q.t - t);
    if (dt < bestDt) { bestDt = dt; best = q; }
  }
  return bestDt <= maxGap ? best : null;
}

/**
 * Hemisphere-aligned chordal mean of quaternions in [t0, t1].
 * Falls back to nearestQuat at the midpoint if fewer than 2 samples lie inside.
 */
export function averageQuaternions(
  quat: QuatSample[],
  t0: number,
  t1: number,
): QuatSample | null {
  const tMid = (t0 + t1) / 2;
  let w = 0, x = 0, y = 0, z = 0;
  let refW = 0, refX = 0, refY = 0, refZ = 0;
  let n = 0;

  for (const q of quat) {
    if (q.t < t0 || q.t > t1) continue;
    if (n === 0) {
      refW = q.w; refX = q.x; refY = q.y; refZ = q.z;
      w = q.w; x = q.x; y = q.y; z = q.z;
    } else {
      const s = (q.w * refW + q.x * refX + q.y * refY + q.z * refZ) < 0 ? -1 : 1;
      w += s * q.w; x += s * q.x; y += s * q.y; z += s * q.z;
    }
    n++;
  }
  if (n < 2) return nearestQuat(quat, tMid);
  const len = Math.hypot(w, x, y, z);
  if (len < 1e-9) return nearestQuat(quat, tMid);
  return { t: tMid, w: w / len, x: x / len, y: y / len, z: z / len };
}

// ---------------------------------------------------------------------------
// Wind-aware heading & linear gyro yaw-drift calibration
// ---------------------------------------------------------------------------

export interface WindEstimate {
  /** Mean canopy-layer wind speed (m/s). */
  speed_mps: number;
  /** Direction the wind is blowing TOWARD (deg true, vector direction). */
  toDir_degT: number;
  /** Meteorological wind direction — blowing FROM (deg true). */
  fromDir_degT: number;
  /** Estimated canopy forward airspeed (m/s). */
  canopyAirspeed_mps: number;
  /** Residual velocity RMS of the fit (m/s). */
  rms_mps: number;
  /** Steady canopy samples used. */
  sampleCount: number;
  /** Mean resultant length of AHRS yaw samples (lower = broader heading diversity). */
  headingResultant: number;
}

interface SteadyCanopySample {
  t: number;
  yaw_rad: number;
  vN: number;
  vE: number;
}

function solve4x4(M: number[][], rhs: number[]): [number, number, number, number] | null {
  const A = M.map((r, i) => [...r, rhs[i]]);
  for (let i = 0; i < 4; i++) {
    let piv = i;
    for (let r = i + 1; r < 4; r++) {
      if (Math.abs(A[r][i]) > Math.abs(A[piv][i])) piv = r;
    }
    [A[i], A[piv]] = [A[piv], A[i]];
    if (Math.abs(A[i][i]) < 1e-12) return null;
    for (let r = 0; r < 4; r++) {
      if (r === i) continue;
      const f = A[r][i] / A[i][i];
      for (let c = i; c < 5; c++) A[r][c] -= f * A[i][c];
    }
  }
  return [
    A[0][4] / A[0][0],
    A[1][4] / A[1][1],
    A[2][4] / A[2][2],
    A[3][4] / A[3][3],
  ];
}

function solveWindForDrift(
  samples: SteadyCanopySample[],
  drift_rps: number,
  tRef: number,
) {
  const M = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  const b = [0, 0, 0, 0];

  for (const s of samples) {
    const y = s.yaw_rad + drift_rps * (s.t - tRef);
    const cy = Math.cos(y);
    const sy = Math.sin(y);
    const r0 = [1, 0, cy, -sy];
    const r1 = [0, 1, sy, cy];
    for (let i = 0; i < 4; i++) {
      b[i] += r0[i] * s.vN + r1[i] * s.vE;
      for (let j = 0; j < 4; j++) {
        M[i][j] += r0[i] * r0[j] + r1[i] * r1[j];
      }
    }
  }

  const p = solve4x4(M, b);
  if (!p) return null;
  const [Wn, We, A, B] = p;
  const Vair = Math.hypot(A, B);
  const psi0_rad = Math.atan2(B, A);

  let sse = 0;
  for (const s of samples) {
    const y = s.yaw_rad + drift_rps * (s.t - tRef) + psi0_rad;
    const eN = s.vN - (Wn + Vair * Math.cos(y));
    const eE = s.vE - (We + Vair * Math.sin(y));
    sse += eN * eN + eE * eE;
  }
  const mse = sse / (2 * samples.length);
  return {
    Wn,
    We,
    Wmag: Math.hypot(Wn, We),
    toDir_degT: ((Math.atan2(We, Wn) * DEG) + 360) % 360,
    fromDir_degT: ((Math.atan2(-We, -Wn) * DEG) + 360) % 360,
    Vair,
    psi0_deg: psi0_rad * DEG,
    rms: Math.sqrt(mse),
    mse,
  };
}

function nearestInSorted<T extends { t: number }>(arr: T[], t: number, maxGap: number): T | null {
  if (arr.length === 0) return null;
  let lo = 0;
  let hi = arr.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].t <= t) lo = mid; else hi = mid;
  }
  const cand = Math.abs(arr[lo].t - t) <= Math.abs(arr[hi].t - t) ? arr[lo] : arr[hi];
  return Math.abs(cand.t - t) <= maxGap ? cand : null;
}

/**
 * Jointly estimate canopy wind vector, canopy airspeed, AHRS yaw offset ψ_0
 * at tRef, and linear gyro yaw-drift rate ω_drift across steady canopy segments:
 *   v_ground(t) = W + V_air · [cos(yaw_E(t) + ψ_0 + ω_drift·(t - tRef)),
 *                              sin(yaw_E(t) + ψ_0 + ω_drift·(t - tRef))]
 *
 * Returns null if heading diversity, sample count, or physical sanity checks
 * indicate the fit is under-constrained (callers then fall back to single-leg).
 */
export function fitCanopyWindAndYawDrift(
  imu: ImuSample[],
  track: TrackSample[],
  quat: QuatSample[],
  quatConvention: QuatConvention,
  R_torso_from_imu: Mat3,
  searchStart_s: number,
  searchEnd_s: number,
  tRef: number,
): { yawOffset_deg: number; yawDrift_degPerSec: number; wind: WindEstimate } | null {
  if (searchEnd_s - searchStart_s < 20 || track.length < 10 || quat.length < 10) return null;

  const R_imu_from_torso = transpose(R_torso_from_imu);
  const samples: SteadyCanopySample[] = [];
  let imuIdx = 0;

  for (let t = searchStart_s; t <= searchEnd_s; t += 0.5) {
    while (imuIdx < imu.length && imu[imuIdx].t < t - 0.5) imuIdx++;
    let g2 = 0, fm = 0, n = 0;
    for (let i = imuIdx; i < imu.length && imu[i].t <= t + 0.5; i++) {
      const s = imu[i];
      if (s.t < t - 0.5) continue;
      g2 += s.gx * s.gx + s.gy * s.gy + s.gz * s.gz;
      fm += Math.hypot(s.ax, s.ay, s.az);
      n++;
    }
    if (n < 5) continue;
    if (Math.sqrt(g2 / n) > 0.45) continue;
    if (Math.abs(fm / n - G_MPS2) > 1.8) continue;

    const tr = nearestInSorted(track, t, 0.5);
    if (!tr || tr.speed_mps < 2.0) continue;

    // Reject turn-boundary / track-transition transients
    const trPrev = nearestInSorted(track, t - 0.5, 0.6);
    const trNext = nearestInSorted(track, t + 0.5, 0.6);
    if (trPrev && trNext) {
      let dTrk = (trNext.track_degT - trPrev.track_degT) % 360;
      if (dTrk > 180) dTrk -= 360;
      if (dTrk < -180) dTrk += 360;
      if (Math.abs(dTrk) > 15) continue;
    }

    const q = nearestInSorted(quat, t, 0.5);
    if (!q) continue;

    const R_e_from_torso = matMul(quatToEarthFromImu(q, quatConvention), R_imu_from_torso);
    const e = eulerFromMatrix(R_e_from_torso);
    if (Math.abs(e.roll_deg) > 22 || Math.abs(e.pitch_deg) > 28) continue;

    const rad = tr.track_degT / DEG;
    samples.push({
      t,
      yaw_rad: e.yaw_deg / DEG,
      vN: tr.speed_mps * Math.cos(rad),
      vE: tr.speed_mps * Math.sin(rad),
    });
  }

  if (samples.length < 16) return null;
  const span = samples[samples.length - 1].t - samples[0].t;
  if (span < 20) return null;

  // Heading diversity check (mean resultant length of AHRS yaw).
  let sSum = 0, cSum = 0;
  for (const s of samples) {
    sSum += Math.sin(s.yaw_rad);
    cSum += Math.cos(s.yaw_rad);
  }
  const headingResultant = Math.hypot(sSum, cSum) / samples.length;
  if (headingResultant > 0.85) return null;

  const fit0 = solveWindForDrift(samples, 0, tRef);
  if (!fit0) return null;

  let chosen = fit0;
  let chosenDrift_dps = 0;

  // Optimize linear yaw drift over [-60, +60] deg/min when time span and
  // heading diversity can separate drift from constant wind.
  if (span >= 30 && headingResultant <= 0.80) {
    const regWeight = 0.02; // light penalty at 1 deg/s (60 deg/min)
    const obj = (dpm: number) => {
      const f = solveWindForDrift(samples, (dpm / 60) / DEG, tRef);
      if (!f) return { f: null, cost: Infinity };
      const normD = dpm / 60;
      return { f, cost: f.mse + regWeight * normD * normD };
    };

    let bestDpm = 0;
    let bestCost = obj(0).cost;
    for (let dpm = -60; dpm <= 60; dpm += 2) {
      const { cost } = obj(dpm);
      if (cost < bestCost) { bestCost = cost; bestDpm = dpm; }
    }
    // Fine refinement in ±2 deg/min neighborhood (0.2 deg/min steps)
    const loDpm = Math.max(-60, bestDpm - 2);
    const hiDpm = Math.min(60, bestDpm + 2);
    for (let dpm = loDpm; dpm <= hiDpm + 1e-6; dpm += 0.2) {
      const { cost } = obj(dpm);
      if (cost < bestCost) { bestCost = cost; bestDpm = dpm; }
    }

    const fitD = solveWindForDrift(samples, (bestDpm / 60) / DEG, tRef);
    if (
      fitD &&
      (fit0.rms - fitD.rms >= 0.15 || fitD.rms <= fit0.rms * 0.95)
    ) {
      chosen = fitD;
      chosenDrift_dps = bestDpm / 60;
    }
  }

  // Physical sanity gates for sport canopies & flyable winds
  if (chosen.Vair < 7.0 || chosen.Vair > 25.0) return null;
  if (chosen.Wmag > 20.0) return null;
  if (chosen.rms > 3.0) return null;

  return {
    yawOffset_deg: chosen.psi0_deg,
    yawDrift_degPerSec: chosenDrift_dps,
    wind: {
      speed_mps: chosen.Wmag,
      toDir_degT: chosen.toDir_degT,
      fromDir_degT: chosen.fromDir_degT,
      canopyAirspeed_mps: chosen.Vair,
      rms_mps: chosen.rms,
      sampleCount: samples.length,
      headingResultant,
    },
  };
}

// ---------------------------------------------------------------------------
// Full Torso Calibration
// ---------------------------------------------------------------------------

export interface TorsoCalibration {
  window: CalibrationWindow;
  /** +1: IMU +Z faces forward (antenna out); -1: reversed. */
  forwardSign: 1 | -1;
  /** Detected $PIM2 logging sense (firmware-version dependent). */
  quatConvention: QuatConvention;
  /** Constant pocket transform: v_torso = R · v_imu. */
  R_torso_from_imu: Mat3;
  /** Yaw aligning the AHRS pseudo-north with true north at yawRefTime_s. */
  yawOffset_deg: number;
  /** Reference time (s) for yawOffset_deg + yawDrift_degPerSec · (t - t_ref). */
  yawRefTime_s: number;
  /** Estimated linear AHRS gyro yaw drift rate (deg/s); 0 when unestimated. */
  yawDrift_degPerSec: number;
  /** Method that resolved R_torso_from_imu. */
  mountMethod: MountMethod;
  /** Raw angle (deg) between canopy -f and freefall -f when two-phase was used. */
  interAxisAngle_deg?: number;
  /** Freefall quiet window [t0, t1] used when two-phase succeeded. */
  freefallWindow?: [number, number];
  /** Source of the AHRS quaternion stream ('pim2' or 'offline-pimu'). */
  ahrsSource: AhrsSource;
  /** Method that resolved yawOffset_deg. */
  yawMethod: YawCalibrationMethod;
  /** Wind + canopy airspeed fit diagnostics when yawMethod === 'wind-fit'. */
  windEstimate?: WindEstimate;
  /**
   * Populated when ahrsSource === 'offline-pimu' (e.g. legacy v110 logs),
   * allowing callers to feed the recovered quaternions into attitude series
   * without running offline AHRS a second time.
   */
  resolvedQuat?: QuatSample[];
  /**
   * Tilt left over after modeling the AHRS correction as pure yaw. The AHRS
   * keeps pitch/roll gravity-locked, so this should be small (a few degrees);
   * large values mean the window wasn't unaccelerated or a convention is wrong.
   */
  tiltResidual_deg: number;
  /**
   * Angle between gravity as measured by the mean accelerometer vector and
   * gravity as predicted by the AHRS quaternion at calibration time.
   */
  quatGravityAgreement_deg: number;
}

/**
 * Minimum log version whose logged $PIM2 stream is natively accepted. Firmware
 * 1.0.0 (log version 110) used an incompatible AHRS implementation; callers
 * may set `allowOfflineAhrs: true` to recover attitude from 20 Hz $PIMU.
 */
export const MIN_TORSO_LOG_VERSION = 112;

export interface CalibrateOptions extends WindowSearchOptions {
  /**
   * The log's $PVER numeric version, when known. Logs older than
   * MIN_TORSO_LOG_VERSION are refused unless `allowOfflineAhrs` is true.
   */
  logVersion?: number;
  /**
   * Interval of belly-to-earth freefall [tStart, tEnd] used for pocket-agnostic
   * two-phase mounting calibration (or ±Z sign disambiguation on fallback).
   */
  freefall?: [number, number];
  /** Skip two-phase & freefall disambiguation and use IMU ±Z TRIAD directly. */
  forwardSign?: 1 | -1;
  /**
   * Allow automatic fallback to offline 20 Hz AHRS on $PIMU when logVersion
   * is < 112, $PIM2 is empty, or $PIM2 fails gravity agreement (> 20°).
   * Default false (preserves strict v110 refusal for legacy callers).
   */
  allowOfflineAhrs?: boolean;
  /**
   * Enable multi-leg canopy wind + yaw-drift fitting (default true).
   * Gracefully falls back to single-leg ground track when under-constrained.
   */
  fitWindAndDrift?: boolean;
  /**
   * Optional final-approach window [t0, t1] (e.g. [landing-18, landing-5]).
   * Because jumpers land into the wind, this provides a lower-crab fallback
   * heading anchor when multi-leg wind fitting is under-constrained.
   */
  finalApproachWindow?: [number, number];
}

/**
 * Resolve which AHRS quaternion stream to use (logged $PIM2 vs. offline 20 Hz
 * Mahony AHRS on $PIMU).
 */
export function resolveAhrsStream(
  imu: ImuSample[],
  quat: QuatSample[],
  logVersion?: number,
  allowOfflineAhrs = false,
): { quat: QuatSample[]; source: AhrsSource } | null {
  const versionBlocked = logVersion !== undefined && logVersion < MIN_TORSO_LOG_VERSION;
  if (versionBlocked || quat.length === 0) {
    if (!allowOfflineAhrs || imu.length < 20) return null;
    return { quat: runOfflineAhrs(imu), source: 'offline-pimu' };
  }
  return { quat, source: 'pim2' };
}

/**
 * Full calibration: find the quiet canopy window, solve the pocket transform
 * (pocket-agnostic two-phase when freefall is available, else IMU ±Z TRIAD),
 * resolve AHRS yaw offset (+ wind & linear gyro drift when observable), and
 * report diagnostics.
 */
export function estimateTorsoCalibration(
  imu: ImuSample[],
  track: TrackSample[],
  quat: QuatSample[],
  searchStart_s: number,
  searchEnd_s: number,
  options: CalibrateOptions = {},
): TorsoCalibration | null {
  const resolved = resolveAhrsStream(imu, quat, options.logVersion, options.allowOfflineAhrs ?? false);
  if (!resolved) return null;

  let activeQuat = resolved.quat;
  let ahrsSource: AhrsSource = resolved.source;

  const window = findCalibrationWindow(imu, track, searchStart_s, searchEnd_s, options);
  if (!window) return null;

  const tCal = (window.t0 + window.t1) / 2;
  let qCal = averageQuaternions(activeQuat, window.t0, window.t1);
  if (!qCal) return null;

  // Detect $PIM2 logging convention against measured canopy gravity.
  const upImu = normalize(window.meanF_imu);
  const gravityError = (qSample: QuatSample, conv: QuatConvention) => {
    const up_e = matVec(quatToEarthFromImu(qSample, conv), upImu);
    return Math.acos(Math.min(1, Math.max(-1, -up_e[2]))) * DEG;
  };

  let errS2E = gravityError(qCal, 'sensor-to-earth');
  let errE2S = gravityError(qCal, 'earth-to-sensor');
  let quatConvention: QuatConvention = errS2E <= errE2S ? 'sensor-to-earth' : 'earth-to-sensor';
  let quatGravityAgreement_deg = Math.min(errS2E, errE2S);

  // If logged $PIM2 is badly inconsistent with gravity and offline fallback is
  // allowed, recover via offline 20 Hz AHRS on $PIMU.
  if (ahrsSource === 'pim2' && quatGravityAgreement_deg > 20 && options.allowOfflineAhrs && imu.length >= 20) {
    const offQuat = runOfflineAhrs(imu);
    const qOffCal = averageQuaternions(offQuat, window.t0, window.t1);
    if (qOffCal) {
      const offErr = gravityError(qOffCal, 'sensor-to-earth');
      if (offErr < quatGravityAgreement_deg) {
        activeQuat = offQuat;
        ahrsSource = 'offline-pimu';
        qCal = qOffCal;
        quatConvention = 'sensor-to-earth';
        quatGravityAgreement_deg = offErr;
      }
    }
  }

  const R_e_from_imu = quatToEarthFromImu(qCal, quatConvention);

  // Solve pocket transform R(T←IMU):
  // 1) Prefer pocket-agnostic two-phase (canopy + quiet freefall specific force)
  //    whenever freefall is provided and forwardSign wasn't explicitly forced.
  // 2) Fall back to classical IMU ±Z TRIAD (with freefall sign check if present).
  let R_torso_from_imu: Mat3 | null = null;
  let mountMethod: MountMethod = 'triad-z-fallback';
  let interAxisAngle_deg: number | undefined;
  let freefallWindow: [number, number] | undefined;
  let forwardSign: 1 | -1 = options.forwardSign ?? 1;

  if (options.forwardSign === undefined && options.freefall) {
    const [f0, f1] = options.freefall;
    const ffWin = findFreefallWindow(imu, f0, f1);
    if (ffWin) {
      const tp = twoPhasePocketTransform(window.meanF_imu, ffWin.meanF_imu);
      if (tp) {
        R_torso_from_imu = tp.R_torso_from_imu;
        mountMethod = 'two-phase';
        interAxisAngle_deg = tp.interAxisAngle_deg;
        freefallWindow = [ffWin.t0, ffWin.t1];
        // Report dominant ±Z projection for diagnostic continuity
        forwardSign = R_torso_from_imu[0][2] >= 0 ? 1 : -1;
      }
    }

    // Fallback: freefall sign disambiguation for IMU ±Z TRIAD
    if (!R_torso_from_imu) {
      let sx = 0, sy = 0, sz = 0, n = 0;
      for (const s of imu) {
        if (s.t < f0 || s.t > f1) continue;
        sx += s.ax; sy += s.ay; sz += s.az; n++;
      }
      if (n > 0) {
        const R_plus = triadPocketTransform(window.meanF_imu, 1);
        if (R_plus) {
          const fTorso = matVec(R_plus, [sx / n, sy / n, sz / n]);
          forwardSign = fTorso[0] < 0 ? 1 : -1;
        }
      }
    }
  }

  if (!R_torso_from_imu) {
    R_torso_from_imu = triadPocketTransform(window.meanF_imu, forwardSign);
    if (!R_torso_from_imu) return null;
  }

  // Baseline single-window NED attitude & tilt residual at tCal.
  const R_ned_from_imu_cal = matMul(rotZ(window.meanTrack_degT), R_torso_from_imu);
  const R_corr = matMul(R_ned_from_imu_cal, transpose(R_e_from_imu));
  const { yaw_deg: singleWinYaw_deg, tilt_deg } = yawAndTiltResidual(R_corr);

  let yawOffset_deg = singleWinYaw_deg;
  let yawRefTime_s = tCal;
  let yawDrift_degPerSec = 0;
  let yawMethod: YawCalibrationMethod = 'single-window';
  let windEstimate: WindEstimate | undefined;

  // Attempt multi-leg wind + yaw-drift fit across the canopy search range.
  if (options.fitWindAndDrift !== false) {
    const windFit = fitCanopyWindAndYawDrift(
      imu,
      track,
      activeQuat,
      quatConvention,
      R_torso_from_imu,
      searchStart_s,
      searchEnd_s,
      tCal,
    );
    if (windFit) {
      yawOffset_deg = windFit.yawOffset_deg;
      yawDrift_degPerSec = windFit.yawDrift_degPerSec;
      yawMethod = 'wind-fit';
      windEstimate = windFit.wind;
    }
  }

  // If wind fit was under-constrained and caller supplied a final-approach
  // window, prefer an into-the-wind final-approach heading anchor (minimal crab).
  if (yawMethod === 'single-window' && options.finalApproachWindow) {
    const [fa0, fa1] = options.finalApproachWindow;
    const faWin = findCalibrationWindow(imu, track, fa0, fa1, {
      ...options,
      windowS: Math.min(options.windowS ?? 4, Math.max(2, (fa1 - fa0) * 0.5)),
    });
    if (faWin) {
      const qFa = averageQuaternions(activeQuat, faWin.t0, faWin.t1);
      if (qFa) {
        const R_e_fa = quatToEarthFromImu(qFa, quatConvention);
        const R_ned_fa = matMul(rotZ(faWin.meanTrack_degT), R_torso_from_imu);
        const { yaw_deg: faYaw, tilt_deg: faTilt } = yawAndTiltResidual(
          matMul(R_ned_fa, transpose(R_e_fa)),
        );
        if (faTilt <= 15) {
          yawOffset_deg = faYaw;
          yawRefTime_s = (faWin.t0 + faWin.t1) / 2;
          yawMethod = 'final-approach';
        }
      }
    }
  }

  return {
    window,
    forwardSign,
    quatConvention,
    R_torso_from_imu,
    yawOffset_deg,
    yawRefTime_s,
    yawDrift_degPerSec,
    mountMethod,
    interAxisAngle_deg,
    freefallWindow,
    ahrsSource,
    yawMethod,
    windEstimate,
    resolvedQuat: ahrsSource === 'offline-pimu' ? activeQuat : undefined,
    tiltResidual_deg: tilt_deg,
    quatGravityAgreement_deg,
  };
}

// ---------------------------------------------------------------------------
// Attitude & Base-Exit-Frame quaternion series
// ---------------------------------------------------------------------------

export interface TorsoAttitude {
  t: number;
  roll_deg: number;
  pitch_deg: number;   // belly-to-earth freefall ≈ -90; upright ≈ 0
  yaw_degT: number;    // true heading of the chest normal
}

/** Drift-compensated AHRS yaw offset ψ(t) in degrees at timestamp t. */
export function yawOffsetAt(t: number, cal: TorsoCalibration): number {
  if (!cal.yawDrift_degPerSec) return cal.yawOffset_deg;
  const dt = Math.max(-MAX_DRIFT_EXTRAPOLATION_S, Math.min(MAX_DRIFT_EXTRAPOLATION_S, t - cal.yawRefTime_s));
  return cal.yawOffset_deg + cal.yawDrift_degPerSec * dt;
}

/** Full R(NED←T) rotation matrix at a single quaternion sample. */
export function torsoMatrixAt(q: QuatSample, cal: TorsoCalibration): Mat3 {
  return matMul(
    matMul(rotZ(yawOffsetAt(q.t, cal)), quatToEarthFromImu(q, cal.quatConvention)),
    transpose(cal.R_torso_from_imu),
  );
}

/**
 * Active rotation quaternion [w, x, y, z] mapping Body/Torso → Base Exit Frame:
 *   R(BEF←T)(t) = Rz(-jumpRunTrack_degT) · R(NED←T)(t)
 *
 * Matches FormationViewer's Three.js convention directly without passing
 * through gimbal-locked Euler angles.
 */
export function torsoQuatInBaseExitFrame(
  q: QuatSample,
  cal: TorsoCalibration,
  jumpRunTrack_degT: number,
): [number, number, number, number] {
  const R_bef_from_torso = matMul(rotZ(-jumpRunTrack_degT), torsoMatrixAt(q, cal));
  return matToQuat(R_bef_from_torso);
}

/** Torso attitude of a single quaternion sample under a calibration. */
export function torsoAttitudeAt(q: QuatSample, cal: TorsoCalibration): TorsoAttitude {
  const e = eulerFromMatrix(torsoMatrixAt(q, cal));
  return { t: q.t, roll_deg: e.roll_deg, pitch_deg: e.pitch_deg, yaw_degT: e.yaw_deg };
}

/** Apply a calibration to the whole quaternion stream. */
export function torsoAttitudeSeries(quat: QuatSample[], cal: TorsoCalibration): TorsoAttitude[] {
  const src = cal.resolvedQuat ?? quat;
  return src.map(q => torsoAttitudeAt(q, cal));
}
