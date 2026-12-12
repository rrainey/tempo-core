// lib/formation/orientation-estimator.ts
//
// Estimates skydiver body orientation in the Base Exit Frame (active rotation
// Body → Base Exit Frame, matching Three.js Object3D.quaternion).
//
// Primary path: estimateFormationPose() delegates to the unified pose
// calibration engine in analysis/torso-orientation.ts (pocket-agnostic
// two-regime specific-force calibration, wind + gyro-drift heading fit, and
// offline 20 Hz AHRS fallback for legacy v110 logs).
//
// Legacy entry points (estimateOrientation, interpolateQuaternionsToTimePoints,
// calibrateOrientationHumanAssisted, interpolateQuaternionsHumanAssisted) are
// preserved with their quaternion convention and rotation-order bugs fixed.

import type { KMLDataV1, IM2Packet, IMUPacket } from '../analysis/dropkick-reader';
import type { JumpEvents } from '../analysis/event-detector';
import type { GPSPoint } from '../analysis/log-parser';
import {
  estimateTorsoCalibration,
  torsoQuatInBaseExitFrame,
  type ImuSample,
  type TrackSample,
  type QuatSample,
  type TorsoCalibration,
} from '../analysis/torso-orientation';

// ─── Types ──────────────────────────────────────────────────────

export interface Quaternion {
  w: number;
  x: number;
  y: number;
  z: number;
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface QuaternionSample {
  timeOffset: number;
  q: Quaternion;
}

export interface OrientationEstimate {
  q_D_to_B: Quaternion;          // Fixed rotation: Device frame → Body frame
  q_NED_to_R: Quaternion | null; // Heading correction: NED → AHRS reference frame
  quality: number;                // 0–1, based on inter-axis geometry
  freefallWindowUsed: [number, number];
  landingWindowUsed: [number, number];
}

export interface FormationPoseInput {
  imuPackets: IMUPacket[];
  im2Packets: IM2Packet[];
  gps: GPSPoint[];
  logVersion?: number;
}

export interface FormationPoseResult {
  samples: QuaternionSample[];
  calibration: TorsoCalibration;
}

// ─── Quaternion Math ────────────────────────────────────────────

function qMultiply(a: Quaternion, b: Quaternion): Quaternion {
  return {
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  };
}

function qConjugate(q: Quaternion): Quaternion {
  return { w: q.w, x: -q.x, y: -q.y, z: -q.z };
}

function qNormalize(q: Quaternion): Quaternion {
  const len = Math.sqrt(q.w * q.w + q.x * q.x + q.y * q.y + q.z * q.z);
  if (len < 1e-12) return { w: 1, x: 0, y: 0, z: 0 };
  return { w: q.w / len, x: q.x / len, y: q.y / len, z: q.z / len };
}

function qDot(a: Quaternion, b: Quaternion): number {
  return a.w * b.w + a.x * b.x + a.y * b.y + a.z * b.z;
}

/**
 * Rotate vector v by quaternion q: result = q ⊗ [0,v] ⊗ q*
 */
export function quaternionRotateVector(q: Quaternion, v: Vec3): Vec3 {
  const qv: Quaternion = { w: 0, x: v.x, y: v.y, z: v.z };
  const result = qMultiply(qMultiply(q, qv), qConjugate(q));
  return { x: result.x, y: result.y, z: result.z };
}

/**
 * Spherical linear interpolation between two quaternions.
 */
export function slerp(q1: Quaternion, q2: Quaternion, t: number): Quaternion {
  let dot = qDot(q1, q2);

  // Ensure shortest path
  let q2adj = q2;
  if (dot < 0) {
    q2adj = { w: -q2.w, x: -q2.x, y: -q2.y, z: -q2.z };
    dot = -dot;
  }

  // If quaternions are very close, use linear interpolation
  if (dot > 0.9995) {
    return qNormalize({
      w: q1.w + t * (q2adj.w - q1.w),
      x: q1.x + t * (q2adj.x - q1.x),
      y: q1.y + t * (q2adj.y - q1.y),
      z: q1.z + t * (q2adj.z - q1.z),
    });
  }

  const theta = Math.acos(Math.min(dot, 1));
  const sinTheta = Math.sin(theta);
  const w1 = Math.sin((1 - t) * theta) / sinTheta;
  const w2 = Math.sin(t * theta) / sinTheta;

  return qNormalize({
    w: w1 * q1.w + w2 * q2adj.w,
    x: w1 * q1.x + w2 * q2adj.x,
    y: w1 * q1.y + w2 * q2adj.y,
    z: w1 * q1.z + w2 * q2adj.z,
  });
}

// ─── Vector Math ────────────────────────────────────────────────

function vecAdd(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function vecScale(v: Vec3, s: number): Vec3 {
  return { x: v.x * s, y: v.y * s, z: v.z * s };
}

function vecDot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function vecCross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function vecLength(v: Vec3): number {
  return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
}

function vecNormalize(v: Vec3): Vec3 {
  const len = vecLength(v);
  if (len < 1e-12) return { x: 0, y: 0, z: 0 };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function yawQuaternion(angle_deg: number): Quaternion {
  const halfAngle = (angle_deg * Math.PI / 180) / 2;
  return { w: Math.cos(halfAngle), x: 0, y: 0, z: Math.sin(halfAngle) };
}

/**
 * Binary-search bracket + SLERP for a sorted QuaternionSample[] array.
 */
function slerpSampleAt(sorted: QuaternionSample[], targetT: number): Quaternion | null {
  if (sorted.length === 0) return null;
  if (targetT < sorted[0].timeOffset || targetT > sorted[sorted.length - 1].timeOffset) {
    return null;
  }
  if (sorted.length === 1) return sorted[0].q;

  let lo = 0;
  let hi = sorted.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].timeOffset <= targetT) lo = mid; else hi = mid;
  }
  const before = sorted[lo];
  const after = sorted[hi];
  const dt = after.timeOffset - before.timeOffset;
  const t = dt > 0 ? (targetT - before.timeOffset) / dt : 0;
  return slerp(before.q, after.q, t);
}

