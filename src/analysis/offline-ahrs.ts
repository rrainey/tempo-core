// analysis/offline-ahrs.ts
//
// Offline 20 Hz gravity-gated Mahony complementary filter operating on raw
// $PIMU (accel + gyro) streams. Produces NED Sensor→Earth quaternions matching
// the Fusion AHRS convention used in Tempo-BT firmware v1.2.0+.
//
// Primary purpose: automatic fallback for legacy v1.0.0 ($PVER 110) logs
// whose logged $PIM2 quaternions are incompatible, or any log missing $PIM2.
//
// Dependency-free so Jest can load it without the geodesy ESM chain.

import type { ImuSample, QuatSample } from './torso-orientation';

const G_MPS2 = 9.80665;

export interface OfflineAhrsOptions {
  /** Proportional accelerometer feedback gain (rad/s per unit cross-product). Default 0.5. */
  kp?: number;
  /** Acceptable specific-force magnitude band (m/s²) for gravity updates. Default [8.3, 11.3]. */
  accelMagRange_mps2?: [number, number];
  /** Max angular discrepancy (deg) before accel is rejected. Default 25°. */
  maxAccelError_deg?: number;
  /** Consecutive rejected samples before forcing recovery (60 @ 20 Hz = 3 s). Default 60. */
  recoveryTriggerSamples?: number;
}

/**
 * Initialize a Sensor→Earth (NED) quaternion from a mean specific-force vector
 * so that R(q) · (meanF / |meanF|) = (0, 0, -1)_NED (up in NED), with zero yaw.
 */
function initQuaternionFromSpecificForce(
  fx: number,
  fy: number,
  fz: number,
): [number, number, number, number] {
  const m = Math.hypot(fx, fy, fz);
  if (m < 1e-6) return [1, 0, 0, 0];
  const ux = fx / m;
  const uy = fy / m;
  const uz = fz / m;

  // Shortest-arc quaternion mapping u → (0, 0, -1):
  //   dot(u, target) = -uz
  //   cross(u, target) = (-uy, ux, 0)
  const d = -uz;
  if (d < -0.999999) {
    // 180° flip about X
    return [0, 1, 0, 0];
  }
  const s = Math.sqrt(2 * (1 + d));
  const w = s * 0.5;
  const x = -uy / s;
  const y = ux / s;
  const z = 0;
  const n = Math.hypot(w, x, y, z) || 1;
  return [w / n, x / n, y / n, z / n];
}

/**
 * Run an offline gravity-gated Mahony AHRS over a 20 Hz $PIMU stream.
 *
 * Output convention: Sensor→Earth in NED (X=North, Y=East, Z=Down), where
 * v_earth = R(q) · v_sensor — identical to Tempo-BT firmware v1.2.0+ $PIM2.
 */
