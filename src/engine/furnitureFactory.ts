import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { findMaterial } from '../data/materials';
import { Floor, FurnitureItem, MaterialSpec } from '../types/architecture';
import { loadAndNormalizeGltf } from './gltfAssetLoader';
import { getSharedMaterial, getThreeMaterial } from './proceduralTextures';

let cachedContactAoTex: THREE.CanvasTexture | null = null;

function getContactAoTexture(): THREE.CanvasTexture {
  if (cachedContactAoTex) return cachedContactAoTex;
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, size * 0.08, size / 2, size / 2, size * 0.49);
  grad.addColorStop(0, 'rgba(0,0,0,0.42)');
  grad.addColorStop(0.55, 'rgba(0,0,0,0.18)');
  grad.addColorStop(1, 'rgba(0,0,0,0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  cachedContactAoTex = tex;
  return tex;
}

function addContactAoDecal(group: THREE.Group, width: number, depth: number): void {
  const aoMat = getSharedMaterial(
    'furn-contact-ao',
    () =>
      new THREE.MeshBasicMaterial({
        map: getContactAoTexture(),
        transparent: true,
        depthWrite: false,
        opacity: 0.72,
      }),
  );
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(width * 1.18, depth * 1.18), aoMat);
  plane.rotation.x = -Math.PI / 2;
  plane.position.y = 0.008;
  plane.renderOrder = 1;
  plane.userData = { isContactAo: true };
  group.add(plane);
}

function makeBox(
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  mat: THREE.Material,
  castShadow = true,
): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  m.castShadow = castShadow;
  m.receiveShadow = true;
  return m;
}

function makeRoundedBox(
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  radius: number,
  mat: THREE.Material,
  castShadow = true,
): THREE.Mesh {
  const safeR = Math.max(0.005, Math.min(radius, w * 0.28, h * 0.28, d * 0.28));
  const m = new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 2, safeR), mat);
  m.position.set(x, y, z);
  m.castShadow = castShadow;
  m.receiveShadow = true;
  return m;
}

function makeTaperedLeg(
  topR: number,
  botR: number,
  h: number,
  x: number,
  z: number,
  mat: THREE.Material,
): THREE.Mesh {
  const leg = new THREE.Mesh(new THREE.CylinderGeometry(topR, botR, h, 8), mat);
  leg.position.set(x, h * 0.5, z);
  leg.castShadow = false;
  leg.receiveShadow = true;
  return leg;
}

export interface FurnitureBuildOptions {
  hideOverheadCabinets?: boolean;
}

/**
 * Determines whether a kitchen counter's back wall span overlaps any window opening on the floor
 * so overhead wall cabinets and tall backsplashes never obstruct window glazing.
 */
export function doesKitchenCounterOverlapWindow(item: FurnitureItem, floor: Floor): boolean {
  if (item.category !== 'kitchen_counter') return false;
  const { width: W, depth: D } = item.dimensions;
  const rot = item.rotation || 0;
  // Counter front faces (+sin(rot), +cos(rot)) in Three.js Y-up space, so back faces (-sin, -cos).
  const backX = item.position.x - Math.sin(rot) * (D * 0.5);
  const backZ = item.position.z - Math.cos(rot) * (D * 0.5);
  const cDirX = Math.cos(rot);
  const cDirZ = -Math.sin(rot);
  const cHalf = W * 0.5;

  for (const op of floor.openings) {
    if (op.type !== 'window') continue;
    const wall = floor.walls.find((w) => w.id === op.wallId);
    if (!wall) continue;
    const wx = wall.end.x - wall.start.x;
    const wz = wall.end.z - wall.start.z;
    const wLen = Math.hypot(wx, wz);
    if (wLen < 1e-4) continue;
    const wDirX = wx / wLen;
    const wDirZ = wz / wLen;
    if (Math.abs(cDirX * wDirX + cDirZ * wDirZ) < 0.85) continue;

    // Perpendicular distance from counter back centerline to host wall centerline
    const relX = backX - wall.start.x;
    const relZ = backZ - wall.start.z;
    const perp = Math.abs(relX * -wDirZ + relZ * wDirX);
    if (perp > Math.max(0.32, wall.thickness * 0.5 + 0.24)) continue;

    // Project counter span onto host wall line and compare against window opening span
    const tCenter = relX * wDirX + relZ * wDirZ;
    const cMin = tCenter - cHalf;
    const cMax = tCenter + cHalf;
    const wMin = op.offsetAlongWall - op.width * 0.5;
    const wMax = op.offsetAlongWall + op.width * 0.5;
    if (Math.min(cMax, wMax) - Math.max(cMin, wMin) > 0.08) {
      return true;
    }
  }
  return false;
}

/**
 * Builds sculpted architectural 3D furniture pivoted at bottom-center (y = 0).
 * Supports custom external GLB/GLTF models with seamless procedural fallback.
 */