// ─── Unified Formation Pose Estimator (Recommended) ────────────

/**
 * Estimate body orientation quaternions (active Body → Base Exit Frame) for a
 * formation participant using the unified torso-orientation calibration engine:
 *   - Full-rate 20 Hz $PIMU pocket-agnostic two-phase mounting (canopy + freefall)
 *   - Multi-leg canopy wind + linear gyro yaw-drift heading calibration
 *     (with final-approach into-the-wind and single-window fallbacks)
 *   - Automatic offline 20 Hz AHRS recovery for v110 / missing $PIM2 logs
 *
 * Output quaternions map Body local vectors → Base Exit Frame (matching
 * FormationViewer's Three.js Object3D.quaternion after baseQuatToWorld).
 */
export function estimateFormationPose(
  input: FormationPoseInput,
  jumpEvents: JumpEvents,
  targetTimeOffsets: number[],
  jumpRunTrack_degT: number,
  options: { allowOfflineAhrs?: boolean; maxTiltResidual_deg?: number } = {},
): FormationPoseResult | null {
  const exit = jumpEvents.exitOffsetSec;
  const deploy = jumpEvents.deploymentOffsetSec;
  const landing = jumpEvents.landingOffsetSec;
  if (exit == null || deploy == null || landing == null) return null;

  const imu: ImuSample[] = input.imuPackets
    .filter(p => p.timeOffset !== undefined)
    .map(p => ({
      t: p.timeOffset!,
      ax: p.accX_mps2,
      ay: p.accY_mps2,
      az: p.accZ_mps2,
      gx: p.rotX_rps,
      gy: p.rotY_rps,
      gz: p.rotZ_rps,
    }));

  const track: TrackSample[] = input.gps
    .filter(p => p.groundTrack_degT !== undefined && p.groundspeed_kmph !== undefined)
    .map(p => ({
      t: p.timestamp,
      track_degT: p.groundTrack_degT!,
      speed_mps: p.groundspeed_kmph! / 3.6,
    }));

  const quat: QuatSample[] = input.im2Packets
    .filter(p => p.timeOffset !== undefined)
    .map(p => ({
      t: p.timeOffset!,
      w: p.q0,
      x: p.q1,
      y: p.q2,
      z: p.q3,
    }));

  const ffDur = deploy - exit;
  const ffStart = exit + Math.min(10, Math.max(4, ffDur * 0.25));
  const ffEnd = deploy - Math.min(4, Math.max(2, ffDur * 0.15));
  const freefallRange: [number, number] | undefined =
    ffEnd - ffStart >= 2 ? [ffStart, ffEnd] : undefined;

  const cal = estimateTorsoCalibration(imu, track, quat, deploy + 20, landing - 8, {
    logVersion: input.logVersion,
    freefall: freefallRange,
    allowOfflineAhrs: options.allowOfflineAhrs ?? true,
    finalApproachWindow: [landing - 18, landing - 5],
  });
  if (!cal) return null;

  const maxTilt = options.maxTiltResidual_deg ?? 15;
  if (cal.tiltResidual_deg > maxTilt) return null;

  const activeQuat = (cal.resolvedQuat ?? quat)
    .slice()
    .sort((a, b) => a.t - b.t);
  if (activeQuat.length < 2) return null;

  // Convert full 20 Hz stream to Base Exit Frame quaternions (active Body→BEF)
  const befSeries: QuaternionSample[] = activeQuat.map(qs => {
    const [w, x, y, z] = torsoQuatInBaseExitFrame(qs, cal, jumpRunTrack_degT);
    return { timeOffset: qs.t, q: { w, x, y, z } };
  });

  // SLERP onto requested GNSS time points
  const samples: QuaternionSample[] = [];
  for (const targetT of targetTimeOffsets) {
    const q = slerpSampleAt(befSeries, targetT);
    if (q) samples.push({ timeOffset: targetT, q });
  }

  return { samples, calibration: cal };
}

