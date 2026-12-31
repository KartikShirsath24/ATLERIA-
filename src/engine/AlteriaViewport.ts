import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import {
  CameraPreset,
  CanonicalBuilding,
  CanonicalQualityTier,
  LightingMood,
  MaterialSpec,
  RendererHardwareProfile,
  RenderQualityPreset,
  SceneVerificationReport,
} from '../types/architecture';
import { computeBuildingChecksum, fovToFocalLengthMm, normalizeQualityTier } from '../utils/sceneRevision';
import {
  buildCanonicalBuildingScene,
  BuiltBuildingResult,
  disposeBuildingGroup,
  resolvePrimaryEntranceInfo,
} from './buildingBuilder';
import { verifyBuiltScene } from './sceneVerifier';

/**
 * Computes a three-quarter exterior camera direction facing the building's primary entrance
 * so hero views showcase the entrance, driveway, and gate instead of defaulting to a blank wall.
 */
export function computeHeroCameraDirection(building: CanonicalBuilding | null): { x: number; y: number; z: number } {
  if (!building) return { x: 0.68, y: 0.44, z: 0.88 };
  const ent = resolvePrimaryEntranceInfo(building);
  if (!ent.foundExplicit) return { x: 0.68, y: 0.44, z: 0.88 };
  // Rotate entrance outward normal ~32° laterally for architectural 3/4 depth
  const theta = 0.56;
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);
  const hx = ent.dirX * cosT - ent.dirZ * sinT;
  const hz = ent.dirX * sinT + ent.dirZ * cosT;
  return { x: hx, y: 0.46, z: hz };
}

export type CameraMode = 'orbit' | 'aerial' | 'first_person' | 'third_person' | 'free';

export interface SelectionPayload {
  kind: 'room' | 'wall' | 'opening' | 'furniture' | 'staircase';
  floorId: string;
  roomId?: string;
  wallId?: string;
  openingId?: string;
  furnitureId?: string;
  label?: string;
}

export interface ViewportOptions {
  visibleFloorIds?: string[];
  showRoof: boolean;
  showCeilings: boolean;
  showFurniture: boolean;
  showGrid: boolean;
  showAxes: boolean;
  showLabels: boolean;
  showDimensions: boolean;
  explodedAmount: number;
  cutaway: boolean;
  cameraMode: CameraMode;
  selectedId?: string | null;
  focusRoomBounds?: { centerX: number; centerZ: number; elevation: number; width: number; depth: number } | null;
}

function detectSoftwareGl(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

function detectLowPowerDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const narrow = window.innerWidth < 768;
  const lowCores = (navigator.hardwareConcurrency ?? 4) <= 4;
  return coarse || narrow || lowCores;
}

export class AlteriaViewport {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private bgColor = new THREE.Color('#131720');
  private fogObj = new THREE.Fog('#131720', 38, 100);
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private pmremGenerator: THREE.PMREMGenerator;
  private envRenderTarget: THREE.WebGLRenderTarget | null = null;
  private keyLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private rimLight: THREE.DirectionalLight;
  private interiorLights: THREE.PointLight[] = [];
  private gridHelper: THREE.GridHelper;
  private axesHelper: THREE.AxesHelper;
  private buildingResult: BuiltBuildingResult | null = null;
  private cutPlane: THREE.Plane;
  private maxAnisotropy: number;
  private isSoftwareGl: boolean;
  private isLowPower: boolean;
  private rafId = 0;
  private timeoutId = 0;
  private renderBusy = false;
  private renderDirty = false;
  private disposed = false;
  private resizeObserver: ResizeObserver;
  private onSelectCallback?: (payload: SelectionPayload | null) => void;
  private onSceneVerifiedCallback?: (report: SceneVerificationReport) => void;
  private lastSceneVerification: SceneVerificationReport | null = null;
  private gltfLoadErrors: string[] = [];
  private lastVerifiedBuilding: CanonicalBuilding | null = null;
  private keysHeld = new Set<string>();
  private cameraMode: CameraMode = 'orbit';
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private pointerDownPos = { x: 0, y: 0 };

  // Pre-allocated temp vectors for zero-GC movement loop
  private tmpForward = new THREE.Vector3();
  private tmpRight = new THREE.Vector3();
  private tmpDelta = new THREE.Vector3();
  private tmpUp = new THREE.Vector3(0, 1, 0);

  // Smart diff keys to avoid rebuilding 3D geometry on slider/toggle/selection changes
  private lastGeometryKey = '';
  private lastBuildingId = '';
  private lastFocusKey = '';
  private lastSunKey = '';
  private lastQuality: CanonicalQualityTier | '' = '';
  private lastPixelRatio = 0;
  private gpuRendererName = 'WebGL Hardware';
  private environmentSource: 'room_pmrem' | 'custom_hdri' = 'room_pmrem';

  // Smooth camera transition targets
  private transitionGoal: { pos: THREE.Vector3; target: THREE.Vector3; fov?: number } | null = null;
  private lastTickTime = performance.now();

