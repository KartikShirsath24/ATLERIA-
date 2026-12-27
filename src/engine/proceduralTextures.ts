import * as THREE from 'three';
import { MaterialCategory, MaterialSpec } from '../types/architecture';

interface TextureBundle {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  metalnessMap: THREE.CanvasTexture;
  aoMap: THREE.CanvasTexture;
}

const bundleCache = new Map<string, TextureBundle>();
const materialCache = new Map<string, THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial>();

function seededRand(seed: number): () => number {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/**
 * Generates a tangent-space normal map from a grayscale height canvas using a Sobel kernel.
 */
function createNormalCanvasFromHeight(heightCanvas: HTMLCanvasElement, strength = 2.0): HTMLCanvasElement {
  const w = heightCanvas.width;
  const h = heightCanvas.height;
  const hCtx = heightCanvas.getContext('2d')!;
  const src = hCtx.getImageData(0, 0, w, h).data;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = w;
  outCanvas.height = h;
  const oCtx = outCanvas.getContext('2d')!;
  const outImg = oCtx.createImageData(w, h);
  const dst = outImg.data;

  const sample = (x: number, y: number): number => {
    const cx = (x + w) % w;
    const cy = (y + h) % h;
    return src[(cy * w + cx) * 4] / 255;
  };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const tl = sample(x - 1, y - 1);
      const t = sample(x, y - 1);
      const tr = sample(x + 1, y - 1);
      const l = sample(x - 1, y);
      const r = sample(x + 1, y);
      const bl = sample(x - 1, y + 1);
      const b = sample(x, y + 1);
      const br = sample(x + 1, y + 1);

      const dX = (tr + 2 * r + br) - (tl + 2 * l + bl);
      const dY = (bl + 2 * b + br) - (tl + 2 * t + tr);
      const nx = -dX * strength;
      const ny = -dY * strength;
      const nz = 1.0;
      const invLen = 1.0 / Math.hypot(nx, ny, nz);

      const idx = (y * w + x) * 4;
      dst[idx] = Math.round((nx * invLen * 0.5 + 0.5) * 255);
      dst[idx + 1] = Math.round((ny * invLen * 0.5 + 0.5) * 255);
      dst[idx + 2] = Math.round((nz * invLen * 0.5 + 0.5) * 255);
      dst[idx + 3] = 255;
    }
  }
  oCtx.putImageData(outImg, 0, 0);
  return outCanvas;
}

/**
 * Projects uniform world-space metric UVs onto any BoxGeometry / ExtrudeGeometry so
 * marble slabs, wood planks, brick/stone blocks, and plaster never stretch across walls
 * or slabs of different dimensions. Also writes uv1 for aoMap sampling.
 */
export function applyWorldBoxUVs(geometry: THREE.BufferGeometry, metersPerTile = 2.0): THREE.BufferGeometry {
  const pos = geometry.attributes.position;
  if (!pos) return geometry;
  if (!geometry.attributes.normal) {
    geometry.computeVertexNormals();
  }
  const norm = geometry.attributes.normal;
  const count = pos.count;
  const uvs = new Float32Array(count * 2);
  const invTile = 1 / Math.max(0.25, metersPerTile);

  for (let i = 0; i < count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const nx = Math.abs(norm.getX(i));
    const ny = Math.abs(norm.getY(i));
    const nz = Math.abs(norm.getZ(i));

    let u: number;
    let v: number;
    if (ny >= nx && ny >= nz) {
      u = x * invTile;
      v = z * invTile;
    } else if (nx >= ny && nx >= nz) {
      u = z * invTile;
      v = y * invTile;
    } else {
      u = x * invTile;
      v = y * invTile;
    }
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = v;
  }

  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setAttribute('uv1', new THREE.BufferAttribute(uvs.slice(), 2));
  return geometry;
}

export function getMaterialTileMeters(spec: MaterialSpec): number {
  const scale = Math.max(0.4, Math.min(4, spec.textureScale || 1));
  switch (spec.category) {
    case 'marble':
      return 2.4 / scale;
    case 'granite':
      return 1.6 / scale;
    case 'wood':
    case 'engineered_wood':
      return 1.8 / scale;
    case 'stone':
      return 2.0 / scale;
    case 'concrete':
      return 2.6 / scale;
    case 'ceramic_tile':
      return 1.4 / scale;
    case 'fabric':
    case 'leather':
      return 0.9 / scale;
    default:
      return 2.2 / scale;
  }
}

