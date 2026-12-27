import * as THREE from 'three';
import { findMaterial } from '../data/materials';
import { FurnitureItem, MaterialSpec } from '../types/architecture';
import { getThreeMaterial } from './proceduralTextures';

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

/**
 * Builds composite 3–12 part procedural 3D furniture models pivoted at bottom-center (y = 0)
 * so every asset rests flush on its room floor slab with calibrated material contrast.
 */
export function buildFurnitureGroup(
  item: FurnitureItem,
  customMaterials: MaterialSpec[],
  maxAnisotropy: number,
  isSoftwareGl: boolean,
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
  const primarySpec = findMaterial(item.primaryMaterialId, customMaterials);
  const primaryMat = getThreeMaterial(primarySpec, maxAnisotropy, isSoftwareGl);
  const woodMat = getThreeMaterial(findMaterial('mat-wood-walnut', customMaterials), maxAnisotropy, isSoftwareGl);
  const brassMat = getThreeMaterial(findMaterial('mat-metal-brass', customMaterials), maxAnisotropy, isSoftwareGl);
  const bronzeMat = getThreeMaterial(findMaterial('mat-metal-bronze', customMaterials), maxAnisotropy, isSoftwareGl);
  const linenMat = new THREE.MeshStandardMaterial({ color: item.accentColor || '#d6d0c6', roughness: 0.92, metalness: 0 });
  const darkScreenMat = new THREE.MeshStandardMaterial({ color: '#14171c', roughness: 0.14, metalness: 0.4 });
  const ceramicMat = new THREE.MeshStandardMaterial({ color: '#e5e2dc', roughness: 0.18, metalness: 0.05 });
  const glassMat = getThreeMaterial(findMaterial('mat-glass-clear', customMaterials), maxAnisotropy, isSoftwareGl);
  const leafMat = new THREE.MeshStandardMaterial({ color: '#3b5c37', roughness: 0.78, metalness: 0 });
  const leafLightMat = new THREE.MeshStandardMaterial({ color: '#4d7344', roughness: 0.74, metalness: 0 });

  switch (item.category) {
    case 'bed': {
      // Plinth base + frame + headboard + mattress + folded duvet + 2 pillows
      group.add(makeBox(W * 0.94, 0.12, D * 0.94, 0, 0.06, 0.02, bronzeMat));
      group.add(makeBox(W, 0.22, D, 0, 0.23, 0, woodMat));
      group.add(makeBox(W + 0.06, H, 0.12, 0, H * 0.5, -D * 0.5 + 0.06, primaryMat));
      group.add(makeBox(W - 0.1, 0.22, D - 0.16, 0, 0.45, 0.04, ceramicMat));
      group.add(makeBox(W - 0.06, 0.14, D * 0.62, 0, 0.53, D * 0.16, linenMat));
      // Pillows
      group.add(makeBox(W * 0.36, 0.14, 0.42, -W * 0.22, 0.62, -D * 0.28, linenMat));
      group.add(makeBox(W * 0.36, 0.14, 0.42, W * 0.22, 0.62, -D * 0.28, linenMat));
      break;
    }

    case 'wardrobe': {
      group.add(makeBox(W, H, D, 0, H * 0.5, 0, primaryMat));
      const panels = 3;
      const pw = (W - 0.08) / panels;
      for (let i = 0; i < panels; i++) {
        const px = -W * 0.5 + 0.04 + pw * (i + 0.5);
        group.add(makeBox(pw - 0.02, H - 0.12, 0.03, px, H * 0.5, D * 0.5 + 0.01, woodMat));
        // Vertical brass pull handle
        group.add(makeBox(0.025, 0.55, 0.035, px + pw * 0.32, H * 0.45, D * 0.5 + 0.035, brassMat, false));
      }
      break;
    }

    case 'nightstand': {
      group.add(makeBox(W, H * 0.72, D, 0, H * 0.56, 0, primaryMat));
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          group.add(makeBox(0.04, H * 0.22, 0.04, sx * (W * 0.42), H * 0.11, sz * (D * 0.38), brassMat, false));
        }
      }
      // Small brass reading lamp
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.1, 0.04, 16), brassMat);
      base.position.set(0, H + 0.02, 0);
      group.add(base);
      const shade = new THREE.Mesh(
        new THREE.CylinderGeometry(0.09, 0.13, 0.19, 16),
        new THREE.MeshStandardMaterial({ color: '#f3dfb6', emissive: '#e5b96c', emissiveIntensity: 0.45, roughness: 0.8 }),
      );
      shade.position.set(0, H + 0.22, 0);
      group.add(shade);
      break;
    }

    case 'sofa': {
      // Base frame + seat cushions + backrest + armrests + scatter pillows + legs
      const isL = D > 1.2;
      const seatD = isL ? 0.88 : D;
      group.add(makeBox(W, 0.12, seatD, 0, 0.16, isL ? -(D - seatD) * 0.5 : 0, woodMat));
      group.add(makeBox(W - 0.16, 0.16, seatD - 0.16, 0, 0.3, isL ? -(D - seatD) * 0.5 + 0.06 : 0.06, primaryMat));
      group.add(makeBox(W, H * 0.58, 0.2, 0, 0.51, (isL ? -D * 0.5 + 0.1 : -seatD * 0.5 + 0.1), primaryMat));
      group.add(makeBox(0.18, 0.46, seatD, -W * 0.5 + 0.09, 0.39, isL ? -(D - seatD) * 0.5 : 0, primaryMat));
      group.add(makeBox(0.18, 0.46, seatD, W * 0.5 - 0.09, 0.39, isL ? -(D - seatD) * 0.5 : 0, primaryMat));
      if (isL) {
        // Chaise extension
        group.add(makeBox(0.9, 0.12, D - seatD, W * 0.5 - 0.45, 0.16, D * 0.5 - (D - seatD) * 0.5, woodMat));
        group.add(makeBox(0.86, 0.16, D - seatD, W * 0.5 - 0.45, 0.3, D * 0.5 - (D - seatD) * 0.5, primaryMat));
      }
      // Throw cushions
      group.add(makeBox(0.38, 0.34, 0.12, -W * 0.33, 0.54, (isL ? -D * 0.5 + 0.28 : -seatD * 0.5 + 0.28), linenMat));
      group.add(makeBox(0.38, 0.34, 0.12, W * 0.33, 0.54, (isL ? -D * 0.5 + 0.28 : -seatD * 0.5 + 0.28), linenMat));
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          group.add(makeBox(0.045, 0.1, 0.045, sx * (W * 0.44), 0.05, sz * (seatD * 0.42) + (isL ? -(D - seatD) * 0.5 : 0), bronzeMat, false));
        }
      }
      break;
    }

    case 'armchair': {
      group.add(makeBox(W, 0.12, D, 0, 0.24, 0, bronzeMat));
      group.add(makeBox(W - 0.14, 0.14, D - 0.14, 0, 0.36, 0.04, primaryMat));
      group.add(makeBox(W - 0.1, 0.42, 0.14, 0, 0.56, -D * 0.5 + 0.1, primaryMat));
      group.add(makeBox(0.08, 0.36, D * 0.85, -W * 0.5 + 0.05, 0.44, 0, woodMat));
      group.add(makeBox(0.08, 0.36, D * 0.85, W * 0.5 - 0.05, 0.44, 0, woodMat));
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          group.add(makeBox(0.04, 0.18, 0.04, sx * (W * 0.42), 0.09, sz * (D * 0.4), bronzeMat, false));
        }
      }
      break;
    }

    case 'coffee_table': {
      group.add(makeBox(W, 0.06, D, 0, H - 0.03, 0, primaryMat));
      group.add(makeBox(0.14, H - 0.06, D * 0.72, -W * 0.32, (H - 0.06) * 0.5, 0, bronzeMat));
      group.add(makeBox(0.14, H - 0.06, D * 0.72, W * 0.32, (H - 0.06) * 0.5, 0, bronzeMat));
      // Accent book + brass tray
      group.add(makeBox(0.32, 0.03, 0.22, -0.18, H + 0.015, 0.06, linenMat, false));
      group.add(makeBox(0.24, 0.015, 0.24, 0.22, H + 0.008, -0.05, brassMat, false));
      break;
    }

    case 'tv_unit': {
      group.add(makeBox(W, 0.42, D, 0, 0.28, 0, primaryMat));
      group.add(makeBox(W - 0.06, 0.04, D - 0.04, 0, 0.5, 0, bronzeMat));
      for (const sx of [-W * 0.42, 0, W * 0.42]) {
        group.add(makeBox(0.04, 0.08, 0.04, sx, 0.04, 0, brassMat, false));
      }
      // Flat screen TV facing +Z (consistent with sofa/bed/wardrobe front orientation)
      group.add(makeBox(W * 0.74, 0.81, 0.03, 0, 1.04, -D * 0.2, bronzeMat));
      group.add(makeBox(W * 0.71, 0.76, 0.03, 0, 1.04, -D * 0.16, darkScreenMat));
      break;
    }

    case 'rug': {
      const rugMesh = makeBox(W, 0.018, D, 0, 0.01, 0, primaryMat, false);
      group.add(rugMesh);
      group.add(makeBox(W - 0.22, 0.02, D - 0.22, 0, 0.012, 0, linenMat, false));
      break;
    }

    case 'floor_lamp': {
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.2, 0.04, 20), ceramicMat);
      base.position.set(0, 0.02, 0);
      group.add(base);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.022, H - 0.28, 12), brassMat);
      pole.position.set(0, (H - 0.28) * 0.5, 0);
      group.add(pole);
      const shade = new THREE.Mesh(
        new THREE.CylinderGeometry(0.18, 0.24, 0.32, 20),
        new THREE.MeshStandardMaterial({ color: '#f4e3c0', emissive: '#e6b868', emissiveIntensity: 0.6, roughness: 0.85 }),
      );
      shade.position.set(0, H - 0.16, 0);
      group.add(shade);
      break;
    }

    case 'dining_table': {
      const tW = W * 0.92;
      const tD = D * 0.68;
      group.add(makeBox(tW, 0.06, tD, 0, H - 0.03, 0, primaryMat));
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          group.add(makeBox(0.07, H - 0.06, 0.07, sx * (tW * 0.43), (H - 0.06) * 0.5, sz * (tD * 0.38), woodMat));
        }
      }
      // 6 chairs arranged around table
      const chairXs = [-tW * 0.32, 0, tW * 0.32];
      for (const cx of chairXs) {
        for (const side of [-1, 1]) {
          const cz = side * (tD * 0.5 + 0.14);
          group.add(makeBox(0.42, 0.05, 0.42, cx, 0.45, cz, linenMat));
          group.add(makeBox(0.42, 0.4, 0.05, cx, 0.65, cz + side * 0.19, woodMat));
          group.add(makeBox(0.04, 0.45, 0.04, cx - 0.17, 0.225, cz - 0.16, bronzeMat, false));
          group.add(makeBox(0.04, 0.45, 0.04, cx + 0.17, 0.225, cz - 0.16, bronzeMat, false));
        }
      }
      break;
    }

    case 'kitchen_counter': {
      group.add(makeBox(W, H - 0.06, D, 0, (H - 0.06) * 0.5, 0, woodMat));
      group.add(makeBox(W + 0.03, 0.06, D + 0.04, 0, H - 0.03, 0.01, primaryMat));
      // Sink basin + faucet
      group.add(makeBox(0.62, 0.025, 0.42, -W * 0.15, H + 0.005, 0, bronzeMat, false));
      const faucet = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.24, 10), brassMat);
      faucet.position.set(-W * 0.15, H + 0.12, -D * 0.28);
      group.add(faucet);
      // Overhead wall cabinets
      group.add(makeBox(W * 0.88, 0.68, 0.34, 0, 1.85, -D * 0.26, linenMat));
      break;
    }

    case 'stove': {
      group.add(makeBox(W, H - 0.06, D, 0, (H - 0.06) * 0.5, 0, woodMat));
      group.add(makeBox(W + 0.02, 0.06, D + 0.02, 0, H - 0.03, 0, primaryMat));
      group.add(makeBox(W * 0.72, 0.025, D * 0.7, 0, H + 0.012, 0, darkScreenMat, false));
      for (const bx of [-0.18, 0.18]) {
        for (const bz of [-0.12, 0.12]) {
          const burner = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.065, 0.015, 16), brassMat);
          burner.position.set(bx, H + 0.03, bz);
          group.add(burner);
        }
      }
      // Range hood above
      group.add(makeBox(W * 0.86, 0.22, 0.42, 0, 1.92, -0.06, bronzeMat));
      break;
    }

    case 'refrigerator': {
      group.add(makeBox(W, H, D, 0, H * 0.5, 0, primaryMat));
      // Split door seam + twin handles
      group.add(makeBox(0.015, H * 0.96, 0.02, 0, H * 0.5, D * 0.5 + 0.008, darkScreenMat, false));
      group.add(makeBox(0.025, 0.65, 0.04, -0.055, H * 0.6, D * 0.5 + 0.03, brassMat, false));
      group.add(makeBox(0.025, 0.65, 0.04, 0.055, H * 0.6, D * 0.5 + 0.03, brassMat, false));
      break;
    }

    case 'toilet': {
      // Concealed cistern panel + ceramic bowl
      group.add(makeBox(W, 0.85, 0.18, 0, 0.425, -D * 0.5 + 0.09, ceramicMat));
      group.add(makeBox(0.16, 0.1, 0.02, 0, 0.72, -D * 0.5 + 0.19, brassMat, false));
      group.add(makeBox(W * 0.86, 0.38, D * 0.68, 0, 0.24, 0.08, ceramicMat));
      group.add(makeBox(W * 0.88, 0.04, D * 0.68, 0, 0.45, 0.08, ceramicMat));
      break;
    }

    case 'washbasin': {
      group.add(makeBox(W, 0.48, D, 0, 0.62, 0, woodMat));
      group.add(makeBox(W + 0.02, 0.05, D + 0.02, 0, 0.88, 0, primaryMat));
      group.add(makeBox(W * 0.56, 0.12, D * 0.66, 0, 0.94, 0.03, ceramicMat));
      // Mirror on wall
      group.add(makeBox(W * 0.9, 0.78, 0.03, 0, 1.48, -D * 0.5 + 0.02, bronzeMat));
      group.add(makeBox(W * 0.82, 0.7, 0.035, 0, 1.48, -D * 0.5 + 0.03, glassMat, false));
      break;
    }

    case 'shower': {
      // Tray + glass screens + rain shower arm
      group.add(makeBox(W, 0.05, D, 0, 0.025, 0, ceramicMat, false));
      group.add(makeBox(0.025, H, D, W * 0.5, H * 0.5, 0, glassMat, false));
      group.add(makeBox(W, H, 0.025, 0, H * 0.5, D * 0.5, glassMat, false));
      group.add(makeBox(0.04, H, 0.04, W * 0.5, H * 0.5, D * 0.5, bronzeMat));
      group.add(makeBox(0.24, 0.025, 0.24, 0, H - 0.12, -D * 0.22, brassMat, false));
      break;
    }

    case 'outdoor_chair': {
      for (const sx of [-W * 0.34, W * 0.34]) {
        group.add(makeBox(0.56, 0.08, 0.58, sx, 0.38, 0, woodMat));
        group.add(makeBox(0.52, 0.08, 0.52, sx, 0.44, 0, linenMat));
        group.add(makeBox(0.56, 0.42, 0.08, sx, 0.58, -0.25, woodMat));
        group.add(makeBox(0.05, 0.38, 0.58, sx - 0.26, 0.2, 0, bronzeMat));
        group.add(makeBox(0.05, 0.38, 0.58, sx + 0.26, 0.2, 0, bronzeMat));
      }
      // Small side stool
      group.add(makeBox(0.38, 0.36, 0.38, 0, 0.18, 0.05, woodMat));
      break;
    }

    case 'planter': {
      group.add(makeBox(W, 0.46, D, 0, 0.23, 0, primaryMat));
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.045, 0.42, 8), woodMat);
      trunk.position.set(0, 0.62, 0);
      group.add(trunk);
      const c1 = new THREE.Mesh(new THREE.DodecahedronGeometry(W * 0.52, 1), leafMat);
      c1.position.set(0, 0.88, 0);
      c1.castShadow = true;
      group.add(c1);
      const c2 = new THREE.Mesh(new THREE.DodecahedronGeometry(W * 0.34, 1), leafLightMat);
      c2.position.set(0.08, 1.04, -0.05);
      c2.castShadow = true;
      group.add(c2);
      break;
    }

    case 'car': {
      // Composite modern SUV silhouette for covered parking bay
      const bodyMat = new THREE.MeshPhysicalMaterial({
        color: '#2e343d',
        roughness: 0.24,
        metalness: 0.72,
        clearcoat: 0.85,
        clearcoatRoughness: 0.12,
      });
      const wheelMat = new THREE.MeshStandardMaterial({ color: '#17191c', roughness: 0.88, metalness: 0.05 });
      const rimMat = new THREE.MeshStandardMaterial({ color: '#b8bcc2', roughness: 0.28, metalness: 0.85 });
      const headlightMat = new THREE.MeshStandardMaterial({
        color: '#fff4d8',
        emissive: '#ffe7b3',
        emissiveIntensity: 0.7,
        roughness: 0.2,
      });

      // Lower chassis
      group.add(makeBox(W, 0.58, D, 0, 0.56, 0, bodyMat));
      // Greenhouse cabin
      group.add(makeBox(W * 0.86, 0.52, D * 0.58, 0, 1.12, -0.25, bodyMat));
      // Windshield & rear glass
      group.add(makeBox(W * 0.82, 0.44, D * 0.6, 0, 1.11, -0.25, glassMat, false));
      // Headlights
      group.add(makeBox(0.32, 0.12, 0.06, -W * 0.33, 0.65, D * 0.5 + 0.01, headlightMat, false));
      group.add(makeBox(0.32, 0.12, 0.06, W * 0.33, 0.65, D * 0.5 + 0.01, headlightMat, false));
      // 4 wheels
      const wheelGeo = new THREE.CylinderGeometry(0.34, 0.34, 0.24, 18);
      wheelGeo.rotateZ(Math.PI / 2);
      const rimGeo = new THREE.CylinderGeometry(0.2, 0.2, 0.26, 12);
      rimGeo.rotateZ(Math.PI / 2);
      for (const sx of [-W * 0.48, W * 0.48]) {
        for (const sz of [-D * 0.32, D * 0.31]) {
          const wheel = new THREE.Mesh(wheelGeo, wheelMat);
          wheel.position.set(sx, 0.34, sz);
          wheel.castShadow = true;
          group.add(wheel);
          const rim = new THREE.Mesh(rimGeo, rimMat);
          rim.position.set(sx, 0.34, sz);
          group.add(rim);
        }
      }
      break;
    }

    case 'study_desk': {
      group.add(makeBox(W, 0.045, D, 0, H - 0.022, 0, primaryMat));
      for (const sx of [-W * 0.44, W * 0.44]) {
        group.add(makeBox(0.04, H - 0.04, D * 0.84, sx, (H - 0.04) * 0.5, 0, bronzeMat));
      }
      // Chair
      group.add(makeBox(0.42, 0.05, 0.42, 0, 0.45, D * 0.65, linenMat));
      group.add(makeBox(0.42, 0.38, 0.05, 0, 0.64, D * 0.65 + 0.19, bronzeMat));
      // Laptop silhouette
      group.add(makeBox(0.34, 0.015, 0.22, 0, H + 0.01, -0.05, bronzeMat, false));
      group.add(makeBox(0.34, 0.22, 0.012, 0, H + 0.12, -0.15, darkScreenMat, false));
      break;
    }

    default: {
      group.add(makeBox(W, H, D, 0, H * 0.5, 0, primaryMat));
      break;
    }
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
  const f1 = new THREE.MeshStandardMaterial({ color: '#334e2f', roughness: 0.85, metalness: 0 });
  const f2 = new THREE.MeshStandardMaterial({ color: '#426139', roughness: 0.82, metalness: 0 });
  const f3 = new THREE.MeshStandardMaterial({ color: '#517343', roughness: 0.8, metalness: 0 });

  const trunkH = height * 0.48;
  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(height * 0.025, height * 0.042, trunkH, 9),
    barkMat,
  );
  trunk.position.y = trunkH * 0.5;
  trunk.castShadow = true;
  tree.add(trunk);

  const offsets = [
    { x: 0, y: height * 0.68, z: 0, r: height * 0.28, m: f1 },
    { x: (seed % 3 - 1) * 0.35, y: height * 0.62, z: 0.28, r: height * 0.22, m: f2 },
    { x: -0.28, y: height * 0.74, z: -0.2, r: height * 0.21, m: f3 },
    { x: 0.25, y: height * 0.82, z: -0.08, r: height * 0.17, m: f2 },
  ];
  offsets.forEach((o) => {
    const crown = new THREE.Mesh(new THREE.DodecahedronGeometry(o.r, 1), o.m);
    crown.position.set(o.x, o.y, o.z);
    crown.scale.set(1.08, 0.86, 1.0);
    crown.castShadow = true;
    crown.receiveShadow = true;
    tree.add(crown);
  });

  return tree;
}