// ─── Legacy Automatic Estimator (Fixed Quaternion Convention) ───

/**
 * Gravity direction in the AHRS NED reference frame (+Z = down).
 *
 * Fusion AHRS logs q_E←D (Sensor → Earth): v_earth = q ⊗ v_sensor ⊗ q*.
 * Therefore Earth → Sensor is conj(q): v_sensor = q* ⊗ v_earth ⊗ q.
 */
const GRAVITY_IN_REF_FRAME: Vec3 = { x: 0, y: 0, z: 1 };

function estimateBodyXAxis(
  im2Packets: IM2Packet[],
  freefallWindow: [number, number]
): Vec3 | null {
  const [tStart, tEnd] = freefallWindow;

  const samples = im2Packets.filter(
    p => p.timeOffset !== undefined && p.timeOffset >= tStart && p.timeOffset <= tEnd
  );

  if (samples.length < 10) {
    console.warn(`[Orientation] Too few PIM2 samples in freefall window: ${samples.length}`);
    return null;
  }

  let sum: Vec3 = { x: 0, y: 0, z: 0 };
  for (const s of samples) {
    // Fusion $PIM2 is Sensor→Earth; conjugate rotates Earth→Sensor.
    const q_E_to_D = qConjugate({ w: s.q0, x: s.q1, y: s.q2, z: s.q3 });
    const gravInDevice = quaternionRotateVector(q_E_to_D, GRAVITY_IN_REF_FRAME);
    sum = vecAdd(sum, gravInDevice);
  }

  const mean = vecScale(sum, 1 / samples.length);
  const len = vecLength(mean);

  if (len < 0.3) {
    console.warn(`[Orientation] Freefall gravity vector too scattered: magnitude=${len.toFixed(3)}`);
    return null;
  }

  return vecNormalize(mean);
}

