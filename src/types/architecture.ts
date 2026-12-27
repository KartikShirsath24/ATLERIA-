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

export type RenderQualityPreset = 'realtime' | 'high' | 'ultra';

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
  height: number;
  connectedRooms: string[];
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
  style: 'dog_leg' | 'straight' | 'l_shaped';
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
  | 'study_desk';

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
  source: ProvenanceSource;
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

export interface CanonicalBuilding {
  id: string;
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
  calibration: ScaleCalibration;
  renderQuality: RenderQualityPreset;
}

export interface UploadedPlanAsset {
  id: string;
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
  uploadedAt: string;
}

export interface RenderCapture {
  id: string;
  label: string;
  viewType: 'exterior' | 'interior' | 'aerial' | 'floor_plan';
  quality: RenderQualityPreset;
  lightingMood: LightingMood;
  dataUrl: string;
  createdAt: string;
  resolution: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  description: string;
  buildingType: string;
  floorCount: number;
  totalAreaSqm: number;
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
