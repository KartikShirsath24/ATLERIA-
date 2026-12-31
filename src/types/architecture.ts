export type ProvenanceSource = 'detected' | 'inferred' | 'confirmed' | 'unknown';

export type RoomType =
  | 'bedroom'
  | 'living'
  | 'dining'
  | 'living_dining'
  | 'kitchen'
  | 'bathroom'
  | 'toilet'
  | 'balcony'
  | 'utility'
  | 'parking'
  | 'verandah'
  | 'lounge'
  | 'staircase'
  | 'corridor'
  | 'foyer'
  | 'unclassified'
  | 'other';

export type OpeningType = 'door' | 'window' | 'sliding_door' | 'archway' | 'vent' | 'gate';

export type SwingDirection =
  | 'inward_left'
  | 'inward_right'
  | 'outward_left'
  | 'outward_right'
  | 'sliding'
  | 'fixed'
  | 'none';

export type MaterialCategory =
  | 'marble'
  | 'granite'
  | 'wood'
  | 'engineered_wood'
  | 'concrete'
  | 'stone'
  | 'ceramic_tile'
  | 'glass'
  | 'metal'
  | 'paint'
  | 'fabric'
  | 'leather';

export type InteriorStylePreset =
  | 'modern_luxury'
  | 'contemporary'
  | 'minimalist'
  | 'scandinavian'
  | 'industrial'
  | 'classic_luxury'
  | 'indian_contemporary';

export type ExteriorStylePreset =
  | 'contemporary_indian'
  | 'modern_minimalist'
  | 'tropical_modern'
  | 'neoclassical'
  | 'brutalist_concrete'
  | 'warm_timber';

export type RoofStyle = 'flat_parapet' | 'cantilever_overhang' | 'sloped_hip' | 'pergola_terrace';

export type WindowStyle = 'aluminum_slim' | 'teak_framed' | 'floor_to_ceiling' | 'arched_classic';

export type BalconyRailingStyle = 'frameless_glass' | 'vertical_metal' | 'horizontal_louver' | 'solid_parapet';

export type RenderQualityPreset = 'draft' | 'high' | 'preview' | 'realtime' | 'ultra';

export type CanonicalQualityTier = 'draft' | 'high' | 'preview';

export type RenderingEngineType = 'threejs' | 'blender_cycles';

export type RenderOutputPurpose =
  | 'exterior_arch'
  | 'interior_luxury'
  | 'aerial'
  | 'room_specific'
  | 'presentation';

export type LightingMood = 'daylight' | 'golden_hour' | 'twilight' | 'night' | 'studio';

export type UnitSystem = 'metric' | 'imperial';

export type Point2D = {
  x: number;
  z: number;
};

export interface MaterialSpec {
  id: string;
  name: string;
  category: MaterialCategory;
  baseColor: string;
  secondaryColor?: string;
  roughness: number;
  metalness: number;
  bumpScale: number;
  textureScale: number;
  opacity?: number;
  description: string;
}

export interface Room {
  id: string;
  name: string;
  type: RoomType;
  floorId: string;
  boundary: Point2D[];
  area: number;
  dimensions?: {
    width: number;
    depth: number;
  };
  dimensionsEstimated?: boolean;
  height: number;
  connectedRooms: string[];
  wallIds?: string[];
  openingIds?: string[];
  floorMaterialId: string;
  wallMaterialId: string;
  ceilingMaterialId?: string;
  interiorStyle?: InteriorStylePreset;
  lightingIntensity?: number;
  confidence: number;
  source: ProvenanceSource;
  notes?: string;
}

export interface Wall {
  id: string;
  floorId: string;
  start: Point2D;
  end: Point2D;
  thickness: number;
  height: number;
  isExternal: boolean;
  materialId: string;
  interiorMaterialId?: string;
  openingIds: string[];
  confidence: number;
  source: ProvenanceSource;
}

export interface Opening {
  id: string;
  floorId: string;
  wallId: string;
  type: OpeningType;
  offsetAlongWall: number; // distance from wall.start to center of opening (meters)
  width: number;
  height: number;
  sillHeight: number;
  direction: SwingDirection;
  frameMaterialId?: string;
  isEntrance?: boolean;
  connectsRooms?: string[];
  reviewRequired?: boolean;
  reviewReason?: string;
  confidence: number;
  source: ProvenanceSource;
  label?: string;
}