function estimateBodyZAxis(
  kmlEntries: KMLDataV1[],
  landingWindow: [number, number]
): Vec3 | null {
  const [tStart, tEnd] = landingWindow;

  const entries = kmlEntries.filter(
    e => e.timeOffset >= tStart && e.timeOffset <= tEnd && e.accel_mps2 !== null
  );

  if (entries.length < 5) {
    console.warn(`[Orientation] Too few accel samples in landing window: ${entries.length}`);
    return null;
  }

  let sum: Vec3 = { x: 0, y: 0, z: 0 };
  for (const e of entries) {
    sum = vecAdd(sum, e.accel_mps2!);
  }

  const mean = vecScale(sum, 1 / entries.length);
  const mag = vecLength(mean);
  if (mag < 6 || mag > 13) {
    console.warn(`[Orientation] Accel magnitude out of range in landing window: ${mag.toFixed(2)} m/s²`);
    return null;
  }

  return vecNormalize(vecScale(mean, -1));
}

function orthogonalizeAxes(
  xRaw: Vec3,
  zRaw: Vec3
): { xHat: Vec3; yHat: Vec3; zHat: Vec3 } {
  const zHat = vecNormalize(zRaw);
  const xPrime = vecAdd(xRaw, vecScale(zHat, -vecDot(xRaw, zHat)));
  const xHat = vecNormalize(xPrime);
  const yHat = vecNormalize(vecCross(zHat, xHat));
  return { xHat, yHat, zHat };
}

function rotationMatrixToQuaternion(
  xHat: Vec3,
  yHat: Vec3,
  zHat: Vec3
): Quaternion {
  // R_D→B: rows are body axes expressed in device coords
  const r00 = xHat.x, r01 = xHat.y, r02 = xHat.z;
  const r10 = yHat.x, r11 = yHat.y, r12 = yHat.z;
  const r20 = zHat.x, r21 = zHat.y, r22 = zHat.z;

  const trace = r00 + r11 + r22;
  let w: number, x: number, y: number, z: number;

  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    w = 0.25 / s;
    x = (r21 - r12) * s;
    y = (r02 - r20) * s;
    z = (r10 - r01) * s;
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(1 + r00 - r11 - r22);
    w = (r21 - r12) / s;
    x = 0.25 * s;
    y = (r01 + r10) / s;
    z = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(1 + r11 - r00 - r22);
    w = (r02 - r20) / s;
    x = (r01 + r10) / s;
    y = 0.25 * s;
    z = (r12 + r21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + r22 - r00 - r11);
    w = (r10 - r01) / s;
    x = (r02 + r20) / s;
    y = (r12 + r21) / s;
    z = 0.25 * s;
  }

  return qNormalize({ w, x, y, z });
}

function getFreefallWindow(jumpEvents: JumpEvents): [number, number] | null {
  if (jumpEvents.exitOffsetSec === undefined) return null;

  const ffDur =
    jumpEvents.deploymentOffsetSec !== undefined
      ? jumpEvents.deploymentOffsetSec - jumpEvents.exitOffsetSec
      : 40;
  const start = jumpEvents.exitOffsetSec + Math.min(12, Math.max(4, ffDur * 0.25));
  const end =
    jumpEvents.deploymentOffsetSec !== undefined
      ? Math.min(start + 10, jumpEvents.deploymentOffsetSec - Math.min(5, Math.max(2, ffDur * 0.15)))
      : start + 10;

  if (end - start < 2) {
    console.warn(`[Orientation] Freefall window too short: ${(end - start).toFixed(1)}s`);
    return null;
  }

  return [start, end];
}