export function runOfflineAhrs(
  imu: ImuSample[],
  options: OfflineAhrsOptions = {},
): QuatSample[] {
  if (imu.length === 0) return [];

  const kp = options.kp ?? 0.5;
  const [minMag, maxMag] = options.accelMagRange_mps2 ?? [8.3, 11.3];
  const maxErrSin = Math.sin(((options.maxAccelError_deg ?? 25) * Math.PI) / 180);
  const recoveryLimit = options.recoveryTriggerSamples ?? 60;

  // Initialize tilt from the first ~2 s of samples (up to 40 samples @ 20 Hz)
  // that lie near 1 g; fall back to the first 40 samples unconditionally.
  let initFx = 0;
  let initFy = 0;
  let initFz = 0;
  let initN = 0;
  const initEnd = Math.min(imu.length, 40);
  for (let i = 0; i < initEnd; i++) {
    const s = imu[i];
    const m = Math.hypot(s.ax, s.ay, s.az);
    if (m >= minMag && m <= maxMag) {
      initFx += s.ax;
      initFy += s.ay;
      initFz += s.az;
      initN++;
    }
  }
  if (initN === 0) {
    for (let i = 0; i < initEnd; i++) {
      initFx += imu[i].ax;
      initFy += imu[i].ay;
      initFz += imu[i].az;
    }
    initN = initEnd;
  }

  let [qw, qx, qy, qz] = initQuaternionFromSpecificForce(
    initFx / initN,
    initFy / initN,
    initFz / initN,
  );

  let rejectCount = 0;
  let inRecovery = false;
  const out: QuatSample[] = new Array(imu.length);

  for (let i = 0; i < imu.length; i++) {
    const s = imu[i];
    const dt = i === 0 ? 0.05 : Math.min(0.25, Math.max(0.001, s.t - imu[i - 1].t));

    // Predicted NED "up" (0, 0, -1) expressed in sensor frame: R(q)^T · (0, 0, -1).
    // Third row of R(q) is [2(xz - wy), 2(yz + wx), 1 - 2(x² + y²)].
    const upX = -2 * (qx * qz - qw * qy);
    const upY = -2 * (qy * qz + qw * qx);
    const upZ = -(1 - 2 * (qx * qx + qy * qy));

    const amag = Math.hypot(s.ax, s.ay, s.az);
    let ex = 0;
    let ey = 0;
    let ez = 0;

    if (amag > 0.5) {
      const anx = s.ax / amag;
      const any = s.ay / amag;
      const anz = s.az / amag;

      // Cross product (a_norm × up_est) gives the body-frame correction rate
      // that rotates up_est toward a_norm.
      const cx = any * upZ - anz * upY;
      const cy = anz * upX - anx * upZ;
      const cz = anx * upY - any * upX;
      const errSin = Math.hypot(cx, cy, cz);
      const errDot = anx * upX + any * upY + anz * upZ;

      const magOk = amag >= minMag && amag <= maxMag;
      const angleOk = errDot > 0 && errSin <= maxErrSin;

      if (magOk && angleOk) {
        rejectCount = Math.max(0, rejectCount - 4);
        inRecovery = false;
        ex = cx;
        ey = cy;
        ez = cz;
      } else if (magOk) {
        rejectCount++;
        if (rejectCount >= recoveryLimit) {
          inRecovery = true;
        }
        if (inRecovery) {
          // If >90° off, normalize feedback axis so convergence doesn't stall
          if (errDot < 0 && errSin > 1e-6) {
            ex = cx / errSin;
            ey = cy / errSin;
            ez = cz / errSin;
          } else {
            ex = cx;
            ey = cy;
            ez = cz;
          }
        }
      }
      // If |a| is outside [minMag, maxMag] (e.g. exit sub-g or opening shock),
      // trust pure gyro integration without incrementing recovery trigger.
    }

    const wx = s.gx + kp * ex;
    const wy = s.gy + kp * ey;
    const wz = s.gz + kp * ez;

    // Exact exponential-map quaternion integration: q_{k+1} = q_k ⊗ exp(0.5 · ω · dt)
    const wMag = Math.hypot(wx, wy, wz);
    const halfTheta = 0.5 * wMag * dt;
    let dqW: number;
    let dqX: number;
    let dqY: number;
    let dqZ: number;
    if (halfTheta > 1e-8) {
      const k = Math.sin(halfTheta) / wMag;
      dqW = Math.cos(halfTheta);
      dqX = wx * k;
      dqY = wy * k;
      dqZ = wz * k;
    } else {
      dqW = 1;
      dqX = 0.5 * wx * dt;
      dqY = 0.5 * wy * dt;
      dqZ = 0.5 * wz * dt;
    }

    // q = q ⊗ dq
    const nw = qw * dqW - qx * dqX - qy * dqY - qz * dqZ;
    const nx = qw * dqX + qx * dqW + qy * dqZ - qz * dqY;
    const ny = qw * dqY - qx * dqZ + qy * dqW + qz * dqX;
    const nz = qw * dqZ + qx * dqY - qy * dqX + qz * dqW;
    const qn = Math.hypot(nw, nx, ny, nz) || 1;
    qw = nw / qn;
    qx = nx / qn;
    qy = ny / qn;
    qz = nz / qn;

    out[i] = { t: s.t, w: qw, x: qx, y: qy, z: qz };
  }

  return out;
}

/**
 * Convenience constant export for tests/callers inspecting gravity defaults.
 */
export const OFFLINE_AHRS_G_MPS2 = G_MPS2;