function makeCanvas(size: number, fillHex: string): { c: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = fillHex;
  ctx.fillRect(0, 0, size, size);
  return { c, ctx };
}

function configureCanvasTex(
  canvas: HTMLCanvasElement,
  isColor: boolean,
  maxAnisotropy: number,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 1);
  tex.anisotropy = Math.min(4, maxAnisotropy);
  return tex;
}

function generateTextureForCategory(
  spec: MaterialSpec,
  maxAnisotropy: number,
): TextureBundle {
  const key = `${spec.id}:${spec.baseColor}:${spec.secondaryColor ?? ''}:${spec.category}:${spec.roughness}:${spec.metalness}`;
  const cached = bundleCache.get(key);
  if (cached) return cached;

  const size = 256;
  const rand = seededRand(hashString(spec.id));
  const base = spec.baseColor;
  const sec = spec.secondaryColor ?? '#888888';

  const colorP = makeCanvas(size, base);
  const heightP = makeCanvas(size, '#808080');
  const roughVal = Math.max(20, Math.min(248, Math.round(spec.roughness * 255)));
  const roughP = makeCanvas(size, `rgb(${roughVal},${roughVal},${roughVal})`);
  const metalVal = Math.max(0, Math.min(255, Math.round(spec.metalness * 255)));
  const metalP = makeCanvas(size, `rgb(${metalVal},${metalVal},${metalVal})`);
  const aoP = makeCanvas(size, '#ffffff');

  const ctxC = colorP.ctx;
  const ctxH = heightP.ctx;
  const ctxR = roughP.ctx;
  const ctxA = aoP.ctx;

  const cat: MaterialCategory = spec.category;
  let normalStrength = 1.6;

  if (cat === 'marble') {
    normalStrength = 1.1;
    for (let i = 0; i < 18; i++) {
      ctxC.strokeStyle = sec;
      ctxC.globalAlpha = 0.08 + rand() * 0.16;
      ctxC.lineWidth = 1 + rand() * 3.2;
      ctxC.beginPath();
      let x = rand() * size;
      let y = 0;
      ctxC.moveTo(x, y);
      while (y < size) {
        x += (rand() - 0.42) * 32;
        y += 22 + rand() * 24;
        ctxC.lineTo(x, y);
      }
      ctxC.stroke();
      // Subtle roughness modulation along mineral veins
      ctxR.strokeStyle = '#606060';
      ctxR.globalAlpha = 0.25;
      ctxR.lineWidth = 2;
      ctxR.stroke();
    }
    ctxC.globalAlpha = 1;
    ctxR.globalAlpha = 1;
    // Large architectural marble slab joints with slight AO darkening & higher roughness in grout
    ctxC.strokeStyle = 'rgba(72,68,62,0.2)';
    ctxC.lineWidth = 2;
    ctxC.strokeRect(1, 1, size - 2, size - 2);
    ctxH.strokeStyle = '#363636';
    ctxH.lineWidth = 2;
    ctxH.strokeRect(1, 1, size - 2, size - 2);
    ctxR.strokeStyle = '#c8c8c8';
    ctxR.lineWidth = 3;
    ctxR.strokeRect(1, 1, size - 2, size - 2);
    ctxA.strokeStyle = '#bdbdbd';
    ctxA.lineWidth = 4;
    ctxA.strokeRect(1, 1, size - 2, size - 2);
  } else if (cat === 'granite' || cat === 'stone' || cat === 'concrete') {
    normalStrength = cat === 'stone' ? 2.6 : cat === 'concrete' ? 2.0 : 1.5;
    const speckleCount = cat === 'granite' ? 1600 : 950;
    for (let i = 0; i < speckleCount; i++) {
      const px = rand() * size;
      const py = rand() * size;
      const r = cat === 'granite' ? 0.8 + rand() * 2 : 1.5 + rand() * 4;
      ctxC.fillStyle = rand() > 0.48 ? sec : '#ffffff';
      ctxC.globalAlpha = cat === 'granite' ? 0.2 + rand() * 0.28 : 0.04 + rand() * 0.11;
      ctxC.fillRect(px, py, r, r);

      ctxH.fillStyle = rand() > 0.5 ? '#a4a4a4' : '#5e5e5e';
      ctxH.globalAlpha = 0.42;
      ctxH.fillRect(px, py, r, r);

      ctxR.fillStyle = rand() > 0.5 ? '#d0d0d0' : '#969696';
      ctxR.globalAlpha = 0.2;
      ctxR.fillRect(px, py, r, r);
    }
    ctxC.globalAlpha = 1;
    ctxH.globalAlpha = 1;
    ctxR.globalAlpha = 1;

    if (cat === 'concrete') {
      for (let y = 0; y < size; y += 64) {
        ctxC.strokeStyle = 'rgba(38,40,44,0.22)';
        ctxC.lineWidth = 1.5;
        ctxC.beginPath();
        ctxC.moveTo(0, y);
        ctxC.lineTo(size, y);
        ctxC.stroke();
        ctxH.strokeStyle = '#383838';
        ctxH.lineWidth = 2;
        ctxH.beginPath();
        ctxH.moveTo(0, y);
        ctxH.lineTo(size, y);
        ctxH.stroke();
        ctxA.strokeStyle = '#b4b4b4';
        ctxA.lineWidth = 4;
        ctxA.beginPath();
        ctxA.moveTo(0, y);
        ctxA.lineTo(size, y);
        ctxA.stroke();
      }
      for (const tx of [64, 192]) {
        for (const ty of [32, 160]) {
          ctxC.fillStyle = 'rgba(40,42,46,0.34)';
          ctxC.beginPath();
          ctxC.arc(tx, ty, 3.2, 0, Math.PI * 2);
          ctxC.fill();
          ctxH.fillStyle = '#202020';
          ctxH.beginPath();
          ctxH.arc(tx, ty, 3.4, 0, Math.PI * 2);
          ctxH.fill();
          ctxA.fillStyle = '#787878';
          ctxA.beginPath();
          ctxA.arc(tx, ty, 4.2, 0, Math.PI * 2);
          ctxA.fill();
        }
      }
    } else if (cat === 'stone') {
      const rows = 4;
      const rh = size / rows;
      for (let r = 0; r < rows; r++) {
        const y = r * rh;
        // Subtle per-row stone variation
        ctxC.fillStyle = r % 2 === 0 ? base : sec;
        ctxC.globalAlpha = 0.08;
        ctxC.fillRect(0, y, size, rh);
        ctxC.globalAlpha = 1;

        ctxC.strokeStyle = 'rgba(26,26,26,0.32)';
        ctxC.lineWidth = 2;
        ctxC.beginPath();
        ctxC.moveTo(0, y);
        ctxC.lineTo(size, y);
        ctxC.stroke();
        ctxH.strokeStyle = '#262626';
        ctxH.lineWidth = 3;
        ctxH.beginPath();
        ctxH.moveTo(0, y);
        ctxH.lineTo(size, y);
        ctxH.stroke();
        ctxA.strokeStyle = '#9c9c9c';
        ctxA.lineWidth = 5;
        ctxA.beginPath();
        ctxA.moveTo(0, y);
        ctxA.lineTo(size, y);
        ctxA.stroke();

        const offset = r % 2 === 0 ? 0 : 64;
        for (let x = offset; x < size; x += 128) {
          ctxC.beginPath();
          ctxC.moveTo(x, y);
          ctxC.lineTo(x, y + rh);
          ctxC.stroke();
          ctxH.beginPath();
          ctxH.moveTo(x, y);
          ctxH.lineTo(x, y + rh);
          ctxH.stroke();
          ctxA.beginPath();
          ctxA.moveTo(x, y);
          ctxA.lineTo(x, y + rh);
          ctxA.stroke();
        }
      }
    }
  } else if (cat === 'wood' || cat === 'engineered_wood') {
    normalStrength = 1.9;
    const planks = cat === 'engineered_wood' ? 6 : 8;
    const ph = size / planks;
    for (let p = 0; p < planks; p++) {
      const y = p * ph;
      ctxC.fillStyle = rand() > 0.5 ? base : sec;
      ctxC.globalAlpha = 0.22;
      ctxC.fillRect(0, y, size, ph);
      ctxC.globalAlpha = 1;

      for (let g = 0; g < 16; g++) {
        ctxC.strokeStyle = sec;
        ctxC.globalAlpha = 0.14 + rand() * 0.22;
        ctxC.lineWidth = 0.8 + rand() * 1.4;
        const gy = y + rand() * ph;
        ctxC.beginPath();
        ctxC.moveTo(0, gy);
        ctxC.bezierCurveTo(size * 0.33, gy + (rand() - 0.5) * 6, size * 0.66, gy + (rand() - 0.5) * 6, size, gy);
        ctxC.stroke();

        ctxH.strokeStyle = rand() > 0.5 ? '#9c9c9c' : '#646464';
        ctxH.globalAlpha = 0.35;
        ctxH.beginPath();
        ctxH.moveTo(0, gy);
        ctxH.lineTo(size, gy);
        ctxH.stroke();

        ctxR.strokeStyle = rand() > 0.5 ? '#bdbdbd' : '#858585';
        ctxR.globalAlpha = 0.22;
        ctxR.beginPath();
        ctxR.moveTo(0, gy);
        ctxR.lineTo(size, gy);
        ctxR.stroke();
      }
      ctxC.globalAlpha = 1;
      ctxH.globalAlpha = 1;
      ctxR.globalAlpha = 1;

      ctxC.strokeStyle = 'rgba(20,12,6,0.34)';
      ctxC.lineWidth = 1.5;
      ctxC.beginPath();
      ctxC.moveTo(0, y);
      ctxC.lineTo(size, y);
      ctxC.stroke();
      ctxH.strokeStyle = '#282828';
      ctxH.beginPath();
      ctxH.moveTo(0, y);
      ctxH.lineTo(size, y);
      ctxH.stroke();
      ctxA.strokeStyle = '#a8a8a8';
      ctxA.lineWidth = 3;
      ctxA.beginPath();
      ctxA.moveTo(0, y);
      ctxA.lineTo(size, y);
      ctxA.stroke();
    }
  } else if (cat === 'ceramic_tile') {
    normalStrength = 2.4;
    const grid = 4;
    const step = size / grid;
    for (let gx = 0; gx < grid; gx++) {
      for (let gy = 0; gy < grid; gy++) {
        ctxC.fillStyle = rand() > 0.5 ? base : sec;
        ctxC.globalAlpha = 0.08 + rand() * 0.1;
        ctxC.fillRect(gx * step, gy * step, step, step);
      }
    }
    ctxC.globalAlpha = 1;
    ctxC.strokeStyle = 'rgba(55,53,49,0.34)';
    ctxH.strokeStyle = '#262626';
    ctxR.strokeStyle = '#d8d8d8';
    ctxA.strokeStyle = '#a6a6a6';
    ctxC.lineWidth = 2;
    ctxH.lineWidth = 3;
    ctxR.lineWidth = 4;
    ctxA.lineWidth = 5;
    for (let i = 0; i <= grid; i++) {
      const pos = i * step;
      for (const c of [ctxC, ctxH, ctxR, ctxA]) {
        c.beginPath();
        c.moveTo(pos, 0);
        c.lineTo(pos, size);
        c.moveTo(0, pos);
        c.lineTo(size, pos);
        c.stroke();
      }
    }
  } else if (cat === 'fabric' || cat === 'leather') {
    normalStrength = cat === 'fabric' ? 2.1 : 1.4;
    if (cat === 'fabric') {
      for (let i = 0; i < size; i += 4) {
        ctxC.fillStyle = i % 8 === 0 ? sec : base;
        ctxC.globalAlpha = 0.18;
        ctxC.fillRect(0, i, size, 2);
        ctxC.fillRect(i, 0, 2, size);
        ctxH.fillStyle = i % 8 === 0 ? '#a8a8a8' : '#5c5c5c';
        ctxH.globalAlpha = 0.5;
        ctxH.fillRect(0, i, size, 2);
        ctxA.fillStyle = i % 8 === 0 ? '#f0f0f0' : '#d2d2d2';
        ctxA.fillRect(0, i, size, 2);
      }
    } else {
      for (let i = 0; i < 650; i++) {
        ctxC.fillStyle = rand() > 0.5 ? sec : base;
        ctxC.globalAlpha = 0.15;
        ctxC.beginPath();
        ctxC.arc(rand() * size, rand() * size, 1.5 + rand() * 3, 0, Math.PI * 2);
        ctxC.fill();
        ctxH.fillStyle = rand() > 0.5 ? '#969696' : '#6c6c6c';
        ctxH.globalAlpha = 0.32;
        ctxH.beginPath();
        ctxH.arc(rand() * size, rand() * size, 1.5 + rand() * 2.5, 0, Math.PI * 2);
        ctxH.fill();
      }
    }
    ctxC.globalAlpha = 1;
    ctxH.globalAlpha = 1;
  } else {
    // Subtle plaster / paint / brushed metal micro-texture
    normalStrength = cat === 'metal' ? 0.9 : 1.25;
    for (let i = 0; i < 700; i++) {
      const x = rand() * size;
      const y = rand() * size;
      ctxC.fillStyle = rand() > 0.5 ? sec : '#ffffff';
      ctxC.globalAlpha = cat === 'metal' ? 0.04 : 0.035;
      ctxH.fillStyle = rand() > 0.5 ? '#8e8e8e' : '#747474';
      ctxH.globalAlpha = 0.25;
      if (cat === 'metal') {
        ctxC.fillRect(0, y, size, 1);
        ctxH.fillRect(0, y, size, 1);
        ctxR.fillStyle = rand() > 0.5 ? '#6e6e6e' : '#4a4a4a';
        ctxR.globalAlpha = 0.15;
        ctxR.fillRect(0, y, size, 1);
      } else {
        ctxC.fillRect(x, y, 4, 4);
        ctxH.fillRect(x, y, 4, 4);
      }
    }
    ctxC.globalAlpha = 1;
    ctxH.globalAlpha = 1;
    ctxR.globalAlpha = 1;
  }

  const normalCanvas = createNormalCanvasFromHeight(heightP.c, normalStrength);

  const bundle: TextureBundle = {
    map: configureCanvasTex(colorP.c, true, maxAnisotropy),
    normalMap: configureCanvasTex(normalCanvas, false, maxAnisotropy),
    roughnessMap: configureCanvasTex(roughP.c, false, maxAnisotropy),
    metalnessMap: configureCanvasTex(metalP.c, false, maxAnisotropy),
    aoMap: configureCanvasTex(aoP.c, false, maxAnisotropy),
  };

  bundleCache.set(key, bundle);
  return bundle;
}