function getLandingWindow(kmlEntries: KMLDataV1[]): [number, number] | null {
  let windowStart: number | null = null;
  let windowEnd: number | null = null;

  for (let i = kmlEntries.length - 1; i >= 0; i--) {
    const alt = kmlEntries[i].baroAlt_ft;
    if (alt === null) continue;

    if (alt >= 50 && alt <= 150) {
      if (windowEnd === null) windowEnd = kmlEntries[i].timeOffset;
      windowStart = kmlEntries[i].timeOffset;
    } else if (windowEnd !== null) {
      break;
    }
  }

  if (windowStart === null || windowEnd === null || windowEnd - windowStart < 2) {
    console.warn('[Orientation] Could not find adequate prior-landing window (150-50 ft AGL)');
    return null;
  }

  return [windowStart, windowEnd];
}

function getFinalApproachWindow(jumpEvents: JumpEvents): [number, number] | null {
  if (jumpEvents.landingOffsetSec === undefined) return null;

  const start = jumpEvents.landingOffsetSec - 15;
  const end = jumpEvents.landingOffsetSec - 5;

  if (start < 0 || end - start < 3) return null;
  return [start, end];
}

function estimateHeadingCorrection(
  im2Packets: IM2Packet[],
  kmlEntries: KMLDataV1[],
  q_D_to_B: Quaternion,
  jumpEvents: JumpEvents
): Quaternion | null {
  const window = getFinalApproachWindow(jumpEvents);
  if (!window) return null;

  const [tStart, tEnd] = window;

  const gpsHeadings: number[] = [];
  for (const e of kmlEntries) {
    if (
      e.timeOffset >= tStart &&
      e.timeOffset <= tEnd &&
      e.groundtrack_degT !== null &&
      e.groundtrack_degT !== undefined &&
      e.groundspeed_kmph !== null &&
      e.groundspeed_kmph !== undefined &&
      e.groundspeed_kmph > 5
    ) {
      gpsHeadings.push(e.groundtrack_degT);
    }
  }
  if (gpsHeadings.length < 3) return null;

  let sinSum = 0, cosSum = 0;
  for (const h of gpsHeadings) {
    const rad = h * Math.PI / 180;
    sinSum += Math.sin(rad);
    cosSum += Math.cos(rad);
  }
  const gpsHeading_rad = Math.atan2(sinSum / gpsHeadings.length, cosSum / gpsHeadings.length);

  const pim2Samples = im2Packets.filter(
    p => p.timeOffset !== undefined && p.timeOffset >= tStart && p.timeOffset <= tEnd
  );
  if (pim2Samples.length < 10) return null;

  // q_B_to_R = q_D_to_R ⊗ q_B_to_D = q_PIM2 ⊗ conj(q_D_to_B)
  const q_B_to_D = qConjugate(q_D_to_B);
  const BODY_X: Vec3 = { x: 1, y: 0, z: 0 };
  let bodyHdgSinSum = 0, bodyHdgCosSum = 0, validCount = 0;

  for (const s of pim2Samples) {
    const q_D_to_R: Quaternion = { w: s.q0, x: s.q1, y: s.q2, z: s.q3 };
    const q_B_to_R = qNormalize(qMultiply(q_D_to_R, q_B_to_D));
    const xInR = quaternionRotateVector(q_B_to_R, BODY_X);

    if (Math.hypot(xInR.x, xInR.y) < 0.1) continue;
    const hdg_rad = Math.atan2(xInR.y, xInR.x);
    bodyHdgSinSum += Math.sin(hdg_rad);
    bodyHdgCosSum += Math.cos(hdg_rad);
    validCount++;
  }
  if (validCount < 5) return null;

  const bodyHeading_rad = Math.atan2(bodyHdgSinSum / validCount, bodyHdgCosSum / validCount);
  const yawOffset_rad = gpsHeading_rad - bodyHeading_rad;

  // q_NED→R is rotation by -yawOffset about Z (down); q_R→NED is +yawOffset.
  const halfAngle = -yawOffset_rad / 2;
  return qNormalize({ w: Math.cos(halfAngle), x: 0, y: 0, z: Math.sin(halfAngle) });
}