  constructor(
    container: HTMLElement,
    onSelect?: (payload: SelectionPayload | null) => void,
    onSceneVerified?: (report: SceneVerificationReport) => void,
  ) {
    this.container = container;
    this.onSelectCallback = onSelect;
    this.onSceneVerifiedCallback = onSceneVerified;
    this.isSoftwareGl = detectSoftwareGl();
    this.isLowPower = detectLowPowerDevice();

    this.renderer = new THREE.WebGLRenderer({
      antialias: !this.isSoftwareGl,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
      stencil: false,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    const initDpr = this.isSoftwareGl ? 1 : this.isLowPower ? Math.min(window.devicePixelRatio || 1, 1.25) : Math.min(window.devicePixelRatio || 1, 1.5);
    this.renderer.setPixelRatio(initDpr);
    this.lastPixelRatio = initDpr;

    this.renderer.shadowMap.enabled = !this.isSoftwareGl;
    this.renderer.shadowMap.type = this.isLowPower ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true;
    this.renderer.localClippingEnabled = true;

    const w = Math.max(container.clientWidth, 320);
    const h = Math.max(container.clientHeight, 240);
    this.renderer.setSize(w, h);
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.renderer.domElement.style.touchAction = 'none';
    this.renderer.domElement.dataset.testid = 'alteria-webgl-canvas';
    container.appendChild(this.renderer.domElement);

    const hwAniso = this.renderer.capabilities.getMaxAnisotropy();
    this.maxAnisotropy = this.isLowPower ? Math.min(2, hwAniso) : Math.min(4, hwAniso);
    try {
      const gl = this.renderer.getContext();
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      this.gpuRendererName = String(
        gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || 'WebGL Renderer',
      );
    } catch {
      this.gpuRendererName = this.isSoftwareGl ? 'Software WebGL' : 'Hardware WebGL';
    }

    this.scene = new THREE.Scene();
    this.scene.background = this.bgColor;
    this.scene.fog = this.fogObj;

    this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    this.envRenderTarget = this.pmremGenerator.fromScene(new RoomEnvironment(), 0.04);
    this.scene.environment = this.envRenderTarget.texture;

    this.camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 220);
    this.camera.position.set(21.5, 10.6, 26.8);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = !this.isSoftwareGl;
    this.controls.dampingFactor = 0.09;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.controls.minDistance = 1.8;
    this.controls.maxDistance = 68;
    this.controls.target.set(0, 2.2, 0);
    this.controls.update();

    this.controls.addEventListener('start', () => {
      this.transitionGoal = null;
    });
    this.controls.addEventListener('change', () => {
      this.requestRender();
    });

    // Warm/cool 3-point architectural lighting rig
    this.hemiLight = new THREE.HemisphereLight('#c0d6f5', '#3d342b', 0.72);
    this.scene.add(this.hemiLight);

    this.keyLight = new THREE.DirectionalLight('#ffecd0', 2.05);
    this.keyLight.position.set(18, 22, 16);
    this.keyLight.castShadow = !this.isSoftwareGl;
    const shadowRes = this.isLowPower ? 512 : 1024;
    this.keyLight.shadow.mapSize.set(shadowRes, shadowRes);
    this.keyLight.shadow.camera.near = 2;
    this.keyLight.shadow.camera.far = 70;
    this.keyLight.shadow.camera.left = -20;
    this.keyLight.shadow.camera.right = 20;
    this.keyLight.shadow.camera.top = 20;
    this.keyLight.shadow.camera.bottom = -20;
    this.keyLight.shadow.bias = -0.0005;
    this.keyLight.shadow.normalBias = 0.025;
    this.scene.add(this.keyLight);
    this.scene.add(this.keyLight.target);

    this.rimLight = new THREE.DirectionalLight('#9ab8e8', 0.85);
    this.rimLight.position.set(-16, 12, -14);
    this.scene.add(this.rimLight);

    // Subtle architectural floor interior warm lights (max 3 unshadowed, repositioned dynamically per building)
    const pt1 = new THREE.PointLight('#ffdba1', 8, 16, 1.8);
    pt1.position.set(0, 2.5, 0);
    const pt2 = new THREE.PointLight('#ffdfaa', 8, 16, 1.8);
    pt2.position.set(0, 5.5, 0);
    const pt3 = new THREE.PointLight('#ffdfa6', 6, 12, 1.8);
    pt3.position.set(0, 2.5, 2);
    this.interiorLights.push(pt1, pt2, pt3);
    this.scene.add(pt1, pt2, pt3);

    this.gridHelper = new THREE.GridHelper(64, 64, '#5a687d', '#3e4857');
    this.gridHelper.position.set(0, -0.28, 0);
    const gridMat = this.gridHelper.material as THREE.LineBasicMaterial | THREE.LineBasicMaterial[];
    const tuneGridMat = (m: THREE.Material) => {
      m.transparent = true;
      m.opacity = 0.22;
      m.depthWrite = false;
    };
    if (Array.isArray(gridMat)) gridMat.forEach(tuneGridMat);
    else tuneGridMat(gridMat);
    this.scene.add(this.gridHelper);

    this.axesHelper = new THREE.AxesHelper(6);
    this.axesHelper.position.set(0, -0.25, 0);
    this.axesHelper.visible = false;
    this.scene.add(this.axesHelper);

    this.cutPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 4.6);

    // Event bindings
    this.renderer.domElement.addEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.addEventListener('pointerup', this.handlePointerUp);
    this.renderer.domElement.addEventListener('webglcontextlost', this.handleContextLost);
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);