export function buildFurnitureGroup(
  item: FurnitureItem,
  customMaterials: MaterialSpec[],
  maxAnisotropy: number,
  isSoftwareGl: boolean,
  onAsyncAssetReady?: () => void,
  onAssetError?: (url: string, err: unknown) => void,
  renderOptions?: FurnitureBuildOptions,
): THREE.Group {
  const group = new THREE.Group();
  group.name = item.id;
  group.userData = {
    kind: 'furniture',
    furnitureId: item.id,
    roomId: item.roomId,
    floorId: item.floorId,
    label: item.name,
  };

  const { width: W, depth: D, height: H } = item.dimensions;

  // Grounded contact AO under floor-standing solid furniture
  if (item.category !== 'rug' && item.category !== 'curtains') {
    addContactAoDecal(group, W, D);
  }

  // Build procedural fallback/default assembly inside a removable holder
  const bodyHolder = new THREE.Group();
  bodyHolder.name = 'furniture-body';
  group.add(bodyHolder);

  const primarySpec = findMaterial(item.primaryMaterialId, customMaterials);
  const primaryMat = getThreeMaterial(primarySpec, maxAnisotropy, isSoftwareGl);
  const woodMat = getThreeMaterial(findMaterial('mat-wood-walnut', customMaterials), maxAnisotropy, isSoftwareGl);
  const oakMat = getThreeMaterial(findMaterial('mat-wood-oak', customMaterials), maxAnisotropy, isSoftwareGl);
  const brassMat = getThreeMaterial(findMaterial('mat-metal-brass', customMaterials), maxAnisotropy, isSoftwareGl);
  const bronzeMat = getThreeMaterial(findMaterial('mat-metal-bronze', customMaterials), maxAnisotropy, isSoftwareGl);
  const linenColor = item.accentColor || '#d6d0c6';
  const linenMat = getSharedMaterial(
    `linen-${linenColor}`,
    () => new THREE.MeshStandardMaterial({ color: linenColor, roughness: 0.92, metalness: 0 }),
  );
  const darkScreenMat = getSharedMaterial(
    'furn-screen',
    () => new THREE.MeshStandardMaterial({ color: '#111419', roughness: 0.12, metalness: 0.45 }),
  );
  const ceramicMat = getSharedMaterial(
    'furn-ceramic',
    () => new THREE.MeshStandardMaterial({ color: '#eae7e1', roughness: 0.14, metalness: 0.04 }),
  );
  const mirrorMat = getSharedMaterial(
    'furn-mirror',
    () => new THREE.MeshStandardMaterial({ color: '#d6dde3', roughness: 0.06, metalness: 0.95 }),
  );
  const glassMat = getThreeMaterial(findMaterial('mat-glass-clear', customMaterials), maxAnisotropy, isSoftwareGl);
  const leafMat = getSharedMaterial(
    'furn-leaf-1',
    () => new THREE.MeshStandardMaterial({ color: '#3b5c37', roughness: 0.78, metalness: 0 }),
  );
  const leafLightMat = getSharedMaterial(
    'furn-leaf-2',
    () => new THREE.MeshStandardMaterial({ color: '#4d7344', roughness: 0.74, metalness: 0 }),
  );

  switch (item.category) {
    case 'bed': {
      // Recessed shadow plinth + rounded timber deck + tufted upholstered headboard + plush mattress + folded duvet + sculpted pillows
      bodyHolder.add(makeBox(W * 0.9, 0.1, D * 0.9, 0, 0.05, 0.03, bronzeMat));
      bodyHolder.add(makeRoundedBox(W + 0.04, 0.2, D + 0.02, 0, 0.21, 0, 0.035, woodMat));
      // Tufted paneled headboard
      bodyHolder.add(makeRoundedBox(W + 0.1, H, 0.12, 0, H * 0.5, -D * 0.5 + 0.06, 0.04, primaryMat));
      const tufts = 4;
      const tw = (W - 0.14) / tufts;
      for (let i = 0; i < tufts; i++) {
        const tx = -W * 0.5 + 0.07 + tw * (i + 0.5);
        bodyHolder.add(makeRoundedBox(tw - 0.03, H * 0.64, 0.05, tx, H * 0.62, -D * 0.5 + 0.13, 0.02, linenMat, false));
      }
      // Rounded mattress + layered duvet + blanket throw
      bodyHolder.add(makeRoundedBox(W - 0.08, 0.24, D - 0.16, 0, 0.42, 0.04, 0.055, ceramicMat));
      bodyHolder.add(makeRoundedBox(W - 0.02, 0.13, D * 0.6, 0, 0.52, D * 0.18, 0.05, linenMat));
      bodyHolder.add(makeRoundedBox(W - 0.0, 0.06, D * 0.2, 0, 0.57, D * 0.34, 0.025, primaryMat, false));
      // 4 layered sculpted pillows
      for (const sx of [-W * 0.24, W * 0.24]) {
        const backPillow = makeRoundedBox(W * 0.36, 0.22, 0.16, sx, 0.63, -D * 0.34, 0.05, ceramicMat);
        backPillow.rotation.x = -0.32;
        bodyHolder.add(backPillow);
        const frontPillow = makeRoundedBox(W * 0.28, 0.16, 0.14, sx, 0.6, -D * 0.21, 0.045, linenMat);
        frontPillow.rotation.x = -0.2;
        bodyHolder.add(frontPillow);
      }
      break;
    }

    case 'wardrobe': {
      // Recessed toe-kick + mitered carcass + paneled doors with brass vertical pulls
      bodyHolder.add(makeBox(W - 0.04, 0.08, D - 0.06, 0, 0.04, -0.02, bronzeMat));
      bodyHolder.add(makeRoundedBox(W, H - 0.08, D, 0, 0.08 + (H - 0.08) * 0.5, 0, 0.015, primaryMat));
      const panels = W > 1.5 ? 3 : 2;
      const pw = (W - 0.08) / panels;
      for (let i = 0; i < panels; i++) {
        const px = -W * 0.5 + 0.04 + pw * (i + 0.5);
        bodyHolder.add(makeRoundedBox(pw - 0.025, H - 0.18, 0.035, px, H * 0.52, D * 0.5 + 0.012, 0.01, woodMat));
        bodyHolder.add(makeBox(0.02, 0.52, 0.035, px + pw * 0.32, H * 0.45, D * 0.5 + 0.04, brassMat, false));
      }
      // Subtle top crown trim
      bodyHolder.add(makeBox(W + 0.02, 0.04, D + 0.02, 0, H - 0.01, 0, bronzeMat, false));
      break;
    }

    case 'dresser': {
      // 4-drawer walnut vanity dresser with brass knobs & arched mirror
      const bodyH = 0.82;
      bodyHolder.add(makeRoundedBox(W, bodyH - 0.14, D, 0, 0.14 + (bodyH - 0.14) * 0.5, 0, 0.02, primaryMat));
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          bodyHolder.add(makeTaperedLeg(0.026, 0.015, 0.14, sx * (W * 0.43), sz * (D * 0.36), brassMat));
        }
      }
      // Drawer fronts & brass pulls
      const rows = 2;
      const cols = 2;
      const dw = (W - 0.1) / cols;
      const dh = (bodyH - 0.24) / rows;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const dx = -W * 0.5 + 0.05 + dw * (c + 0.5);
          const dy = 0.19 + dh * (r + 0.5);
          bodyHolder.add(makeRoundedBox(dw - 0.03, dh - 0.03, 0.025, dx, dy, D * 0.5 + 0.008, 0.008, oakMat, false));
          const knob = new THREE.Mesh(new THREE.SphereGeometry(0.016, 10, 8), brassMat);
          knob.position.set(dx, dy, D * 0.5 + 0.032);
          bodyHolder.add(knob);
        }
      }
      // Arched brass vanity mirror
      const mirrorH = Math.max(0.55, H - bodyH - 0.08);
      const mirrorW = W * 0.56;
      bodyHolder.add(makeRoundedBox(mirrorW + 0.06, mirrorH, 0.04, 0, bodyH + 0.06 + mirrorH * 0.5, -D * 0.38, 0.08, brassMat));
      bodyHolder.add(makeRoundedBox(mirrorW, mirrorH - 0.06, 0.025, 0, bodyH + 0.06 + mirrorH * 0.5, -D * 0.35, 0.06, mirrorMat, false));
      break;
    }

    case 'curtains': {
      // Bronze curtain rod with finials + pleated left/right drapery panels + inner sheer
      const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, W + 0.16, 10), bronzeMat);
      rod.rotation.z = Math.PI / 2;
      rod.position.set(0, H - 0.04, 0);
      bodyHolder.add(rod);
      for (const sx of [-1, 1]) {
        const finial = new THREE.Mesh(new THREE.SphereGeometry(0.028, 10, 8), brassMat);
        finial.position.set(sx * (W * 0.5 + 0.09), H - 0.04, 0);
        bodyHolder.add(finial);
      }
      const sheerMat = getSharedMaterial(
        'curtain-sheer',
        () => new THREE.MeshStandardMaterial({ color: '#ece9e1', roughness: 0.9, transparent: true, opacity: 0.55, side: THREE.DoubleSide }),
      );
      bodyHolder.add(makeBox(W * 0.88, H - 0.08, 0.01, 0, (H - 0.08) * 0.5, -0.02, sheerMat, false));
      // Pleated blackout side panels
      const pleatCount = 4;
      const panelW = W * 0.28;
      for (const side of [-1, 1]) {
        const baseX = side * (W * 0.5 - panelW * 0.5);
        for (let p = 0; p < pleatCount; p++) {
          const px = baseX + (p - (pleatCount - 1) * 0.5) * (panelW / pleatCount);
          const fold = new THREE.Mesh(
            new THREE.CylinderGeometry(0.04, 0.048, H - 0.06, 8),
            primaryMat,
          );
          fold.scale.set(1.0, 1.0, 0.72);
          fold.position.set(px, (H - 0.06) * 0.5, 0.025 + (p % 2 === 0 ? 0.012 : -0.008));
          bodyHolder.add(fold);
        }
      }
      break;
    }

    case 'nightstand': {
      bodyHolder.add(makeRoundedBox(W, H * 0.68, D, 0, H * 0.58, 0, 0.02, primaryMat));
      bodyHolder.add(makeRoundedBox(W - 0.06, H * 0.26, 0.02, 0, H * 0.62, D * 0.5 + 0.008, 0.006, woodMat, false));
      const knob = new THREE.Mesh(new THREE.SphereGeometry(0.014, 8, 8), brassMat);
      knob.position.set(0, H * 0.62, D * 0.5 + 0.03);
      bodyHolder.add(knob);
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          bodyHolder.add(makeTaperedLeg(0.018, 0.011, H * 0.24, sx * (W * 0.4), sz * (D * 0.36), brassMat));
        }
      }
      // Sculpted ceramic bedside lamp via LatheGeometry
      const pts = [
        new THREE.Vector2(0.0, 0.0),
        new THREE.Vector2(0.075, 0.0),
        new THREE.Vector2(0.085, 0.06),
        new THREE.Vector2(0.05, 0.14),
        new THREE.Vector2(0.022, 0.18),
      ];
      const lampBase = new THREE.Mesh(new THREE.LatheGeometry(pts, 14), ceramicMat);
      lampBase.position.set(0, H * 0.92, 0);
      bodyHolder.add(lampBase);
      const shadeMat = getSharedMaterial(
        'lamp-shade-warm',
        () => new THREE.MeshStandardMaterial({ color: '#f3dfb6', emissive: '#e5b96c', emissiveIntensity: 0.48, roughness: 0.8 }),
      );
      const shade = new THREE.Mesh(new THREE.CylinderGeometry(0.095, 0.135, 0.19, 16), shadeMat);
      shade.position.set(0, H * 0.92 + 0.24, 0);
      bodyHolder.add(shade);
      break;
    }

    case 'sofa': {
      // Sculpted rounded-cushion sofa with timber plinth, tapered brass-capped legs, bolsters & scatter pillows
      const isL = D > 1.2;
      const seatD = isL ? 0.88 : D;
      const zShift = isL ? -(D - seatD) * 0.5 : 0;

      bodyHolder.add(makeRoundedBox(W, 0.12, seatD, 0, 0.17, zShift, 0.02, woodMat));
      // 3 distinct rounded seat cushions for tailored upholstery silhouette
      const cCount = 3;
      const cw = (W - 0.34) / cCount;
      for (let i = 0; i < cCount; i++) {
        const cx = -W * 0.5 + 0.17 + cw * (i + 0.5);
        bodyHolder.add(makeRoundedBox(cw - 0.015, 0.18, seatD - 0.18, cx, 0.32, zShift + 0.06, 0.048, primaryMat));
        const backCush = makeRoundedBox(cw - 0.02, 0.38, 0.16, cx, 0.58, zShift - seatD * 0.5 + 0.22, 0.052, primaryMat);
        backCush.rotation.x = -0.14;
        bodyHolder.add(backCush);
      }
      // Back rail & rounded armrests
      bodyHolder.add(makeRoundedBox(W, H * 0.54, 0.16, 0, 0.49, zShift - seatD * 0.5 + 0.08, 0.04, primaryMat));
      bodyHolder.add(makeRoundedBox(0.18, 0.44, seatD - 0.02, -W * 0.5 + 0.09, 0.4, zShift, 0.048, primaryMat));
      bodyHolder.add(makeRoundedBox(0.18, 0.44, seatD - 0.02, W * 0.5 - 0.09, 0.4, zShift, 0.048, primaryMat));

      if (isL) {
        bodyHolder.add(makeRoundedBox(0.92, 0.12, D - seatD, W * 0.5 - 0.46, 0.17, D * 0.5 - (D - seatD) * 0.5, 0.02, woodMat));
        bodyHolder.add(makeRoundedBox(0.88, 0.18, D - seatD - 0.04, W * 0.5 - 0.46, 0.32, D * 0.5 - (D - seatD) * 0.5, 0.048, primaryMat));
      }
      // Sculpted accent throw pillows
      const p1 = makeRoundedBox(0.36, 0.34, 0.11, -W * 0.35, 0.55, zShift - seatD * 0.5 + 0.34, 0.04, linenMat);
      p1.rotation.set(-0.22, 0.32, 0.08);
      bodyHolder.add(p1);
      const p2 = makeRoundedBox(0.36, 0.34, 0.11, W * 0.35, 0.55, zShift - seatD * 0.5 + 0.34, 0.04, linenMat);
      p2.rotation.set(-0.22, -0.32, -0.08);
      bodyHolder.add(p2);
      // Tapered bronze legs
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          bodyHolder.add(makeTaperedLeg(0.024, 0.014, 0.12, sx * (W * 0.44), sz * (seatD * 0.4) + zShift, brassMat));
        }
      }
      break;
    }

    case 'armchair': {
      bodyHolder.add(makeRoundedBox(W - 0.12, 0.16, D - 0.14, 0, 0.36, 0.04, 0.048, primaryMat));
      const back = makeRoundedBox(W - 0.1, 0.44, 0.14, 0, 0.58, -D * 0.5 + 0.13, 0.045, primaryMat);
      back.rotation.x = -0.18;
      bodyHolder.add(back);
      bodyHolder.add(makeRoundedBox(0.075, 0.34, D * 0.84, -W * 0.5 + 0.06, 0.46, 0, 0.02, woodMat));
      bodyHolder.add(makeRoundedBox(0.075, 0.34, D * 0.84, W * 0.5 - 0.06, 0.46, 0, 0.02, woodMat));
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          bodyHolder.add(makeTaperedLeg(0.022, 0.013, 0.28, sx * (W * 0.41), sz * (D * 0.38), bronzeMat));
        }
      }
      break;
    }

    case 'coffee_table': {
      // Honed stone top with chamfered corners + sculpted twin drum plinth legs + coffee books & ceramic vessel
      bodyHolder.add(makeRoundedBox(W, 0.065, D, 0, H - 0.032, 0, 0.022, primaryMat));
      for (const sx of [-W * 0.28, W * 0.28]) {
        const drum = new THREE.Mesh(new THREE.CylinderGeometry(D * 0.26, D * 0.22, H - 0.065, 16), bronzeMat);
        drum.position.set(sx, (H - 0.065) * 0.5, 0);
        drum.castShadow = true;
        drum.receiveShadow = true;
        bodyHolder.add(drum);
      }
      // Styled book stack & ceramic vase
      bodyHolder.add(makeRoundedBox(0.32, 0.03, 0.22, -0.2, H + 0.015, 0.05, 0.005, linenMat, false));
      const vasePts = [
        new THREE.Vector2(0, 0),
        new THREE.Vector2(0.055, 0),
        new THREE.Vector2(0.08, 0.08),
        new THREE.Vector2(0.045, 0.16),
        new THREE.Vector2(0.032, 0.2),
      ];
      const vase = new THREE.Mesh(new THREE.LatheGeometry(vasePts, 14), ceramicMat);
      vase.position.set(0.24, H, -0.04);
      bodyHolder.add(vase);
      break;
    }

    case 'tv_unit': {
      // Fluted timber low-slung console + brass pulls + stone top + wall-mounted slim OLED facing +Z
      bodyHolder.add(makeRoundedBox(W, 0.4, D, 0, 0.29, 0, 0.018, primaryMat));
      bodyHolder.add(makeRoundedBox(W + 0.02, 0.04, D + 0.02, 0, 0.51, 0, 0.01, oakMat));
      // Subtle vertical fluting accents on cabinet facade
      const slats = 12;
      const sw = (W - 0.12) / slats;
      for (let i = 0; i < slats; i++) {
        const sx = -W * 0.5 + 0.06 + sw * (i + 0.5);
        bodyHolder.add(makeBox(sw * 0.45, 0.34, 0.018, sx, 0.29, D * 0.5 + 0.006, woodMat, false));
      }
      for (const sx of [-W * 0.42, 0, W * 0.42]) {
        bodyHolder.add(makeTaperedLeg(0.02, 0.012, 0.1, sx, 0, brassMat));
      }
      // Soundbar on console top
      bodyHolder.add(makeRoundedBox(W * 0.52, 0.055, 0.09, 0, 0.56, 0.06, 0.012, bronzeMat, false));
      // Flat screen TV facing +Z (consistent with sofa/bed/wardrobe front orientation)
      bodyHolder.add(makeRoundedBox(W * 0.76, 0.82, 0.032, 0, 1.04, -D * 0.2, 0.01, bronzeMat));
      bodyHolder.add(makeBox(W * 0.73, 0.77, 0.022, 0, 1.04, -D * 0.175, darkScreenMat, false));
      break;
    }

    case 'rug': {
      bodyHolder.add(makeRoundedBox(W, 0.016, D, 0, 0.009, 0, 0.006, primaryMat, false));
      bodyHolder.add(makeRoundedBox(W - 0.26, 0.019, D - 0.26, 0, 0.011, 0, 0.005, linenMat, false));
      break;
    }

    case 'floor_lamp': {
      // Sculpted marble plinth + curved brass arc via TubeGeometry + warm drum shade
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.2, 0.05, 16), ceramicMat);
      base.position.set(0, 0.025, 0);
      bodyHolder.add(base);
      const curve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, 0.05, 0),
        new THREE.Vector3(0, H * 0.72, 0),
        new THREE.Vector3(0, H * 0.94, 0.14),
        new THREE.Vector3(0, H * 0.9, 0.34),
      ]);
      const arc = new THREE.Mesh(new THREE.TubeGeometry(curve, 18, 0.014, 8, false), brassMat);
      bodyHolder.add(arc);
      const shadeMat = getSharedMaterial(
        'floor-lamp-shade',
        () => new THREE.MeshStandardMaterial({ color: '#f4e3c0', emissive: '#e6b868', emissiveIntensity: 0.62, roughness: 0.85 }),
      );
      const shade = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.22, 0.26, 16), shadeMat);
      shade.position.set(0, H * 0.82, 0.34);
      bodyHolder.add(shade);
      break;
    }

    case 'dining_table': {
      const tW = W * 0.92;
      const tD = D * 0.68;
      // Beveled stone/timber tabletop + sculptural pedestal legs
      bodyHolder.add(makeRoundedBox(tW, 0.055, tD, 0, H - 0.028, 0, 0.02, primaryMat));
      for (const sx of [-tW * 0.3, tW * 0.3]) {
        bodyHolder.add(makeRoundedBox(0.12, H - 0.06, tD * 0.56, sx, (H - 0.06) * 0.5, 0, 0.025, woodMat));
      }
      // Sculpted dining centerpiece
      bodyHolder.add(makeRoundedBox(0.28, 0.025, 0.28, 0, H + 0.012, 0, 0.008, brassMat, false));
      const bowl = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.06, 0.075, 14), ceramicMat);
      bowl.position.set(0, H + 0.06, 0);
      bodyHolder.add(bowl);

      // 6 upholstered curved-back dining chairs
      const chairXs = [-tW * 0.32, 0, tW * 0.32];
      for (const cx of chairXs) {
        for (const side of [-1, 1]) {
          const cz = side * (tD * 0.5 + 0.14);
          bodyHolder.add(makeRoundedBox(0.42, 0.06, 0.42, cx, 0.45, cz, 0.02, linenMat));
          bodyHolder.add(makeRoundedBox(0.4, 0.36, 0.06, cx, 0.68, cz + side * 0.18, 0.022, primaryMat));
          for (const lx of [-0.16, 0.16]) {
            for (const lz of [-0.16, 0.16]) {
              bodyHolder.add(makeTaperedLeg(0.016, 0.011, 0.43, cx + lx, cz + lz, bronzeMat));
            }
          }
        }
      }
      break;
    }

    case 'kitchen_counter': {
      // Base carcass + toe-kick + recessed doors & brass pulls + honed countertop + sink + curved faucet
      const hideOverhead = Boolean(item.hideOverheadCabinets || renderOptions?.hideOverheadCabinets);
      bodyHolder.add(makeBox(W - 0.04, 0.08, D - 0.08, 0, 0.04, -0.02, bronzeMat));
      bodyHolder.add(makeBox(W, H - 0.14, D, 0, 0.08 + (H - 0.14) * 0.5, 0, woodMat));
      const doors = Math.max(3, Math.round(W / 0.58));
      const dw = (W - 0.08) / doors;
      for (let i = 0; i < doors; i++) {
        const dx = -W * 0.5 + 0.04 + dw * (i + 0.5);
        bodyHolder.add(makeRoundedBox(dw - 0.025, H - 0.24, 0.025, dx, 0.08 + (H - 0.14) * 0.5, D * 0.5 + 0.008, 0.008, oakMat, false));
        bodyHolder.add(makeBox(0.14, 0.016, 0.025, dx, H - 0.16, D * 0.5 + 0.028, brassMat, false));
      }
      bodyHolder.add(makeRoundedBox(W + 0.03, 0.055, D + 0.04, 0, H - 0.028, 0.01, 0.012, primaryMat));
      // Recessed stainless sink + gooseneck faucet
      bodyHolder.add(makeBox(0.62, 0.025, 0.42, -W * 0.15, H + 0.006, 0, bronzeMat, false));
      const faucetCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(-W * 0.15, H + 0.01, -D * 0.26),
        new THREE.Vector3(-W * 0.15, H + 0.28, -D * 0.26),
        new THREE.Vector3(-W * 0.15, H + 0.32, -D * 0.12),
        new THREE.Vector3(-W * 0.15, H + 0.24, -D * 0.04),
      ]);
      bodyHolder.add(new THREE.Mesh(new THREE.TubeGeometry(faucetCurve, 12, 0.012, 8, false), brassMat));

      if (hideOverhead) {
        // Low 0.10 m stone upstand curb when positioned beneath a window so glazing stays unobstructed
        bodyHolder.add(makeBox(W, 0.1, 0.025, 0, H + 0.05, -D * 0.5 + 0.02, primaryMat, false));
      } else {
        // Separate group for tall backsplash + overhead modular wall cabinets (solid walls only)
        const overheadGroup = new THREE.Group();
        overheadGroup.name = 'overhead-cabinets';
        overheadGroup.userData = { kind: 'overhead_cabinets' };
        overheadGroup.add(makeBox(W, 0.65, 0.025, 0, H + 0.325, -D * 0.5 + 0.02, ceramicMat, false));
        overheadGroup.add(makeRoundedBox(W * 0.9, 0.68, 0.34, 0, 1.86, -D * 0.26, 0.012, linenMat));
        for (let i = 0; i < Math.max(2, doors - 1); i++) {
          const ow = (W * 0.88) / Math.max(2, doors - 1);
          const ox = -W * 0.44 + ow * (i + 0.5);
          overheadGroup.add(makeBox(0.012, 0.64, 0.012, ox + ow * 0.5 - 0.01, 1.86, -D * 0.26 + 0.175, bronzeMat, false));
        }
        bodyHolder.add(overheadGroup);
      }
      break;
    }

    case 'stove': {
      bodyHolder.add(makeBox(W, H - 0.06, D, 0, (H - 0.06) * 0.5, 0, woodMat));
      // Built-in oven front + glass window + handle
      bodyHolder.add(makeRoundedBox(W * 0.78, 0.56, 0.025, 0, 0.42, D * 0.5 + 0.01, 0.012, bronzeMat, false));
      bodyHolder.add(makeBox(W * 0.62, 0.34, 0.028, 0, 0.44, D * 0.5 + 0.014, darkScreenMat, false));
      bodyHolder.add(makeBox(W * 0.56, 0.02, 0.045, 0, 0.64, D * 0.5 + 0.036, brassMat, false));
      bodyHolder.add(makeRoundedBox(W + 0.02, 0.055, D + 0.02, 0, H - 0.028, 0, 0.01, primaryMat));
      bodyHolder.add(makeRoundedBox(W * 0.76, 0.025, D * 0.72, 0, H + 0.012, 0, 0.006, darkScreenMat, false));
      for (const bx of [-0.18, 0.18]) {
        for (const bz of [-0.12, 0.12]) {
          const burner = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.068, 0.016, 16), brassMat);
          burner.position.set(bx, H + 0.03, bz);
          bodyHolder.add(burner);
        }
      }
      // Sculpted chimney range hood
      bodyHolder.add(makeRoundedBox(W * 0.9, 0.16, 0.46, 0, 1.88, -0.04, 0.02, bronzeMat));
      bodyHolder.add(makeBox(W * 0.32, 0.65, 0.28, 0, 2.28, -0.14, bronzeMat));
      break;
    }

    case 'refrigerator': {
      bodyHolder.add(makeRoundedBox(W, H, D, 0, H * 0.5, 0, 0.03, primaryMat));
      bodyHolder.add(makeBox(0.018, H * 0.96, 0.022, 0, H * 0.5, D * 0.5 + 0.008, darkScreenMat, false));
      bodyHolder.add(makeRoundedBox(0.022, 0.68, 0.04, -0.055, H * 0.6, D * 0.5 + 0.032, 0.008, brassMat, false));
      bodyHolder.add(makeRoundedBox(0.022, 0.68, 0.04, 0.055, H * 0.6, D * 0.5 + 0.032, 0.008, brassMat, false));
      break;
    }

    case 'toilet': {
      // Concealed cistern panel + sculpted curved ceramic WC bowl + brass flush plate
      bodyHolder.add(makeRoundedBox(W, 0.86, 0.18, 0, 0.43, -D * 0.5 + 0.09, 0.02, ceramicMat));
      bodyHolder.add(makeRoundedBox(0.18, 0.11, 0.02, 0, 0.72, -D * 0.5 + 0.185, 0.006, brassMat, false));
      const bowl = new THREE.Mesh(
        new THREE.LatheGeometry(
          [
            new THREE.Vector2(0.0, 0.0),
            new THREE.Vector2(0.12, 0.02),
            new THREE.Vector2(0.17, 0.18),
            new THREE.Vector2(0.2, 0.34),
            new THREE.Vector2(0.19, 0.36),
            new THREE.Vector2(0.14, 0.32),
          ],
          16,
        ),
        ceramicMat,
      );
      bowl.scale.set(0.95, 1.0, 1.25);
      bowl.position.set(0, 0.1, 0.08);
      bowl.castShadow = true;
      bodyHolder.add(bowl);
      bodyHolder.add(makeRoundedBox(W * 0.84, 0.035, D * 0.58, 0, 0.46, 0.08, 0.015, ceramicMat));
      break;
    }

    case 'washbasin': {
      bodyHolder.add(makeRoundedBox(W, 0.44, D, 0, 0.64, 0, 0.018, woodMat));
      bodyHolder.add(makeRoundedBox(W + 0.02, 0.05, D + 0.02, 0, 0.88, 0, 0.012, primaryMat));
      // Sculpted vessel basin
      const basinPts = [
        new THREE.Vector2(0, 0),
        new THREE.Vector2(0.16, 0),
        new THREE.Vector2(0.22, 0.08),
        new THREE.Vector2(0.225, 0.13),
        new THREE.Vector2(0.195, 0.13),
      ];
      const basin = new THREE.Mesh(new THREE.LatheGeometry(basinPts, 18), ceramicMat);
      basin.scale.set(1.15, 1, 0.85);
      basin.position.set(0, 0.9, 0.04);
      bodyHolder.add(basin);
      const tap = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.014, 0.18, 8), brassMat);
      tap.position.set(0, 0.98, -D * 0.28);
      bodyHolder.add(tap);
      // Framed illuminated vanity mirror
      bodyHolder.add(makeRoundedBox(W * 0.92, 0.82, 0.035, 0, 1.5, -D * 0.5 + 0.02, 0.03, brassMat));
      bodyHolder.add(makeRoundedBox(W * 0.84, 0.74, 0.025, 0, 1.5, -D * 0.5 + 0.032, 0.02, mirrorMat, false));
      break;
    }

    case 'shower': {
      bodyHolder.add(makeRoundedBox(W, 0.055, D, 0, 0.028, 0, 0.012, ceramicMat, false));
      bodyHolder.add(makeBox(0.022, H, D, W * 0.5, H * 0.5, 0, glassMat, false));
      bodyHolder.add(makeBox(W, H, 0.022, 0, H * 0.5, D * 0.5, glassMat, false));
      bodyHolder.add(makeBox(0.038, H, 0.038, W * 0.5, H * 0.5, D * 0.5, bronzeMat));
      const head = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.022, 16), brassMat);
      head.position.set(0, H - 0.14, -D * 0.2);
      bodyHolder.add(head);
      break;
    }

    case 'outdoor_chair': {
      for (const sx of [-W * 0.34, W * 0.34]) {
        bodyHolder.add(makeRoundedBox(0.56, 0.075, 0.58, sx, 0.36, 0, 0.018, woodMat));
        bodyHolder.add(makeRoundedBox(0.52, 0.085, 0.52, sx, 0.43, 0.01, 0.03, linenMat));
        bodyHolder.add(makeRoundedBox(0.56, 0.42, 0.075, sx, 0.59, -0.25, 0.02, woodMat));
        bodyHolder.add(makeBox(0.045, 0.36, 0.58, sx - 0.26, 0.19, 0, bronzeMat));
        bodyHolder.add(makeBox(0.045, 0.36, 0.58, sx + 0.26, 0.19, 0, bronzeMat));
      }
      const stool = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.17, 0.36, 14), woodMat);
      stool.position.set(0, 0.18, 0.05);
      stool.castShadow = true;
      bodyHolder.add(stool);
      break;
    }

    case 'planter': {
      // Sculpted tapered ceramic/stone planter + soil bed + layered foliage
      const pot = new THREE.Mesh(
        new THREE.LatheGeometry(
          [
            new THREE.Vector2(0, 0),
            new THREE.Vector2(W * 0.36, 0),
            new THREE.Vector2(W * 0.48, 0.32),
            new THREE.Vector2(W * 0.46, 0.48),
          ],
          16,
        ),
        primaryMat,
      );
      pot.castShadow = true;
      pot.receiveShadow = true;
      bodyHolder.add(pot);
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.044, 0.42, 8), woodMat);
      trunk.position.set(0, 0.62, 0);
      bodyHolder.add(trunk);
      const c1 = new THREE.Mesh(new THREE.DodecahedronGeometry(W * 0.5, 1), leafMat);
      c1.position.set(0, 0.88, 0);
      c1.castShadow = true;
      bodyHolder.add(c1);
      const c2 = new THREE.Mesh(new THREE.DodecahedronGeometry(W * 0.34, 1), leafLightMat);
      c2.position.set(0.08, 1.05, -0.05);
      c2.castShadow = true;
      bodyHolder.add(c2);
      break;
    }

    case 'car': {
      const bodyMat = getSharedMaterial(
        'car-body',
        () =>
          new THREE.MeshPhysicalMaterial({
            color: '#2e343d',
            roughness: 0.22,
            metalness: 0.72,
            clearcoat: 0.88,
            clearcoatRoughness: 0.1,
          }),
      );
      const wheelMat = getSharedMaterial(
        'car-wheel',
        () => new THREE.MeshStandardMaterial({ color: '#17191c', roughness: 0.88, metalness: 0.05 }),
      );
      const rimMat = getSharedMaterial(
        'car-rim',
        () => new THREE.MeshStandardMaterial({ color: '#b8bcc2', roughness: 0.26, metalness: 0.86 }),
      );
      const headlightMat = getSharedMaterial(
        'car-headlight',
        () =>
          new THREE.MeshStandardMaterial({
            color: '#fff4d8',
            emissive: '#ffe7b3',
            emissiveIntensity: 0.75,
            roughness: 0.2,
          }),
      );
      const taillightMat = getSharedMaterial(
        'car-taillight',
        () =>
          new THREE.MeshStandardMaterial({
            color: '#d9483b',
            emissive: '#b83227',
            emissiveIntensity: 0.5,
            roughness: 0.25,
          }),
      );

      // Sculpted rounded SUV body & cabin
      bodyHolder.add(makeRoundedBox(W, 0.56, D, 0, 0.56, 0, 0.14, bodyMat));
      bodyHolder.add(makeRoundedBox(W * 0.86, 0.52, D * 0.58, 0, 1.12, -0.25, 0.12, bodyMat));
      bodyHolder.add(makeRoundedBox(W * 0.82, 0.42, D * 0.6, 0, 1.11, -0.25, 0.06, glassMat, false));
      bodyHolder.add(makeRoundedBox(0.36, 0.1, 0.06, -W * 0.33, 0.66, D * 0.5, 0.02, headlightMat, false));
      bodyHolder.add(makeRoundedBox(0.36, 0.1, 0.06, W * 0.33, 0.66, D * 0.5, 0.02, headlightMat, false));
      bodyHolder.add(makeRoundedBox(0.36, 0.1, 0.06, -W * 0.33, 0.66, -D * 0.5, 0.02, taillightMat, false));
      bodyHolder.add(makeRoundedBox(0.36, 0.1, 0.06, W * 0.33, 0.66, -D * 0.5, 0.02, taillightMat, false));

      const wheelGeo = new THREE.CylinderGeometry(0.34, 0.34, 0.24, 18);
      wheelGeo.rotateZ(Math.PI / 2);
      const rimGeo = new THREE.CylinderGeometry(0.21, 0.21, 0.26, 12);
      rimGeo.rotateZ(Math.PI / 2);
      for (const sx of [-W * 0.47, W * 0.47]) {
        for (const sz of [-D * 0.32, D * 0.31]) {
          const wheel = new THREE.Mesh(wheelGeo, wheelMat);
          wheel.position.set(sx, 0.34, sz);
          wheel.castShadow = true;
          bodyHolder.add(wheel);
          const rim = new THREE.Mesh(rimGeo, rimMat);
          rim.position.set(sx, 0.34, sz);
          bodyHolder.add(rim);
        }
      }
      break;
    }

    case 'study_desk': {
      bodyHolder.add(makeRoundedBox(W, 0.045, D, 0, H - 0.022, 0, 0.012, primaryMat));
      for (const sx of [-W * 0.43, W * 0.43]) {
        bodyHolder.add(makeRoundedBox(0.036, H - 0.04, D * 0.84, sx, (H - 0.04) * 0.5, 0, 0.008, bronzeMat));
      }
      bodyHolder.add(makeRoundedBox(0.42, 0.055, 0.42, 0, 0.45, D * 0.65, 0.02, linenMat));
      bodyHolder.add(makeRoundedBox(0.42, 0.36, 0.05, 0, 0.65, D * 0.65 + 0.19, 0.02, bronzeMat));
      bodyHolder.add(makeRoundedBox(0.34, 0.014, 0.22, 0, H + 0.008, -0.05, 0.003, bronzeMat, false));
      bodyHolder.add(makeRoundedBox(0.34, 0.22, 0.012, 0, H + 0.12, -0.15, 0.003, darkScreenMat, false));
      break;
    }

    default: {
      bodyHolder.add(makeRoundedBox(W, H, D, 0, H * 0.5, 0, 0.025, primaryMat));
      break;
    }
  }

  // If user attached a custom GLB/GLTF model URL, load & swap cleanly when ready
  if (item.customGlbUrl) {
    loadAndNormalizeGltf(item.customGlbUrl, item.dimensions, onAssetError).then((gltfNode) => {
      if (!gltfNode || !group.parent) return;
      group.remove(bodyHolder);
      bodyHolder.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.geometry?.dispose();
        }
      });
      group.add(gltfNode);
      onAsyncAssetReady?.();
    });
  }

  group.position.set(item.position.x, item.elevationOffset ?? 0, item.position.z);
  group.rotation.y = item.rotation;
  return group;
}