export interface Staircase {
  id: string;
  floorId: string;
  targetFloorId?: string;
  position: Point2D; // bottom-left anchor in plan space (meters)
  width: number;
  length: number;
  rotation: number; // radians
  riserHeight: number;
  treadDepth: number;
  stepsCount: number;
  style: 'dog_leg' | 'straight' | 'l_shaped' | 'u_shaped';
  materialId: string;
  railingMaterialId: string;
  confidence: number;
  source: ProvenanceSource;
  alignedStairId?: string;
}

export interface Column {
  id: string;
  floorId: string;
  position: Point2D;
  width: number;
  depth: number;
  height: number;
  materialId: string;
  confidence: number;
  source: ProvenanceSource;
}

export type FurnitureCategory =
  | 'bed'
  | 'wardrobe'
  | 'nightstand'
  | 'sofa'
  | 'armchair'
  | 'coffee_table'
  | 'tv_unit'
  | 'rug'
  | 'floor_lamp'
  | 'dining_table'
  | 'dining_chair'
  | 'sideboard'
  | 'kitchen_counter'
  | 'refrigerator'
  | 'stove'
  | 'sink_unit'
  | 'toilet'
  | 'washbasin'
  | 'shower'
  | 'mirror'
  | 'outdoor_chair'
  | 'planter'
  | 'car'
  | 'plant'
  | 'wall_art'
  | 'study_desk'
  | 'curtains'
  | 'dresser';

export interface FurnitureItem {
  id: string;
  assetId: string;
  name: string;
  category: FurnitureCategory;
  roomId: string;
  floorId: string;
  position: Point2D;
  elevationOffset?: number;
  rotation: number; // radians around Y
  dimensions: {
    width: number;
    depth: number;
    height: number;
  };
  primaryMaterialId?: string;
  accentColor?: string;
  customGlbUrl?: string;
  customGlbName?: string;
  hideOverheadCabinets?: boolean;
  source: ProvenanceSource;
}

export type ValidationSeverity = 'error' | 'warning' | 'info';

export type ValidationCategory =
  | 'connectivity'
  | 'duplicate_wall'
  | 'intersection'
  | 'room_boundary'
  | 'door_alignment'
  | 'window_alignment'
  | 'staircase_alignment'
  | 'footprint'
  | 'structural'
  | 'furniture'
  | 'dimensions'
  | 'circulation';

export interface ValidationIssue {
  id: string;
  severity: ValidationSeverity;
  category: ValidationCategory;
  floorId?: string;
  entityId?: string;
  entityLabel?: string;
  message: string;
  suggestion: string;
  roomId?: string;
  suggestedWallId?: string;
  suggestedWallLength?: number;
  neighborRoomId?: string;
  neighborRoomName?: string;
  openingSource?: ProvenanceSource;
  dimensionsEstimated?: boolean;
  code?: string;
  entityIds?: string[];
  measurements?: Record<string, number>;
}

export interface RoomConnectivitySummary {
  entranceOpeningIds: string[];
  reachableRoomIds: string[];
  unreachableRoomIds: string[];
  reviewDoorIds: string[];
  estimatedRoomIds?: string[];
}

export interface ArchitecturalValidationReport {
  timestamp: string;
  issues: ValidationIssue[];
  errorCount: number;
  warningCount: number;
  infoCount: number;
  isValid: boolean;
  connectivity?: RoomConnectivitySummary;
}

export interface Floor {
  id: string;
  name: string;
  level: number; // 0 = Ground, 1 = First, etc.
  elevation: number; // meters from y=0
  height: number; // floor-to-ceiling height in meters
  slabThickness: number;
  rooms: Room[];
  walls: Wall[];
  openings: Opening[];
  staircases: Staircase[];
  columns: Column[];
  furniture: FurnitureItem[];
  source: ProvenanceSource;
}

export interface ExteriorSettings {
  style: ExteriorStylePreset;
  facadeMaterialId: string;
  accentCladdingMaterialId: string;
  plinthMaterialId: string;
  roofStyle: RoofStyle;
  windowStyle: WindowStyle;
  railingStyle: BalconyRailingStyle;
  showLandscaping: boolean;
  treeDensity: 'none' | 'minimal' | 'moderate' | 'lush';
  showBoundaryWall: boolean;
  showDriveway: boolean;
  showOutdoorLighting: boolean;
  showLouvers: boolean;
}