    this.requestRender();
  }

  private handleContextLost = (e: Event) => {
    e.preventDefault();
  };

  private handleResize(): void {
    if (this.disposed) return;
    const w = Math.max(this.container.clientWidth, 120);
    const h = Math.max(this.container.clientHeight, 120);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.requestRender();
  }

  private handlePointerDown = (e: PointerEvent) => {
    this.pointerDownPos = { x: e.clientX, y: e.clientY };
  };

  private handlePointerUp = (e: PointerEvent) => {
    if (!this.onSelectCallback || !this.buildingResult) return;
    const dist = Math.hypot(e.clientX - this.pointerDownPos.x, e.clientY - this.pointerDownPos.y);
    if (dist > 6) return; // Drag orbit, not a selection click

    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects(this.buildingResult.interactables, true);
    if (hits.length === 0) {
      this.onSelectCallback(null);
      return;
    }

    let obj: THREE.Object3D | null = hits[0].object;
    while (obj && !obj.userData?.kind) {
      obj = obj.parent;
    }
    if (obj && obj.userData?.kind) {
      this.onSelectCallback(obj.userData as SelectionPayload);
    }
  };

  private handleKeyDown = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) {
      return;
    }
    const key = e.key.toLowerCase();
    if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'q', 'e'].includes(key)) {
      this.keysHeld.add(key);
      if (this.cameraMode === 'first_person' || this.cameraMode === 'free') {
        this.requestRender();
      }
    }
  };

  private handleKeyUp = (e: KeyboardEvent) => {
    this.keysHeld.delete(e.key.toLowerCase());
  };

  private applyMovement(dt: number): boolean {
    if ((this.cameraMode !== 'first_person' && this.cameraMode !== 'free') || this.keysHeld.size === 0) {
      return false;
    }
    const speed = 6.5 * dt;
    this.camera.getWorldDirection(this.tmpForward);
    if (this.cameraMode === 'first_person') {
      this.tmpForward.y = 0;
    }
    this.tmpForward.normalize();
    this.tmpRight.crossVectors(this.tmpForward, this.tmpUp).normalize();
    this.tmpDelta.set(0, 0, 0);

    if (this.keysHeld.has('w') || this.keysHeld.has('arrowup')) this.tmpDelta.addScaledVector(this.tmpForward, speed);
    if (this.keysHeld.has('s') || this.keysHeld.has('arrowdown')) this.tmpDelta.addScaledVector(this.tmpForward, -speed);
    if (this.keysHeld.has('d') || this.keysHeld.has('arrowright')) this.tmpDelta.addScaledVector(this.tmpRight, speed);
    if (this.keysHeld.has('a') || this.keysHeld.has('arrowleft')) this.tmpDelta.addScaledVector(this.tmpRight, -speed);
    if (this.cameraMode === 'free') {
      if (this.keysHeld.has('e')) this.tmpDelta.y += speed;
      if (this.keysHeld.has('q')) this.tmpDelta.y -= speed;
    }

    this.camera.position.add(this.tmpDelta);
    this.controls.target.add(this.tmpDelta);
    return true;
  }

  private afterDraw(cb: () => void): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    if (!gl || !gl.fenceSync) {
      this.timeoutId = window.setTimeout(cb, 80);
      return;
    }
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const poll = () => {
      if (this.disposed) {
        if (sync) gl.deleteSync(sync);
        return;
      }
      const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
      if (state === gl.UNSIGNALED) {
        this.timeoutId = window.setTimeout(poll, 5);
      } else {
        if (sync) gl.deleteSync(sync);
        this.timeoutId = window.setTimeout(cb, 80);
      }
    };
    this.timeoutId = window.setTimeout(poll, 5);
  }

  public requestRender(): void {
    if (this.disposed) return;
    if (this.renderBusy) {
      this.renderDirty = true;
      return;
    }
    this.renderBusy = true;
    this.rafId = requestAnimationFrame(() => {
      if (this.disposed) return;
      this.renderDirty = false;
      const now = performance.now();
      const dt = Math.min(0.08, (now - this.lastTickTime) / 1000);
      this.lastTickTime = now;

      let keepAnimating = this.applyMovement(dt);

      if (this.transitionGoal) {
        const k = this.isSoftwareGl ? 1 : 1 - Math.exp(-8 * dt);
        this.camera.position.lerp(this.transitionGoal.pos, k);
        this.controls.target.lerp(this.transitionGoal.target, k);
        if (this.transitionGoal.fov && Math.abs(this.camera.fov - this.transitionGoal.fov) > 0.05) {
          this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, this.transitionGoal.fov, k);
          this.camera.updateProjectionMatrix();
        }
        if (
          this.camera.position.distanceTo(this.transitionGoal.pos) < 0.08 &&
          this.controls.target.distanceTo(this.transitionGoal.target) < 0.08 &&
          (!this.transitionGoal.fov || Math.abs(this.camera.fov - this.transitionGoal.fov) < 0.15)
        ) {
          this.camera.position.copy(this.transitionGoal.pos);
          this.controls.target.copy(this.transitionGoal.target);
          if (this.transitionGoal.fov) {
            this.camera.fov = this.transitionGoal.fov;
            this.camera.updateProjectionMatrix();
          }
          this.transitionGoal = null;
        } else {
          keepAnimating = true;
        }
      }

      this.controls.update();
      this.renderer.render(this.scene, this.camera);

      const done = () => {
        this.renderBusy = false;
        if (this.renderDirty || keepAnimating) {
          this.requestRender();
        }
      };

      if (this.isSoftwareGl) {
        this.afterDraw(done);
      } else {
        done();
      }
    });
  }

  public updateLighting(
    mood: LightingMood,
    sunAzimuthDeg: number,
    sunElevationDeg: number,
    sunIntensity: number,
    ambientIntensity: number,
    exposure: number,
    interiorWarmth: number,
    quality: RenderQualityPreset,
  ): void {
    const az = THREE.MathUtils.degToRad(sunAzimuthDeg);
    const el = THREE.MathUtils.degToRad(Math.max(6, Math.min(85, sunElevationDeg)));
    const center = this.buildingResult?.center ?? new THREE.Vector3(0, 2.2, 0);
    const size = this.buildingResult?.size ?? new THREE.Vector3(12, 6, 12);
    const radius = Math.max(12, Math.hypot(size.x, size.y, size.z) * 0.72);
    const dist = Math.max(26, radius * 2.1);

    this.keyLight.target.position.copy(center);
    this.keyLight.target.updateMatrixWorld();
    this.keyLight.position.set(
      center.x + Math.cos(el) * Math.sin(az) * dist,
      center.y + Math.sin(el) * dist,
      center.z + Math.cos(el) * Math.cos(az) * dist,
    );
    const halfFrustum = Math.max(14, radius * 1.15);
    const sc = this.keyLight.shadow.camera;
    if (Math.abs(sc.right - halfFrustum) > 0.5) {
      sc.left = -halfFrustum;
      sc.right = halfFrustum;
      sc.top = halfFrustum;
      sc.bottom = -halfFrustum;
      sc.near = Math.max(1, dist - halfFrustum * 2.2);
      sc.far = dist + halfFrustum * 2.6;
      sc.updateProjectionMatrix();
    }

    const sunKey = `${sunAzimuthDeg.toFixed(1)}|${sunElevationDeg.toFixed(1)}|${quality}`;
    if (sunKey !== this.lastSunKey) {
      this.lastSunKey = sunKey;
      this.renderer.shadowMap.needsUpdate = true;
    }

    const moodConfig: Record<
      LightingMood,
      { bg: string; fogNear: number; fogFar: number; sun: string; sky: string; ground: string; keyMult: number; ambMult: number; rimMult: number; intMult: number }
    > = {
      daylight: { bg: '#6d8eb2', fogNear: 52, fogFar: 165, sun: '#fff4de', sky: '#dce9f9', ground: '#595043', keyMult: 1.32, ambMult: 0.92, rimMult: 0.72, intMult: 0.35 },
      golden_hour: { bg: '#42536b', fogNear: 48, fogFar: 150, sun: '#ffd08f', sky: '#b5cae8', ground: '#523e2e', keyMult: 1.35, ambMult: 0.88, rimMult: 0.65, intMult: 0.95 },
      twilight: { bg: '#161c2c', sun: '#e09b6c', fogNear: 42, fogFar: 120, sky: '#6076a8', ground: '#2d2824', keyMult: 0.62, ambMult: 0.95, rimMult: 0.55, intMult: 1.85 },
      night: { bg: '#090d14', fogNear: 38, fogFar: 105, sun: '#7893bf', sky: '#1e2b45', ground: '#151412', keyMult: 0.34, ambMult: 0.9, rimMult: 0.4, intMult: 2.6 },
      studio: { bg: '#252c38', fogNear: 50, fogFar: 150, sun: '#ffffff', sky: '#e0e7f0', ground: '#373c47', keyMult: 1.08, ambMult: 0.96, rimMult: 0.82, intMult: 0.68 },
    };

    const cfg = moodConfig[mood];
    this.bgColor.set(cfg.bg);
    this.fogObj.color.set(cfg.bg);
    this.fogObj.near = cfg.fogNear;
    this.fogObj.far = cfg.fogFar;
    this.keyLight.color.set(cfg.sun);
    this.keyLight.intensity = sunIntensity * cfg.keyMult;
    this.hemiLight.color.set(cfg.sky);
    this.hemiLight.groundColor.set(cfg.ground);
    this.hemiLight.intensity = ambientIntensity * cfg.ambMult;
    this.rimLight.intensity = 0.85 * cfg.rimMult;
    const cutFactor = this.renderer.clippingPlanes.length > 0 ? 0.45 : 1.0;
    this.interiorLights.forEach((l, i) => {
      const base = i === 2 ? 6 : 8;
      l.intensity = base * interiorWarmth * cfg.intMult * cutFactor;
    });

    this.renderer.toneMappingExposure = exposure;

    const tier = normalizeQualityTier(quality);
    if (tier !== this.lastQuality) {
      this.lastQuality = tier;
      const dpr = window.devicePixelRatio || 1;
      const pixelRatioCap = this.isSoftwareGl
        ? 1
        : tier === 'draft'
          ? 1
          : tier === 'preview'
            ? this.isLowPower
              ? Math.min(dpr, 1.5)
              : Math.min(dpr, 2)
            : this.isLowPower
              ? Math.min(dpr, 1.25)
              : Math.min(dpr, 1.5);
      if (pixelRatioCap !== this.lastPixelRatio) {
        this.lastPixelRatio = pixelRatioCap;
        this.renderer.setPixelRatio(pixelRatioCap);
      }
      if (!this.isSoftwareGl) {
        const mapSize =
          tier === 'draft'
            ? 512
            : tier === 'preview'
              ? this.isLowPower
                ? 1024
                : 2048
              : this.isLowPower
                ? 512
                : 1024;
        if (this.keyLight.shadow.mapSize.x !== mapSize) {
          this.keyLight.shadow.mapSize.set(mapSize, mapSize);
          this.keyLight.shadow.map?.dispose();
          this.keyLight.shadow.map = null;
          this.renderer.shadowMap.needsUpdate = true;
        }
        this.renderer.shadowMap.type = tier === 'draft' ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
      }
      this.scene.environmentIntensity = tier === 'draft' ? 0.72 : tier === 'preview' ? 1.15 : 0.95;
    }

    this.requestRender();
  }

  public setBuilding(
    building: CanonicalBuilding,
    customMaterials: MaterialSpec[],
    options: ViewportOptions,
  ): void {
    // Lightweight checksum geoKey avoids expensive full JSON.stringify(building.floors)
    const checksum = computeBuildingChecksum(building);
    const matsSig = customMaterials
      .map((m) => `${m.id}:${m.baseColor}:${m.roughness}:${m.metalness}:${m.opacity}`)
      .join('|');
    const ext = building.exterior;
    const extSig = `${ext.style}|${ext.facadeMaterialId}|${ext.accentCladdingMaterialId}|${ext.plinthMaterialId}|${ext.roofStyle}|${ext.windowStyle}|${ext.railingStyle}|${ext.showLandscaping}|${ext.treeDensity}|${ext.showBoundaryWall}|${ext.showDriveway}|${ext.showOutdoorLighting}|${ext.showLouvers}`;
    const geoKey = [
      building.id,
      building.revisionId ?? '',
      checksum,
      extSig,
      matsSig,
      options.showCeilings && !options.cutaway ? 1 : 0,
      options.showFurniture ? 1 : 0,
      options.showLabels ? 1 : 0,
      options.showDimensions ? 1 : 0,
      options.selectedId ?? '',
    ].join('#');

    const buildingChanged = building.id !== this.lastBuildingId;

    if (geoKey !== this.lastGeometryKey || !this.buildingResult || buildingChanged) {
      this.lastGeometryKey = geoKey;
      this.gltfLoadErrors = [];
      if (this.buildingResult) {
        this.scene.remove(this.buildingResult.root);
        disposeBuildingGroup(this.buildingResult.root);
        this.buildingResult = null;
      }

      const built = buildCanonicalBuildingScene(building, customMaterials, {
        visibleFloorIds: options.visibleFloorIds,
        showRoof: options.showRoof && !options.cutaway,
        showCeilings: options.showCeilings && !options.cutaway,
        showFurniture: options.showFurniture,
        showLabels: options.showLabels,
        showDimensions: options.showDimensions,
        explodedAmount: options.explodedAmount,
        selectedId: options.selectedId,
        maxAnisotropy: this.maxAnisotropy,
        isSoftwareGl: this.isSoftwareGl,
        onAsyncAssetReady: () => {
          this.renderer.shadowMap.needsUpdate = true;
          this.requestRender();
        },
        onAssetError: (url) => {
          if (!this.gltfLoadErrors.includes(url)) {
            this.gltfLoadErrors.push(url);
            if (this.buildingResult && this.lastVerifiedBuilding) {
              this.lastSceneVerification = verifyBuiltScene(
                this.lastVerifiedBuilding,
                this.buildingResult,
                this.gltfLoadErrors,
              );
              this.onSceneVerifiedCallback?.(this.lastSceneVerification);
            }
          }
        },
      });

      built.root.userData = {
        ...built.root.userData,
        buildingId: building.id,
        revisionId: building.revisionId ?? 'rev-1',
        revision: building.revision ?? 1,
        schemaVersion: '2.0',
      };
      this.buildingResult = built;
      this.lastVerifiedBuilding = building;
      this.scene.add(built.root);
      this.gridHelper.position.set(built.center.x, -0.28, built.center.z);
      this.axesHelper.position.set(
        built.center.x - built.size.x * 0.55,
        -0.25,
        built.center.z - built.size.z * 0.55,
      );

      // Anchor interior point lights dynamically inside largest rooms on ground & upper floors
      const roomCenter = (r: CanonicalBuilding['floors'][number]['rooms'][number]): { x: number; z: number } => {
        const xs = r.boundary.map((p) => p.x);
        const zs = r.boundary.map((p) => p.z);
        return {
          x: (Math.min(...xs) + Math.max(...xs)) * 0.5,
          z: (Math.min(...zs) + Math.max(...zs)) * 0.5,
        };
      };
      const gf = building.floors[0];
      const uf = building.floors[1];
      if (gf && this.interiorLights[0]) {
        const mainRoom = [...gf.rooms].sort((a, b) => b.area - a.area)[0];
        const pt = mainRoom ? roomCenter(mainRoom) : { x: built.center.x, z: built.center.z };
        this.interiorLights[0].position.set(pt.x, gf.elevation + Math.min(2.6, gf.height * 0.8), pt.z);
        this.interiorLights[0].distance = Math.max(14, Math.max(built.size.x, built.size.z) * 1.15);
      }
      if (this.interiorLights[1]) {
        if (uf && uf.rooms.length > 0) {
          const upperMain = [...uf.rooms].sort((a, b) => b.area - a.area)[0];
          const pt = roomCenter(upperMain);
          this.interiorLights[1].position.set(pt.x, uf.elevation + Math.min(2.6, uf.height * 0.8), pt.z);
          this.interiorLights[1].visible = true;
        } else if (gf) {
          const secondRoom = [...gf.rooms].sort((a, b) => b.area - a.area)[1];
          const pt = secondRoom ? roomCenter(secondRoom) : { x: built.center.x + 2, z: built.center.z };
          this.interiorLights[1].position.set(pt.x, gf.elevation + Math.min(2.5, gf.height * 0.78), pt.z);
          this.interiorLights[1].visible = Boolean(secondRoom);
        }
      }
      if (this.interiorLights[2]) {
        this.interiorLights[2].position.set(built.center.x, 2.4, built.center.z + built.size.z * 0.48);
      }

      // Run lightweight post-build geometry verification once per rebuild
      this.lastSceneVerification = verifyBuiltScene(
        building,
        built,
        this.gltfLoadErrors,
      );
      this.onSceneVerifiedCallback?.(this.lastSceneVerification);

      this.renderer.shadowMap.needsUpdate = true;

      if (buildingChanged) {
        this.lastBuildingId = building.id;
        this.lastFocusKey = '';
        if (!options.focusRoomBounds) {
          this.setCameraPreset('hero');
        }
      }
    }

    // Fast in-place visibility, explode, cutaway, grid, axes updates (zero rebuild!)
    const result = this.buildingResult;
    if (result) {
      let needsShadowRefresh = false;
      result.floorGroups.forEach((fg, floorId) => {
        const nextVis = !options.visibleFloorIds || options.visibleFloorIds.includes(floorId);
        if (fg.visible !== nextVis) {
          fg.visible = nextVis;
          needsShadowRefresh = true;
        }
        const baseY = (fg.userData.baseElevation as number) ?? 0;
        const floorIdx = (fg.userData.floorIdx as number) ?? 0;
        const nextY = baseY + floorIdx * options.explodedAmount * 2.8;
        if (Math.abs(fg.position.y - nextY) > 1e-4) {
          fg.position.y = nextY;
          needsShadowRefresh = true;
        }
      });

      const showRoofNow =
        options.showRoof &&
        !options.cutaway &&
        (!options.visibleFloorIds || options.visibleFloorIds.length === building.floors.length);
      if (result.roofGroup.visible !== showRoofNow) {
        result.roofGroup.visible = showRoofNow;
        needsShadowRefresh = true;
      }
      const roofBaseY = (result.roofGroup.userData.baseElevation as number) ?? 6.4;
      const roofNextY = roofBaseY + building.floors.length * options.explodedAmount * 2.8;
      if (Math.abs(result.roofGroup.position.y - roofNextY) > 1e-4) {
        result.roofGroup.position.y = roofNextY;
        needsShadowRefresh = true;
      }

      const prevCut = this.renderer.clippingPlanes.length > 0;
      if (prevCut !== options.cutaway) {
        this.renderer.clippingPlanes = options.cutaway ? [this.cutPlane] : [];
        needsShadowRefresh = true;
      }
      // Hide outdoor trees while cutaway is active so clipping plane never slices hollow canopies
      result.root.traverse((obj) => {
        if (obj.userData?.kind === 'tree') {
          const nextTreeVis = !options.cutaway;
          if (obj.visible !== nextTreeVis) {
            obj.visible = nextTreeVis;
            needsShadowRefresh = true;
          }
        }
      });
      const visibleFloors = options.visibleFloorIds
        ? building.floors.filter((f) => options.visibleFloorIds!.includes(f.id))
        : building.floors;
      const topVisibleFloor = visibleFloors.reduce(
        (acc, f) => (!acc || f.elevation > acc.elevation ? f : acc),
        null as CanonicalBuilding['floors'][number] | null,
      );
      const cutY =
        (topVisibleFloor?.elevation ?? 0) +
        (options.focusRoomBounds ? 1.85 : 1.65) +
        Math.max(0, (visibleFloors.length - 1)) * options.explodedAmount * 2.8;
      if (Math.abs(this.cutPlane.constant - cutY) > 1e-4) {
        this.cutPlane.constant = cutY;
        if (options.cutaway) needsShadowRefresh = true;
      }

      // Sync solid architectural section caps with active cutaway plane.
      // Only segments whose vertical span [bottomY, topY] strictly straddles localCutY show a cap,
      // keeping doorways, archways, and windows physically open with zero cap clutter.
      result.floorGroups.forEach((fg) => {
        const localCutY = cutY - fg.position.y;
        fg.traverse((obj) => {
          if (obj.userData?.kind === 'overhead_cabinets') {
            const showOverhead = !options.cutaway;
            if (obj.visible !== showOverhead) obj.visible = showOverhead;
            return;
          }
          if (obj.userData?.kind !== 'cutaway_cap') return;
          const bY = Number(obj.userData.bottomY ?? 0);
          const tY = Number(obj.userData.topY ?? 0);
          const shouldShow =
            options.cutaway && fg.visible && localCutY > bY + 0.03 && localCutY < tY - 0.03;
          if (obj.visible !== shouldShow) {
            obj.visible = shouldShow;
          }
          if (shouldShow) {
            obj.position.y = localCutY - 0.0018;
          }
        });
      });

      if (needsShadowRefresh) {
        this.renderer.shadowMap.needsUpdate = true;
      }
    }

    this.gridHelper.visible = options.showGrid;
    this.axesHelper.visible = options.showAxes;

    this.updateLighting(
      building.lighting.mood,
      building.lighting.sunAzimuth,
      building.lighting.sunElevation,
      building.lighting.sunIntensity,
      building.lighting.ambientIntensity,
      building.lighting.exposure,
      building.lighting.interiorWarmth,
      building.renderQuality,
    );

    if (options.focusRoomBounds) {
      const fb = options.focusRoomBounds;
      const focusKey = `${fb.centerX.toFixed(2)}|${fb.centerZ.toFixed(2)}|${fb.elevation.toFixed(2)}|${fb.width.toFixed(2)}|${fb.depth.toFixed(2)}`;
      if (focusKey !== this.lastFocusKey) {
        this.lastFocusKey = focusKey;
        const dist = Math.max(fb.width, fb.depth);
        this.setCameraTarget(
          new THREE.Vector3(fb.centerX + dist * 0.62, fb.elevation + dist * 0.96, fb.centerZ + dist * 0.8),
          new THREE.Vector3(fb.centerX + 0.35, fb.elevation + 0.55, fb.centerZ),
        );
      }
    } else {
      this.lastFocusKey = '';
    }

    this.cameraMode = options.cameraMode;
    this.requestRender();
  }

  private computeFitDistance(
    dir: THREE.Vector3,
    halfX: number,
    halfY: number,
    halfZ: number,
    margin = 1.18,
  ): number {
    const viewDir = dir.clone().normalize();
    const worldUp = Math.abs(viewDir.y) > 0.96 ? new THREE.Vector3(0, 0, -1) : new THREE.Vector3(0, 1, 0);
    const right = new THREE.Vector3().crossVectors(worldUp, viewDir).normalize();
    const camUp = new THREE.Vector3().crossVectors(viewDir, right).normalize();

    const projW = Math.abs(right.x) * halfX + Math.abs(right.y) * halfY + Math.abs(right.z) * halfZ;
    const projH = Math.abs(camUp.x) * halfX + Math.abs(camUp.y) * halfY + Math.abs(camUp.z) * halfZ;
    const projD = Math.abs(viewDir.x) * halfX + Math.abs(viewDir.y) * halfY + Math.abs(viewDir.z) * halfZ;

    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const tanHalfV = Math.max(0.1, Math.tan(vFov * 0.5));
    const aspect = Math.max(0.5, this.camera.aspect || 16 / 9);
    const tanHalfH = tanHalfV * aspect;

    return Math.max(projH / tanHalfV, projW / tanHalfH) * margin + projD;
  }

  public setCameraPreset(preset: CameraMode | 'hero' | 'rear' | 'top' | 'side'): void {
    const c = this.buildingResult?.center ?? new THREE.Vector3(0, 2.2, 0);
    const sx = this.buildingResult?.size.x ?? 11;
    const sy = this.buildingResult?.size.y ?? 6;
    const sz = this.buildingResult?.size.z ?? 12;
    // Include roof parapet/overhang margin so top corners never clip on wide or tall plans
    const halfX = sx * 0.5 + 1.1;
    const halfY = sy * 0.5 + 0.95;
    const halfZ = sz * 0.5 + 1.1;
    const target = new THREE.Vector3(c.x, c.y, c.z);

    const heroDirRaw = computeHeroCameraDirection(this.lastVerifiedBuilding);
    if (preset === 'orbit' || preset === 'hero') {
      this.cameraMode = 'orbit';
      const dir = new THREE.Vector3(heroDirRaw.x, heroDirRaw.y, heroDirRaw.z).normalize();
      const dist = this.computeFitDistance(dir, halfX, halfY, halfZ, 1.18);
      this.controls.maxDistance = Math.max(68, dist * 2.4);
      this.setCameraTarget(target.clone().addScaledVector(dir, dist), target);
    } else if (preset === 'aerial' || preset === 'top') {
      this.cameraMode = 'aerial';
      const dir = new THREE.Vector3(0.06, 0.985, 0.16).normalize();
      const dist = this.computeFitDistance(dir, halfX + 0.6, halfY, halfZ + 0.6, 1.16);
      this.controls.maxDistance = Math.max(68, dist * 2.4);
      this.setCameraTarget(new THREE.Vector3(c.x, 0.6, c.z).addScaledVector(dir, dist), new THREE.Vector3(c.x, 0.6, c.z));
    } else if (preset === 'first_person') {
      this.cameraMode = 'first_person';
      this.setCameraTarget(
        new THREE.Vector3(c.x - 0.8, 1.65, c.z + 2.8),
        new THREE.Vector3(c.x + 0.6, 1.55, c.z - 2.0),
      );
    } else if (preset === 'third_person') {
      this.cameraMode = 'third_person';
      const dir = new THREE.Vector3(-heroDirRaw.x, 0.34, heroDirRaw.z).normalize();
      const dist = this.computeFitDistance(dir, halfX, halfY, halfZ, 1.12);
      this.setCameraTarget(target.clone().addScaledVector(dir, dist), new THREE.Vector3(c.x, 1.5, c.z));
    } else if (preset === 'free') {
      this.cameraMode = 'free';
      const dir = new THREE.Vector3(heroDirRaw.x * 0.9, 0.42, heroDirRaw.z * 0.9).normalize();
      const dist = this.computeFitDistance(dir, halfX, halfY, halfZ, 1.15);
      this.setCameraTarget(target.clone().addScaledVector(dir, dist), target);
    } else if (preset === 'rear') {
      const dir = new THREE.Vector3(-heroDirRaw.x, 0.44, -heroDirRaw.z).normalize();
      const dist = this.computeFitDistance(dir, halfX, halfY, halfZ, 1.18);
      this.controls.maxDistance = Math.max(68, dist * 2.4);
      this.setCameraTarget(target.clone().addScaledVector(dir, dist), target);
    } else if (preset === 'side') {
      const dir = new THREE.Vector3(-heroDirRaw.z, 0.28, heroDirRaw.x).normalize();
      const dist = this.computeFitDistance(dir, halfX, halfY, halfZ, 1.2);
      this.controls.maxDistance = Math.max(68, dist * 2.4);
      this.setCameraTarget(target.clone().addScaledVector(dir, dist), target);
    }
  }

  public applyCameraPreset(cam: CameraPreset): void {
    this.setCameraTarget(
      new THREE.Vector3(cam.position.x, cam.position.y, cam.position.z),
      new THREE.Vector3(cam.target.x, cam.target.y, cam.target.z),
      cam.fov,
    );
  }

  public getCurrentCameraState(): { position: { x: number; y: number; z: number }; target: { x: number; y: number; z: number }; fov: number; focalLengthMm: number } {
    const r = (v: number) => Number(v.toFixed(2));
    return {
      position: { x: r(this.camera.position.x), y: r(this.camera.position.y), z: r(this.camera.position.z) },
      target: { x: r(this.controls.target.x), y: r(this.controls.target.y), z: r(this.controls.target.z) },
      fov: Number(this.camera.fov.toFixed(1)),
      focalLengthMm: fovToFocalLengthMm(this.camera.fov),
    };
  }

  public getHardwareProfile(): RendererHardwareProfile {
    return {
      gpuRenderer: this.gpuRendererName,
      isSoftwareGl: this.isSoftwareGl,
      isLowPower: this.isLowPower,
      antialias: !this.isSoftwareGl,
      toneMapping: 'ACESFilmicToneMapping',
      pixelRatio: this.lastPixelRatio || this.renderer.getPixelRatio(),
      shadowMapSize: this.isSoftwareGl ? 0 : this.keyLight.shadow.mapSize.x,
      activeTier: this.lastQuality || 'high',
      environmentSource: this.environmentSource,
    };
  }

  public getSceneVerification(): SceneVerificationReport | null {
    return this.lastSceneVerification;
  }

  private setCameraTarget(pos: THREE.Vector3, target: THREE.Vector3, fov?: number): void {
    if (this.isSoftwareGl) {
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      if (fov && Math.abs(this.camera.fov - fov) > 0.05) {
        this.camera.fov = fov;
        this.camera.updateProjectionMatrix();
      }
      this.controls.update();
      this.requestRender();
      return;
    }
    this.transitionGoal = { pos, target, fov };
    this.requestRender();
  }

  public async loadCustomHdri(file: File): Promise<void> {
    const url = URL.createObjectURL(file);
    try {
      const loader = new RGBELoader();
      const hdrTex = await loader.loadAsync(url);
      hdrTex.mapping = THREE.EquirectangularReflectionMapping;
      const nextRt = this.pmremGenerator.fromEquirectangular(hdrTex);
      hdrTex.dispose();
      this.envRenderTarget?.dispose();
      this.envRenderTarget = nextRt;
      this.scene.environment = nextRt.texture;
      this.scene.environmentIntensity = 1.0;
      this.environmentSource = 'custom_hdri';
      this.requestRender();
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  public resetEnvironment(): void {
    const nextRt = this.pmremGenerator.fromScene(new RoomEnvironment(), 0.04);
    this.envRenderTarget?.dispose();
    this.envRenderTarget = nextRt;
    this.scene.environment = nextRt.texture;
    this.environmentSource = 'room_pmrem';
    this.requestRender();
  }

  public captureImage(mimeType: 'image/png' | 'image/jpeg' = 'image/png', quality = 0.94): string {
    this.renderer.shadowMap.needsUpdate = true;
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL(mimeType, quality);
  }

  public async exportGLB(): Promise<Blob> {
    if (!this.buildingResult) throw new Error('No building geometry loaded.');
    const exporter = new GLTFExporter();
    return new Promise((resolve, reject) => {
      exporter.parse(
        this.buildingResult!.root,
        (result) => {
          if (result instanceof ArrayBuffer) {
            resolve(new Blob([result], { type: 'model/gltf-binary' }));
          } else {
            resolve(new Blob([JSON.stringify(result, null, 2)], { type: 'model/gltf+json' }));
          }
        },
        (err) => reject(err),
        { binary: true },
      );
    });
  }

  public async exportGLTF(): Promise<string> {
    if (!this.buildingResult) throw new Error('No building geometry loaded.');
    const exporter = new GLTFExporter();
    return new Promise((resolve, reject) => {
      exporter.parse(
        this.buildingResult!.root,
        (result) => resolve(JSON.stringify(result, null, 2)),
        (err) => reject(err),
        { binary: false },
      );
    });
  }

  public exportOBJ(): string {
    if (!this.buildingResult) throw new Error('No building geometry loaded.');
    const exporter = new OBJExporter();
    return exporter.parse(this.buildingResult.root);
  }

  public dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    window.clearTimeout(this.timeoutId);
    this.resizeObserver.disconnect();
    this.renderer.domElement.removeEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this.handlePointerUp);
    this.renderer.domElement.removeEventListener('webglcontextlost', this.handleContextLost);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    if (this.buildingResult) {
      disposeBuildingGroup(this.buildingResult.root);
      this.buildingResult = null;
    }
    this.controls.dispose();
    this.envRenderTarget?.dispose();
    this.envRenderTarget = null;
    this.pmremGenerator.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