const sharedSimpleMaterials = new Map<string, THREE.Material>();

export function getSharedMaterial<T extends THREE.Material>(key: string, factory: () => T): T {
  const existing = sharedSimpleMaterials.get(key);
  if (existing) return existing as T;
  const created = factory();
  created.userData = { ...created.userData, cachedShared: true };
  sharedSimpleMaterials.set(key, created);
  return created;
}

export function getThreeMaterial(
  spec: MaterialSpec,
  maxAnisotropy: number,
  _isSoftwareGl: boolean,
): THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial {
  const key = `${spec.id}|${spec.baseColor}|${spec.secondaryColor ?? ''}|${spec.roughness}|${spec.metalness}|${spec.bumpScale}|${spec.textureScale}|${spec.opacity ?? 1}`;
  const cached = materialCache.get(key);
  if (cached) return cached;

  let mat: THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial;

  if (spec.category === 'glass') {
    // Fast single-pass reflective architectural glass (avoids full-scene transmission double-render)
    mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(spec.baseColor),
      roughness: Math.max(0.05, spec.roughness),
      metalness: 0.16,
      transparent: true,
      opacity: spec.opacity ?? 0.3,
      clearcoat: 0.9,
      clearcoatRoughness: 0.05,
      envMapIntensity: 1.45,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
  } else {
    const tex = generateTextureForCategory(spec, maxAnisotropy);
    const nScale = Math.max(0.18, Math.min(1.15, (spec.bumpScale || 0.02) * 18));
    if (spec.category === 'marble' || spec.category === 'granite') {
      mat = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        map: tex.map,
        normalMap: tex.normalMap,
        normalScale: new THREE.Vector2(nScale, nScale),
        roughnessMap: tex.roughnessMap,
        roughness: 1.0,
        metalnessMap: tex.metalnessMap,
        metalness: spec.metalness > 0 ? 1.0 : 0.0,
        aoMap: tex.aoMap,
        aoMapIntensity: 0.55,
        clearcoat: spec.category === 'marble' ? 0.36 : 0.25,
        clearcoatRoughness: 0.18,
      });
    } else {
      mat = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map: tex.map,
        normalMap: tex.normalMap,
        normalScale: new THREE.Vector2(nScale, nScale),
        roughnessMap: tex.roughnessMap,
        roughness: 1.0,
        metalnessMap: tex.metalnessMap,
        metalness: spec.metalness > 0 ? 1.0 : 0.0,
        aoMap: tex.aoMap,
        aoMapIntensity: 0.55,
      });
    }
  }

  mat.name = spec.name;
  mat.userData = { ...mat.userData, cachedShared: true };
  materialCache.set(key, mat);
  return mat;
}