/**
 * Legacy automatic estimator when only $PIM2 + GNSS-cadence KMLDataV1 are
 * supplied (prefer estimateFormationPose() when full-rate $PIMU is available).
 */
export function estimateOrientation(
  im2Packets: IM2Packet[],
  kmlEntries: KMLDataV1[],
  jumpEvents: JumpEvents
): OrientationEstimate | null {
  const freefallWindow = getFreefallWindow(jumpEvents);
  if (!freefallWindow) return null;

  const landingWindow = getLandingWindow(kmlEntries);
  if (!landingWindow) return null;

  const xRaw = estimateBodyXAxis(im2Packets, freefallWindow);
  if (!xRaw) return null;

  const zRaw = estimateBodyZAxis(kmlEntries, landingWindow);
  if (!zRaw) return null;

  const rawDot = Math.max(-1, Math.min(1, vecDot(xRaw, zRaw)));
  const angleDeg = Math.acos(rawDot) * 180 / Math.PI;
  if (angleDeg < 45 || angleDeg > 125) return null;

  const deviationFrom90 = Math.abs(90 - angleDeg);
  const quality = Math.max(0, Math.min(1, 1 - deviationFrom90 / 45));

  const { xHat, yHat, zHat } = orthogonalizeAxes(xRaw, zRaw);
  const q_D_to_B = rotationMatrixToQuaternion(xHat, yHat, zHat);
  const q_NED_to_R = estimateHeadingCorrection(im2Packets, kmlEntries, q_D_to_B, jumpEvents);

  return {
    q_D_to_B,
    q_NED_to_R,
    quality,
    freefallWindowUsed: freefallWindow,
    landingWindowUsed: landingWindow,
  };
}

// ─── Human-Assisted Orientation Estimation (Fixed Rotation Order) ─

export interface HumanAssistedCalibration {
  q_ref: Quaternion;              // q_D→R (Sensor→Earth) at calibration time
  calibrationTimeOffset: number;
}

export function calibrateOrientationHumanAssisted(
  kmlEntries: KMLDataV1[],
  im2Packets: IM2Packet[],
  calibrationTimeOffset: number,
): HumanAssistedCalibration | null {
  const accelEntries = kmlEntries.filter(
    e =>
      e.accel_mps2 !== null &&
      e.timeOffset >= calibrationTimeOffset - 0.5 &&
      e.timeOffset <= calibrationTimeOffset + 0.5
  );

  if (accelEntries.length > 0) {
    let accelSum: Vec3 = { x: 0, y: 0, z: 0 };
    for (const e of accelEntries) accelSum = vecAdd(accelSum, e.accel_mps2!);
    const mag = vecLength(vecScale(accelSum, 1 / accelEntries.length));
    if (mag < 4) {
      console.warn(
        `[Orientation] Accel magnitude very low (${mag.toFixed(1)} m/s²) at t=${calibrationTimeOffset.toFixed(1)}s`
      );
    }
  }

  const sorted = im2Packets
    .filter(p => p.timeOffset !== undefined)
    .sort((a, b) => a.timeOffset! - b.timeOffset!)
    .map(p => ({ timeOffset: p.timeOffset!, q: { w: p.q0, x: p.q1, y: p.q2, z: p.q3 } }));

  if (sorted.length < 2) return null;
  const q_ref = slerpSampleAt(sorted, calibrationTimeOffset);
  if (!q_ref) return null;

  return { q_ref, calibrationTimeOffset };
}

/**
 * Belly-to-earth active rotation in the Base Frame (Body → BEF):
 *   +X (chest) → +Z (down)
 *   -Z (head)  → +X (forward along track)
 */
const Q_BELLY_DOWN: Quaternion = {
  w: Math.cos(-Math.PI / 4),
  x: 0,
  y: Math.sin(-Math.PI / 4),
  z: 0,
};

