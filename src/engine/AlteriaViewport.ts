import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import {
  CanonicalBuilding,
  LightingMood,
  MaterialSpec,
  RenderQualityPreset,
} from '../types/architecture';
import { buildCanonicalBuildingScene, BuiltBuildingResult } from './buildingBuilder';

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

export class AlteriaViewport {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private pmremGenerator: THREE.PMREMGenerator;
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
  private frameId = 0;
  private renderBusy = false;
  private renderDirty = false;
  private disposed = false;
  private resizeObserver: ResizeObserver;
  private onSelectCallback?: (payload: SelectionPayload | null) => void;
  private keysHeld = new Set<string>();
  private cameraMode: CameraMode = 'orbit';
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private pointerDownPos = { x: 0, y: 0 };

  // Smooth camera transition targets
  private transitionGoal: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
  private lastTickTime = performance.now();

  constructor(
    container: HTMLElement,
    onSelect?: (payload: SelectionPayload | null) => void,
  ) {
    this.container = container;
    this.onSelectCallback = onSelect;
    this.isSoftwareGl = detectSoftwareGl();

    this.renderer = new THREE.WebGLRenderer({
      antialias: !this.isSoftwareGl,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.setPixelRatio(this.isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.shadowMap.enabled = !this.isSoftwareGl;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.localClippingEnabled = true;

    const w = Math.max(container.clientWidth, 320);
    const h = Math.max(container.clientHeight, 240);
    this.renderer.setSize(w, h);
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.renderer.domElement.dataset.testid = 'alteria-webgl-canvas';
    container.appendChild(this.renderer.domElement);

    this.maxAnisotropy = this.renderer.capabilities.getMaxAnisotropy();

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#131720');
    this.scene.fog = new THREE.Fog('#131720', 36, 95);

    this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = this.pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;

    this.camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 220);
    this.camera.position.set(21.5, 10.6, 26.8);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = !this.isSoftwareGl;
    this.controls.dampingFactor = 0.06;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.controls.minDistance = 1.8;
    this.controls.maxDistance = 68;
    this.controls.target.set(5.3, 2.9, 5.7);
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
    this.keyLight.shadow.mapSize.set(1024, 1024);
    this.keyLight.shadow.camera.near = 2;
    this.keyLight.shadow.camera.far = 70;
    this.keyLight.shadow.camera.left = -20;
    this.keyLight.shadow.camera.right = 20;
    this.keyLight.shadow.camera.top = 20;
    this.keyLight.shadow.camera.bottom = -20;
    this.keyLight.shadow.bias = -0.0005;
    this.keyLight.shadow.normalBias = 0.025;
    this.scene.add(this.keyLight);

    this.rimLight = new THREE.DirectionalLight('#9ab8e8', 0.85);
    this.rimLight.position.set(-16, 12, -14);
    this.scene.add(this.rimLight);

    // Subtle architectural floor interior warm lights (max 3 unshadowed)
    const pt1 = new THREE.PointLight('#ffdba1', 14, 14, 1.8);
    pt1.position.set(5.0, 2.6, 6.2);
    const pt2 = new THREE.PointLight('#ffdfaa', 12, 14, 1.8);
    pt2.position.set(5.2, 5.8, 5.4);
    const pt3 = new THREE.PointLight('#ffdfa6', 9, 10, 1.8);
    pt3.position.set(5.2, 2.5, 10.6);
    this.interiorLights.push(pt1, pt2, pt3);
    this.scene.add(pt1, pt2, pt3);

    this.gridHelper = new THREE.GridHelper(48, 48, '#363c4b', '#1f232c');
    this.gridHelper.position.set(5.3, -0.24, 5.7);
    this.scene.add(this.gridHelper);

    this.axesHelper = new THREE.AxesHelper(6);
    this.axesHelper.position.set(-2, -0.22, -2);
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
    const forward = new THREE.Vector3();
    this.camera.getWorldDirection(forward);
    if (this.cameraMode === 'first_person') {
      forward.y = 0;
    }
    forward.normalize();
    const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0)).normalize();
    const delta = new THREE.Vector3();

    if (this.keysHeld.has('w') || this.keysHeld.has('arrowup')) delta.addScaledVector(forward, speed);
    if (this.keysHeld.has('s') || this.keysHeld.has('arrowdown')) delta.addScaledVector(forward, -speed);
    if (this.keysHeld.has('d') || this.keysHeld.has('arrowright')) delta.addScaledVector(right, speed);
    if (this.keysHeld.has('a') || this.keysHeld.has('arrowleft')) delta.addScaledVector(right, -speed);
    if (this.cameraMode === 'free') {
      if (this.keysHeld.has('e')) delta.y += speed;
      if (this.keysHeld.has('q')) delta.y -= speed;
    }

    this.camera.position.add(delta);
    this.controls.target.add(delta);
    return true;
  }