let cachedLawnTexture: THREE.CanvasTexture | null = null;

export function createLawnTexture(maxAnisotropy: number): THREE.CanvasTexture {
  if (cachedLawnTexture) return cachedLawnTexture;
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const rand = seededRand(991);
  ctx.fillStyle = '#3b4e34';
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 1400; i++) {
    ctx.fillStyle = rand() > 0.5 ? '#485f3e' : '#2f4029';
    ctx.globalAlpha = 0.38;
    ctx.fillRect(rand() * size, rand() * size, 2 + rand() * 3, 2 + rand() * 4);
  }
  ctx.globalAlpha = 1;
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(8, 8);
  tex.anisotropy = Math.min(4, maxAnisotropy);
  cachedLawnTexture = tex;
  return tex;
}

let cachedGroundAoTex: THREE.CanvasTexture | null = null;

export function getGroundContactAoTexture(): THREE.CanvasTexture {
  if (cachedGroundAoTex) return cachedGroundAoTex;
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, size * 0.14, size / 2, size / 2, size * 0.5);
  grad.addColorStop(0, 'rgba(0,0,0,0.48)');
  grad.addColorStop(0.65, 'rgba(0,0,0,0.22)');
  grad.addColorStop(1, 'rgba(0,0,0,0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  cachedGroundAoTex = tex;
  return tex;
}