export function buildArchitecturalTree(
  height: number,
  seed: number,
  maxAnisotropy: number,
  isSoftwareGl: boolean,
): THREE.Group {
  const tree = new THREE.Group();
  const barkMat = getThreeMaterial(
    {
      id: 'mat-tree-bark',
      name: 'Bark',
      category: 'wood',
      baseColor: '#4c3a2c',
      secondaryColor: '#36271c',
      roughness: 0.92,
      metalness: 0,
      bumpScale: 0.05,
      textureScale: 2,
      description: 'Natural bark',
    },
    maxAnisotropy,
    isSoftwareGl,
  );
  const f1 = getSharedMaterial(
    'tree-f1',
    () => new THREE.MeshStandardMaterial({ color: '#2f4d2c', roughness: 0.88, metalness: 0 }),
  );
  const f2 = getSharedMaterial(
    'tree-f2',
    () => new THREE.MeshStandardMaterial({ color: '#43693a', roughness: 0.84, metalness: 0 }),
  );
  const f3 = getSharedMaterial(
    'tree-f3',
    () => new THREE.MeshStandardMaterial({ color: '#5c8246', roughness: 0.8, metalness: 0 }),
  );

  // Subtle seeded yaw rotation so neighboring trees read as organic variety
  tree.rotation.y = (seed * 1.618) % (Math.PI * 2);

  // Root flare collar grounding trunk into lawn
  const flareH = Math.max(0.14, height * 0.06);
  const flare = new THREE.Mesh(
    new THREE.CylinderGeometry(height * 0.044, height * 0.072, flareH, 7),
    barkMat,
  );
  flare.position.y = flareH * 0.5;
  flare.receiveShadow = true;
  tree.add(flare);

  // Tapered main trunk
  const trunkH = height * 0.52;
  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(height * 0.02, height * 0.046, trunkH, 7),
    barkMat,
  );
  trunk.position.y = trunkH * 0.5;
  trunk.castShadow = true;
  trunk.receiveShadow = true;
  tree.add(trunk);

  // Secondary scaffold branches rising into canopy tiers
  const branches = [
    { az: 0.4, tilt: 0.62, len: height * 0.24, y: height * 0.4 },
    { az: 2.55, tilt: 0.58, len: height * 0.22, y: height * 0.43 },
    { az: 4.65, tilt: 0.54, len: height * 0.2, y: height * 0.46 },
  ];
  branches.forEach((b) => {
    const br = new THREE.Mesh(
      new THREE.CylinderGeometry(height * 0.011, height * 0.02, b.len, 6),
      barkMat,
    );
    br.position.set(
      Math.cos(b.az) * b.len * 0.34,
      b.y + Math.cos(b.tilt) * b.len * 0.32,
      Math.sin(b.az) * b.len * 0.34,
    );
    br.rotation.z = -Math.cos(b.az) * b.tilt;
    br.rotation.x = Math.sin(b.az) * b.tilt;
    tree.add(br);
  });

  // Layered asymmetric foliage clusters strictly bounded inside maxR = height * 0.25
  const maxR = height * 0.25;
  const clusters = [
    { x: 0.0, y: height * 0.67, z: 0.0, r: maxR * 0.62, sx: 1.12, sy: 0.72, sz: 1.04, ry: 0.2, m: f1, cast: true },
    { x: maxR * 0.34, y: height * 0.58, z: maxR * 0.22, r: maxR * 0.48, sx: 1.14, sy: 0.68, sz: 1.0, ry: 1.1, m: f2, cast: true },
    { x: -maxR * 0.36, y: height * 0.63, z: maxR * 0.14, r: maxR * 0.46, sx: 1.08, sy: 0.7, sz: 1.08, ry: 2.3, m: f2, cast: false },
    { x: -maxR * 0.16, y: height * 0.72, z: -maxR * 0.34, r: maxR * 0.44, sx: 1.1, sy: 0.74, sz: 1.02, ry: 0.8, m: f1, cast: false },
    { x: maxR * 0.12, y: height * 0.84, z: -maxR * 0.06, r: maxR * 0.42, sx: 1.16, sy: 0.64, sz: 1.06, ry: 1.9, m: f3, cast: false },
  ];
  clusters.forEach((c) => {
    const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(c.r, 1), c.m);
    crown.position.set(c.x, c.y, c.z);
    crown.scale.set(c.sx, c.sy, c.sz);
    crown.rotation.y = c.ry;
    crown.castShadow = c.cast;
    crown.receiveShadow = true;
    tree.add(crown);
  });

  return tree;
}

export function disposeFurnitureSharedAssets(): void {
  if (cachedContactAoTex) {
    cachedContactAoTex.dispose();
    cachedContactAoTex = null;
  }
}