/**
 * Fallback human-assisted interpolation when full calibration is unavailable.
 *
 * Since q_PIM2(t) = q_E←D(t), the Earth-frame relative rotation from t_cal is
 *   q_delta_earth(t) = q_E←D(t) ⊗ conj(q_E←D(t_cal))
 *
 * Premultiplying q_delta_earth ONTO Q_BELLY_DOWN:
 *   q_out(t) = q_delta_earth(t) ⊗ Q_BELLY_DOWN
 * applies Earth-frame rotations in world/Base axes (so a horizontal turn about
 * gravity +Z_E rotates the belly-down mesh horizontally instead of rolling it
 * about the spine).
 */
export function interpolateQuaternionsHumanAssisted(
  im2Packets: IM2Packet[],
  targetTimeOffsets: number[],
  q_ref: Quaternion
): QuaternionSample[] {
  const sorted = im2Packets
    .filter(p => p.timeOffset !== undefined)
    .sort((a, b) => a.timeOffset! - b.timeOffset!)
    .map(p => ({ timeOffset: p.timeOffset!, q: { w: p.q0, x: p.q1, y: p.q2, z: p.q3 } }));

  if (sorted.length < 2) return [];

  const q_ref_inv = qConjugate(q_ref);
  const results: QuaternionSample[] = [];

  for (const targetT of targetTimeOffsets) {
    const q_D_to_R = slerpSampleAt(sorted, targetT);
    if (!q_D_to_R) continue;

    const q_delta_earth = qNormalize(qMultiply(q_D_to_R, q_ref_inv));
    const q_out = qNormalize(qMultiply(q_delta_earth, Q_BELLY_DOWN));

    results.push({ timeOffset: targetT, q: q_out });
  }

  return results;
}

// ─── Shared Utilities ──────────────────────────────────────────

/**
 * Compute active body orientation quaternion in AHRS Earth frame:
 *   q_B→R(t) = q_D→R(t) ⊗ conj(q_D→B)
 *
 * (Fusion $PIM2 is q_D→R, Sensor → Earth.)
 */
export function computeBodyOrientation(
  q_D_to_B: Quaternion,
  q_D_to_R: Quaternion
): Quaternion {
  return qNormalize(qMultiply(q_D_to_R, qConjugate(q_D_to_B)));
}

/**
 * Interpolate $PIM2 quaternions onto target timestamps, producing active
 * Body → Base Exit Frame quaternions:
 *   q_B→BEF(t) = q_NED→BEF ⊗ q_R→NED ⊗ q_D→R(t) ⊗ q_B→D
 */
export function interpolateQuaternionsToTimePoints(
  im2Packets: IM2Packet[],
  targetTimeOffsets: number[],
  q_D_to_B: Quaternion,
  q_NED_to_R: Quaternion | null,
  jumpRunTrack_degT: number
): QuaternionSample[] {
  const sorted = im2Packets
    .filter(p => p.timeOffset !== undefined)
    .sort((a, b) => a.timeOffset! - b.timeOffset!)
    .map(p => ({ timeOffset: p.timeOffset!, q: { w: p.q0, x: p.q1, y: p.q2, z: p.q3 } }));

  if (sorted.length < 2) return [];

  const q_B_to_D = qConjugate(q_D_to_B);
  const q_NED_to_BEF = yawQuaternion(-jumpRunTrack_degT);

  // Prefix applied in Earth/NED frame: q_NED→BEF ⊗ q_R→NED
  const prefix = q_NED_to_R
    ? qNormalize(qMultiply(q_NED_to_BEF, qConjugate(q_NED_to_R)))
    : null;

  const results: QuaternionSample[] = [];

  for (const targetT of targetTimeOffsets) {
    const q_D_to_R = slerpSampleAt(sorted, targetT);
    if (!q_D_to_R) continue;

    let q_out = qNormalize(qMultiply(q_D_to_R, q_B_to_D));
    if (prefix) {
      q_out = qNormalize(qMultiply(prefix, q_out));
    }

    results.push({ timeOffset: targetT, q: q_out });
  }

  return results;
}