const labelSpriteTexCache = new Map<string, THREE.CanvasTexture>();

export function createLabelSprite(text: string, subText?: string): THREE.Sprite {
  const key = `${text}|${subText ?? ''}`;
  let tex = labelSpriteTexCache.get(key);
  if (!tex) {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = 'rgba(13, 15, 20, 0.84)';
    ctx.strokeStyle = 'rgba(201, 162, 94, 0.55)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(16, 16, 480, 96, 12);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#f2efe9';
    ctx.font = '600 32px "Plus Jakarta Sans", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text.slice(0, 26), 256, subText ? 52 : 64);

    if (subText) {
      ctx.fillStyle = '#c9a25e';
      ctx.font = '500 22px "IBM Plex Mono", monospace';
      ctx.fillText(subText, 256, 86);
    }

    tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    labelSpriteTexCache.set(key, tex);
  }
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthTest: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(2.3, 0.58, 1);
  sprite.renderOrder = 20;
  return sprite;
}

export function disposeMaterialCaches(): void {
  materialCache.forEach((m) => m.dispose());
  materialCache.clear();
  sharedSimpleMaterials.forEach((m) => m.dispose());
  sharedSimpleMaterials.clear();
  bundleCache.forEach((b) => {
    b.map.dispose();
    b.normalMap.dispose();
    b.roughnessMap.dispose();
    b.metalnessMap.dispose();
    b.aoMap.dispose();
  });
  bundleCache.clear();
  labelSpriteTexCache.forEach((t) => t.dispose());
  labelSpriteTexCache.clear();
  if (cachedLawnTexture) {
    cachedLawnTexture.dispose();
    cachedLawnTexture = null;
  }
  if (cachedGroundAoTex) {
    cachedGroundAoTex.dispose();
    cachedGroundAoTex = null;
  }
}