export interface LightingSettings {
  mood: LightingMood;
  sunAzimuth: number; // degrees 0-360
  sunElevation: number; // degrees 5-85
  sunIntensity: number;
  ambientIntensity: number;
  exposure: number;
  interiorWarmth: number;
  enableShadows: boolean;
}

export interface ScaleCalibration {
  isCalibrated: boolean;
  pixelsPerMeter?: number;
  referenceLabel?: string;
  referenceLengthMeters?: number;
  lastCalibratedAt?: string;
  warningMessage: string;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface CameraPreset {
  id: string;
  name: string;
  purpose: RenderOutputPurpose;
  position: Vec3;
  target: Vec3;
  fov: number; // vertical FOV degrees (Three.js perspective)
  focalLengthMm: number; // equivalent 35mm sensor lens length (Blender Cycles)
  floorId?: string;
  roomId?: string;
  isDefault?: boolean;
}

export interface BuildingRevisionRecord {
  revision: number;
  revisionId: string;
  createdAt: string;
  note: string;
  checksum: string;
  floorCount: number;
  roomCount: number;
  wallCount: number;
  furnitureCount: number;
  validationErrors: number;
  validationWarnings: number;
}

export interface UnplacedOpeningWarning {
  floorId: string;
  roomName: string;
  connectsToRoom?: string;
  type: OpeningType;
  side: 'north' | 'south' | 'east' | 'west';
  width: number;
  reason: string;
  source: ProvenanceSource;
  confidence: number;
}

export interface CanonicalBuilding {
  id: string;
  revision?: number;
  revisionId?: string;
  revisionUpdatedAt?: string;
  revisionNote?: string;
  promptVersion?: string;
  analysisModel?: string;
  analysisThinkingLevel?: string;
  analysisFallbackUsed?: boolean;
  unplacedOpenings?: UnplacedOpeningWarning[];
  buildingType: string;
  architecturalStyle: string;
  units: UnitSystem;
  footprint: {
    width: number;
    depth: number;
  };
  plotDimensions: {
    width: number;
    depth: number;
  };
  floors: Floor[];
  exterior: ExteriorSettings;
  lighting: LightingSettings;
  cameras?: CameraPreset[];
  calibration: ScaleCalibration;
  renderQuality: RenderQualityPreset;
  validationConfirmedAt?: string;
}

export type UploadProcessingStatus =
  | 'uploading'
  | 'validating'
  | 'preparing'
  | 'analyzing'
  | 'extracting'
  | 'validating_geometry'
  | 'generating_3d'
  | 'completed'
  | 'failed';

export type AnalysisMode = 'fast' | 'balanced' | 'detailed';

export interface AnalysisTimings {
  preprocessMs: number;
  cacheLookupMs: number;
  geminiApiMs: number;
  firstByteMs?: number;
  parseMs: number;
  canonicalConvertMs: number;
  validateMs: number;
  persistMs: number;
  totalMs: number;
  modelUsed: string;
  thinkingLevel?: string;
  cacheHit: boolean;
  fallbackUsed?: boolean;
  responseChars?: number;
}

export interface AnalysisProgressEvent {
  type: 'progress' | 'heartbeat' | 'complete' | 'error';
  stage:
    | 'preprocessing'
    | 'checking_cache'
    | 'calling_gemini'
    | 'fallback_gemini'
    | 'parsing_response'
    | 'converting_canonical'
    | 'validating_geometry'
    | 'saving_model'
    | 'completed'
    | 'failed';
  message: string;
  elapsedMs: number;
  model?: string;
  thinkingLevel?: string;
  cacheHit?: boolean;
  fallbackUsed?: boolean;
  timings?: AnalysisTimings;
  error?: string;
  statusCode?: number;
  uploadId?: string;
  revisionId?: string;
  project?: Project;
  analysis?: unknown;
  validation?: ArchitecturalValidationReport;
}

export interface UploadedPlanAsset {
  id: string;
  projectId?: string;
  fileName: string;
  mimeType: string;
  dataUrl?: string;
  serverPath?: string;
  widthPx: number;
  heightPx: number;
  fileSizeBytes: number;
  assignedFloorIds: string[];
  floorRegionHint?: 'full' | 'left_ground_right_first' | 'top_ground_bottom_first';
  rotationDeg: number;
  brightness: number;
  contrast: number;
  pdfPage?: number;
  totalPdfPages?: number;
  processingStatus?: UploadProcessingStatus;
  processingError?: string;
  analyzedRevisionId?: string;
  promptVersion?: string;
  analysisModel?: string;
  analysisFallbackUsed?: boolean;
  uploadedAt: string;
}

export interface SceneVerificationIssue {
  id: string;
  severity: ValidationSeverity;
  category:
    | 'opening_cutout'
    | 'grounding'
    | 'stair_clearance'
    | 'opening_bounds'
    | 'mesh_integrity'
    | 'asset_load'
    | 'parity'
    | 'site_clearance'
    | 'scale_proportion';
  floorId?: string;
  entityId?: string;
  message: string;
}

export interface SceneVerificationReport {
  timestamp: string;
  durationMs: number;
  passed: boolean;
  errorCount: number;
  warningCount: number;
  metrics: {
    canonicalRooms: number;
    builtRoomSlabs: number;
    canonicalWalls: number;
    builtUniqueWalls: number;
    builtWallSegments: number;
    canonicalOpenings: number;
    builtOpenings: number;
    canonicalFurniture: number;
    builtFurniture: number;
  };
  issues: SceneVerificationIssue[];
}

export interface RenderCapture {
  id: string;
  label: string;
  engine?: RenderingEngineType;
  viewType: 'exterior' | 'interior' | 'aerial' | 'floor_plan';
  purpose?: RenderOutputPurpose;
  quality: RenderQualityPreset;
  lightingMood: LightingMood;
  cameraId?: string;
  cameraName?: string;
  floorId?: string;
  roomId?: string;
  revisionId?: string;
  format?: 'png' | 'jpeg';
  dataUrl: string;
  createdAt: string;
  resolution: string;
}

export type RenderJobStatus =
  | 'queued'
  | 'preparing'
  | 'rendering'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'unavailable';

export interface RenderJobRecord {
  id: string;
  projectId: string;
  revisionId: string;
  revisionNumber: number;
  label: string;
  engine: RenderingEngineType;
  purpose: RenderOutputPurpose;
  quality: CanonicalQualityTier;
  status: RenderJobStatus;
  floorId?: string;
  roomId?: string;
  cameraId?: string;
  cameraName?: string;
  lightingMood: LightingMood;
  resolution: string;
  samples?: number;
  outputFormat: 'png' | 'jpeg';
  outputUrl?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface VideoJobRecord {
  id: string;
  projectId: string;
  revisionId: string;
  provider: 'higgsfield';
  prompt: string;
  durationSec: number;
  aspectRatio: '16:9' | '9:16' | '1:1';
  status: 'disabled' | 'queued' | 'processing' | 'completed' | 'failed';
  outputUrl?: string;
  errorMessage?: string;
  createdAt: string;
}

export interface RendererHardwareProfile {
  gpuRenderer: string;
  isSoftwareGl: boolean;
  isLowPower: boolean;
  antialias: boolean;
  toneMapping: string;
  pixelRatio: number;
  shadowMapSize: number;
  activeTier: CanonicalQualityTier;
  environmentSource: 'room_pmrem' | 'custom_hdri';
}

export interface ProjectSummary {
  id: string;
  name: string;
  description: string;
  buildingType: string;
  floorCount: number;
  totalAreaSqm: number;
  revisionNumber?: number;
  revisionId?: string;
  status: 'draft' | 'analyzed' | 'needs_calibration' | 'reconstructed' | 'ready';
  thumbnailUrl?: string;
  lastModified: string;
  createdAt: string;
  isCalibrated: boolean;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  status: 'draft' | 'analyzed' | 'needs_calibration' | 'reconstructed' | 'ready';
  thumbnailUrl?: string;
  createdAt: string;
  lastModified: string;
  uploadedPlans: UploadedPlanAsset[];
  building: CanonicalBuilding;
  revisions?: BuildingRevisionRecord[];
  customMaterials: MaterialSpec[];
  renders: RenderCapture[];
  aiNotes?: string[];
  lastAiAnalyzedAt?: string;
}

export type StudioRoute =
  | 'dashboard'
  | 'projects'
  | 'upload'
  | 'ai_architect'
  | 'studio_3d'
  | 'interior'
  | 'exterior'
  | 'materials'
  | 'assets'
  | 'render'
  | 'export'
  | 'settings';
