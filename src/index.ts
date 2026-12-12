// @tempo/core — shared analysis, formation, and visualization modules

// Formation types are canonical for shared geometric types (GeodeticCoordinates, Vector3)
export * from './formation';

// Analysis re-exports everything except types that conflict with formation
export {
  // dropkick-reader
  DropkickReader,
  ReaderState,
  type KMLDataV1,
  type KMLDisplayV1,
  type IM2Packet,
  type IMUPacket,
  type MagPacket,
  type DeviceStateTransition,
  // dropkick-tools
  METERStoFEET,
  FEETtoMETERS,
  METERStoNAUTICALMILES,
  METERStoSTATUTEMILES,
  KILOMETERStoNAUTICALMILES,
  KILOMETERStoSTATUTEMILES,
  RADtoDEG,
  interp1,
  plottableValuesFromSamples,
  // event-detector
  EventDetector,
  type JumpEvents,
  // gps-path-utils
  type JumpPhase,
  type GeoJSONLineString,
  type GeoJSONPoint,
  type GeoJSONPointCollection,
  PHASE_COLORS,
  type GPSBounds,
  type PhaseSegment,
  gpsToGeoJSON,
  gpsToGeoJSONWithProperties,
  gpsToPointFeatures,
  getPhaseForTimestamp,
  filterByPhase,
  calculateBounds,
  calculateCenter,
  kmphToMph,
  mpsToMph,
  formatGroundspeed,
  getPhaseLabel,
  segmentByPhase,
  findClosestPoint,
  // kml-writer
  KMLWriter,
  // log-parser
  LogParser,
  type ParsedLogData,
  type GPSPoint,
  // offline-ahrs
  runOfflineAhrs,
  type OfflineAhrsOptions,
  // torso-orientation
  estimateTorsoCalibration,
  findCalibrationWindow,
  findFreefallWindow,
  twoPhasePocketTransform,
  triadPocketTransform,
  fitCanopyWindAndYawDrift,
  resolveAhrsStream,
  averageQuaternions,
  yawOffsetAt,
  torsoMatrixAt,
  torsoQuatInBaseExitFrame,
  torsoAttitudeAt,
  torsoAttitudeSeries,
  quatToEarthFromImu,
  eulerFromMatrix,
  MIN_TORSO_LOG_VERSION,
  type ImuSample,
  type TrackSample,
  type QuatSample,
  type QuatConvention,
  type MountMethod,
  type AhrsSource,
  type YawCalibrationMethod,
  type CalibrationWindow,
  type FreefallWindow,
  type WindEstimate,
  type TorsoCalibration,
  type TorsoAttitude,
  // opening-anomalies
  analyzeOpening,
  impliedFreefallHeading_degT,
  unwrapYaw_deg,
  type OpeningAnalysis,
  type OpeningAnalysisOptions,
  type LineTwistClass,
  // rr-geodesy
  WGS84_MAJOR,
  WGS84_MINOR,
  WGS84_ECCENTRICITY,
  WGS84_ECCENTRICITY_SQR,
  PI_2,
  DEGtoRAD,
  normalizeLatitude,
  normalizeLongitude,
  traverseEllipsoid,
  traverse,
} from './analysis';

// Re-export TimeSeriesPoint from analysis (log-parser) explicitly
// since formation also defines a TimeSeriesPoint (different shape)
export { type TimeSeriesPoint as AnalysisTimeSeriesPoint } from './analysis/log-parser';

export * from './utils';
export * from './components';