  private afterDraw(cb: () => void): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    if (!gl || !gl.fenceSync) {
      this.frameId = window.setTimeout(cb, 80);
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
        this.frameId = window.setTimeout(poll, 5);
      } else {
        if (sync) gl.deleteSync(sync);
        this.frameId = window.setTimeout(cb, 80);
      }
    };
    this.frameId = window.setTimeout(poll, 5);
  }

  public requestRender(): void {
    if (this.disposed) return;
    if (this.renderBusy) {
      this.renderDirty = true;
      return;
    }
    this.renderBusy = true;
    this.frameId = requestAnimationFrame(() => {
      if (this.disposed) return;
      this.renderDirty = false;
      const now = performance.now();
      const dt = Math.min(0.08, (now - this.lastTickTime) / 1000);
      this.lastTickTime = now;

      let keepAnimating = this.applyMovement(dt);

      if (this.transitionGoal) {
        const k = this.isSoftwareGl ? 1 : 1 - Math.exp(-7 * dt);
        this.camera.position.lerp(this.transitionGoal.pos, k);
        this.controls.target.lerp(this.transitionGoal.target, k);
        if (
          this.camera.position.distanceTo(this.transitionGoal.pos) < 0.08 &&
          this.controls.target.distanceTo(this.transitionGoal.target) < 0.08
        ) {
          this.camera.position.copy(this.transitionGoal.pos);
          this.controls.target.copy(this.transitionGoal.target);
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
    const dist = 30;
    this.keyLight.position.set(
      5.3 + Math.cos(el) * Math.sin(az) * dist,
      Math.sin(el) * dist,
      5.7 + Math.cos(el) * Math.cos(az) * dist,
    );

    const moodConfig: Record<
      LightingMood,
      { bg: string; sun: string; sky: string; ground: string; keyMult: number; intMult: number }
    > = {
      daylight: { bg: '#2c3d54', sun: '#fff6e8', sky: '#d4e4f7', ground: '#4a4339', keyMult: 1.12, intMult: 0.35 },
      golden_hour: { bg: '#1e222e', sun: '#ffd399', sky: '#a9c1e6', ground: '#473629', keyMult: 1.05, intMult: 0.95 },
      twilight: { bg: '#121622', sun: '#e09b6c', sky: '#586e9e', ground: '#2a2623', keyMult: 0.55, intMult: 1.85 },
      night: { bg: '#090c12', sun: '#7893bf', sky: '#1e2b45', ground: '#151412', keyMult: 0.3, intMult: 2.6 },
      studio: { bg: '#14171d', sun: '#ffffff', sky: '#dde4ed', ground: '#30343d', keyMult: 0.9, intMult: 0.7 },
    };

    const cfg = moodConfig[mood];
    this.scene.background = new THREE.Color(cfg.bg);
    this.scene.fog = new THREE.Fog(cfg.bg, 38, 100);
    this.keyLight.color.set(cfg.sun);
    this.keyLight.intensity = sunIntensity * cfg.keyMult;
    this.hemiLight.color.set(cfg.sky);
    this.hemiLight.groundColor.set(cfg.ground);
    this.hemiLight.intensity = ambientIntensity * 1.15;
    this.interiorLights.forEach((l, i) => {
      const base = i === 2 ? 6 : 8;
      l.intensity = base * interiorWarmth * cfg.intMult * (this.renderer.clippingPlanes.length > 0 ? 0.45 : 1.0);
    });

    this.renderer.toneMappingExposure = exposure;
    const pixelRatioCap =
      this.isSoftwareGl ? 1 : quality === 'ultra' ? Math.min(window.devicePixelRatio || 1, 2) : quality === 'high' ? Math.min(window.devicePixelRatio || 1, 1.5) : 1;
    this.renderer.setPixelRatio(pixelRatioCap);
    this.requestRender();
  }

  public setBuilding(
    building: CanonicalBuilding,
    customMaterials: MaterialSpec[],
    options: ViewportOptions,
  ): void {
    // Remove previous building group cleanly
    if (this.buildingResult) {
      this.scene.remove(this.buildingResult.root);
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
    });

    this.buildingResult = built;
    this.scene.add(built.root);
    this.gridHelper.visible = options.showGrid;
    this.gridHelper.position.set(built.center.x, -0.24, built.center.z);
    this.axesHelper.visible = options.showAxes;

    // Apply cutaway clipping cleanly
    this.renderer.clippingPlanes = options.cutaway ? [this.cutPlane] : [];
    const cutY =
      options.visibleFloorIds && options.visibleFloorIds.length === 1
        ? (building.floors.find((f) => f.id === options.visibleFloorIds![0])?.elevation ?? 0) +
          (options.focusRoomBounds ? 1.85 : 1.65)
        : 2.15;
    this.cutPlane.constant = cutY;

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
      const dist = Math.max(fb.width, fb.depth);
      this.setCameraTarget(
        new THREE.Vector3(fb.centerX + dist * 0.62, fb.elevation + dist * 0.96, fb.centerZ + dist * 0.8),
        new THREE.Vector3(fb.centerX + 0.35, fb.elevation + 0.55, fb.centerZ),
      );
    }

    this.cameraMode = options.cameraMode;
    this.requestRender();
  }

  public setCameraPreset(preset: CameraMode | 'hero' | 'rear' | 'top' | 'side'): void {
    const c = this.buildingResult?.center ?? new THREE.Vector3(5.3, 2.7, 5.7);
    const span = Math.max(this.buildingResult?.size.x ?? 11, this.buildingResult?.size.z ?? 12);
    if (preset === 'orbit' || preset === 'hero') {
      this.cameraMode = 'orbit';
      this.setCameraTarget(
        new THREE.Vector3(c.x + span * 1.15, c.y + span * 0.72, c.z + span * 1.5),
        new THREE.Vector3(c.x, c.y * 0.9, c.z),
      );
    } else if (preset === 'aerial' || preset === 'top') {
      this.cameraMode = 'aerial';
      this.setCameraTarget(
        new THREE.Vector3(c.x + 1.2, span * 2.15, c.z + 4.2),
        new THREE.Vector3(c.x, 0.8, c.z),
      );
    } else if (preset === 'first_person') {
      this.cameraMode = 'first_person';
      this.setCameraTarget(
        new THREE.Vector3(c.x - 0.8, 1.65, c.z + 2.8),
        new THREE.Vector3(c.x + 0.6, 1.55, c.z - 2.0),
      );
    } else if (preset === 'third_person') {
      this.cameraMode = 'third_person';
      this.setCameraTarget(
        new THREE.Vector3(c.x - span * 0.95, c.y + 3.2, c.z + span * 1.15),
        new THREE.Vector3(c.x, 1.5, c.z),
      );
    } else if (preset === 'free') {
      this.cameraMode = 'free';
      this.setCameraTarget(
        new THREE.Vector3(c.x + span * 0.9, c.y + 5.0, c.z + span * 1.1),
        new THREE.Vector3(c.x, c.y, c.z),
      );
    } else if (preset === 'rear') {
      this.setCameraTarget(
        new THREE.Vector3(c.x - span * 1.1, c.y + span * 0.65, c.z - span * 1.45),
        new THREE.Vector3(c.x, c.y * 0.9, c.z),
      );
    } else if (preset === 'side') {
      this.setCameraTarget(
        new THREE.Vector3(c.x + span * 1.8, c.y + span * 0.45, c.z),
        new THREE.Vector3(c.x, c.y * 0.9, c.z),
      );
    }
  }

  private setCameraTarget(pos: THREE.Vector3, target: THREE.Vector3): void {
    if (this.isSoftwareGl) {
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.controls.update();
      this.requestRender();
      return;
    }
    this.transitionGoal = { pos, target };
    this.requestRender();
  }

  public captureImage(mimeType: 'image/png' | 'image/jpeg' = 'image/png', quality = 0.94): string {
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
    cancelAnimationFrame(this.frameId);
    window.clearTimeout(this.frameId);
    this.resizeObserver.disconnect();
    this.renderer.domElement.removeEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this.handlePointerUp);
    this.renderer.domElement.removeEventListener('webglcontextlost', this.handleContextLost);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    this.controls.dispose();
    this.pmremGenerator.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
