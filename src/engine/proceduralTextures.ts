import * as THREE from 'three';
import { MaterialCategory, MaterialSpec } from '../types/architecture';

interface TextureBundle {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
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

function createCanvasPair(size = 256): {
  cColor: HTMLCanvasElement;
  ctxC: CanvasRenderingContext2D;
  cBump: HTMLCanvasElement;
  ctxB: CanvasRenderingContext2D;
} {
  const cColor = document.createElement('canvas');
  cColor.width = size;
  cColor.height = size;
  const ctxC = cColor.getContext('2d')!;

  const cBump = document.createElement('canvas');
  cBump.width = size;
  cBump.height = size;
  const ctxB = cBump.getContext('2d')!;
  ctxB.fillStyle = '#808080';
  ctxB.fillRect(0, 0, size, size);

  return { cColor, ctxC, cBump, ctxB };
}

function finalizeBundle(
  cColor: HTMLCanvasElement,
  cBump: HTMLCanvasElement,
  repeat: number,
  maxAnisotropy: number,
): TextureBundle {
  const map = new THREE.CanvasTexture(cColor);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(repeat, repeat);
  map.anisotropy = Math.min(8, maxAnisotropy);

  const bumpMap = new THREE.CanvasTexture(cBump);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(repeat, repeat);
  bumpMap.anisotropy = Math.min(8, maxAnisotropy);

  return { map, bumpMap };
}

function generateTextureForCategory(
  spec: MaterialSpec,
  maxAnisotropy: number,
): TextureBundle {
  const key = `${spec.id}:${spec.baseColor}:${spec.secondaryColor ?? ''}:${spec.textureScale}:${spec.category}`;
  const cached = bundleCache.get(key);
  if (cached) return cached;

  const size = 256;
  const { cColor, ctxC, cBump, ctxB } = createCanvasPair(size);
  const rand = seededRand(hashString(spec.id));
  const base = spec.baseColor;
  const sec = spec.secondaryColor ?? '#888888';

  ctxC.fillStyle = base;
  ctxC.fillRect(0, 0, size, size);

  const cat: MaterialCategory = spec.category;

  if (cat === 'marble') {
    // Organic diagonal mineral veins
    for (let i = 0; i < 16; i++) {
      ctxC.strokeStyle = sec;
      ctxC.globalAlpha = 0.08 + rand() * 0.16;
      ctxC.lineWidth = 1 + rand() * 3.5;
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
    }
    ctxC.globalAlpha = 1;
    // Large marble slab joints
    ctxC.strokeStyle = 'rgba(80,75,68,0.18)';
    ctxC.lineWidth = 2;
    ctxC.strokeRect(1, 1, size - 2, size - 2);
    ctxB.strokeStyle = '#404040';
    ctxB.lineWidth = 2;
    ctxB.strokeRect(1, 1, size - 2, size - 2);
  } else if (cat === 'granite' || cat === 'stone' || cat === 'concrete') {
    const speckleCount = cat === 'granite' ? 2400 : 1200;
    for (let i = 0; i < speckleCount; i++) {
      const px = rand() * size;
      const py = rand() * size;
      const r = cat === 'granite' ? 0.8 + rand() * 2 : 1.5 + rand() * 4;
      ctxC.fillStyle = rand() > 0.48 ? sec : '#ffffff';
      ctxC.globalAlpha = cat === 'granite' ? 0.22 + rand() * 0.28 : 0.04 + rand() * 0.1;
      ctxC.fillRect(px, py, r, r);

      ctxB.fillStyle = rand() > 0.5 ? '#9e9e9e' : '#666666';
      ctxB.globalAlpha = 0.35;
      ctxB.fillRect(px, py, r, r);
    }
    ctxC.globalAlpha = 1;
    ctxB.globalAlpha = 1;
    if (cat === 'concrete') {
      // Board-form architectural seams
      ctxC.strokeStyle = 'rgba(40,42,46,0.22)';
      ctxC.lineWidth = 1.5;
      for (let y = 0; y < size; y += 64) {
        ctxC.beginPath();
        ctxC.moveTo(0, y);
        ctxC.lineTo(size, y);
        ctxC.stroke();
        ctxB.strokeStyle = '#484848';
        ctxB.beginPath();
        ctxB.moveTo(0, y);
        ctxB.lineTo(size, y);
        ctxB.stroke();
      }
      // Subtle tie-rod dimples
      for (const tx of [64, 192]) {
        for (const ty of [32, 160]) {
          ctxC.fillStyle = 'rgba(40,42,46,0.32)';
          ctxC.beginPath();
          ctxC.arc(tx, ty, 3.2, 0, Math.PI * 2);
          ctxC.fill();
        }
      }
    } else if (cat === 'stone') {
      // Ashlar stone blocks
      const rows = 4;
      const rh = size / rows;
      ctxC.strokeStyle = 'rgba(30,30,30,0.28)';
      ctxB.strokeStyle = '#383838';
      ctxC.lineWidth = 2;
      ctxB.lineWidth = 3;
      for (let r = 0; r < rows; r++) {
        const y = r * rh;
        ctxC.beginPath();
        ctxC.moveTo(0, y);
        ctxC.lineTo(size, y);
        ctxC.stroke();
        ctxB.beginPath();
        ctxB.moveTo(0, y);
        ctxB.lineTo(size, y);
        ctxB.stroke();
        const offset = r % 2 === 0 ? 0 : 64;
        for (let x = offset; x < size; x += 128) {
          ctxC.beginPath();
          ctxC.moveTo(x, y);
          ctxC.lineTo(x, y + rh);
          ctxC.stroke();
          ctxB.beginPath();
          ctxB.moveTo(x, y);
          ctxB.lineTo(x, y + rh);
          ctxB.stroke();
        }
      }
    }
  } else if (cat === 'wood' || cat === 'engineered_wood') {
    const planks = cat === 'engineered_wood' ? 6 : 8;
    const ph = size / planks;
    for (let p = 0; p < planks; p++) {
      const y = p * ph;
      ctxC.fillStyle = rand() > 0.5 ? base : sec;
      ctxC.globalAlpha = 0.25;
      ctxC.fillRect(0, y, size, ph);
      ctxC.globalAlpha = 1;

      for (let g = 0; g < 18; g++) {
        ctxC.strokeStyle = sec;
        ctxC.globalAlpha = 0.14 + rand() * 0.22;
        ctxC.lineWidth = 0.8 + rand() * 1.4;
        const gy = y + rand() * ph;
        ctxC.beginPath();
        ctxC.moveTo(0, gy);
        ctxC.bezierCurveTo(
          size * 0.33,
          gy + (rand() - 0.5) * 6,
          size * 0.66,
          gy + (rand() - 0.5) * 6,
          size,
          gy,
        );
        ctxC.stroke();

        ctxB.strokeStyle = rand() > 0.5 ? '#959595' : '#6b6b6b';
        ctxB.globalAlpha = 0.3;
        ctxB.beginPath();
        ctxB.moveTo(0, gy);
        ctxB.lineTo(size, gy);
        ctxB.stroke();
      }
      ctxC.globalAlpha = 1;
      ctxB.globalAlpha = 1;
      ctxC.strokeStyle = 'rgba(20,12,6,0.34)';
      ctxC.lineWidth = 1.5;
      ctxC.beginPath();
      ctxC.moveTo(0, y);
      ctxC.lineTo(size, y);
      ctxC.stroke();
      ctxB.strokeStyle = '#333333';
      ctxB.beginPath();
      ctxB.moveTo(0, y);
      ctxB.lineTo(size, y);
      ctxB.stroke();
    }
  } else if (cat === 'ceramic_tile') {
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
    ctxC.strokeStyle = 'rgba(60,58,54,0.32)';
    ctxB.strokeStyle = '#323232';
    ctxC.lineWidth = 2;
    ctxB.lineWidth = 3;
    for (let i = 0; i <= grid; i++) {
      const pos = i * step;
      ctxC.beginPath();
      ctxC.moveTo(pos, 0);
      ctxC.lineTo(pos, size);
      ctxC.moveTo(0, pos);
      ctxC.lineTo(size, pos);
      ctxC.stroke();

      ctxB.beginPath();
      ctxB.moveTo(pos, 0);
      ctxB.lineTo(pos, size);
      ctxB.moveTo(0, pos);
      ctxB.lineTo(size, pos);
      ctxB.stroke();
    }
  } else if (cat === 'fabric' || cat === 'leather') {
    if (cat === 'fabric') {
      for (let i = 0; i < size; i += 4) {
        ctxC.fillStyle = i % 8 === 0 ? sec : base;
        ctxC.globalAlpha = 0.18;
        ctxC.fillRect(0, i, size, 2);
        ctxC.fillRect(i, 0, 2, size);
        ctxB.fillStyle = i % 8 === 0 ? '#969696' : '#6e6e6e';
        ctxB.globalAlpha = 0.4;
        ctxB.fillRect(0, i, size, 2);
      }
    } else {
      for (let i = 0; i < 900; i++) {
        ctxC.fillStyle = rand() > 0.5 ? sec : base;
        ctxC.globalAlpha = 0.15;
        ctxC.beginPath();
        ctxC.arc(rand() * size, rand() * size, 1.5 + rand() * 3, 0, Math.PI * 2);
        ctxC.fill();
      }
    }
    ctxC.globalAlpha = 1;
    ctxB.globalAlpha = 1;
  } else {
    // Subtle plaster / paint / brushed metal micro-texture
    for (let i = 0; i < 800; i++) {
      const x = rand() * size;
      const y = rand() * size;
      ctxC.fillStyle = rand() > 0.5 ? sec : '#ffffff';
      ctxC.globalAlpha = cat === 'metal' ? 0.04 : 0.035;
      if (cat === 'metal') {
        ctxC.fillRect(0, y, size, 1);
      } else {
        ctxC.fillRect(x, y, 4, 4);
      }
    }
    ctxC.globalAlpha = 1;
  }

  const repeat = Math.max(0.5, Math.min(8, spec.textureScale || 1));
  const bundle = finalizeBundle(cColor, cBump, repeat, maxAnisotropy);
  bundleCache.set(key, bundle);
  return bundle;
}

export function getThreeMaterial(
  spec: MaterialSpec,
  maxAnisotropy: number,
  isSoftwareGl: boolean,
): THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial {
  const key = `${spec.id}|${spec.baseColor}|${spec.roughness}|${spec.metalness}|${spec.bumpScale}|${spec.textureScale}|${spec.opacity ?? 1}|${isSoftwareGl ? 'sw' : 'hw'}`;
  const cached = materialCache.get(key);
  if (cached) return cached;

  let mat: THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial;

  if (spec.category === 'glass') {
    mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(spec.baseColor),
      roughness: Math.max(0.05, spec.roughness),
      metalness: spec.metalness,
      transparent: true,
      opacity: spec.opacity ?? 0.34,
      transmission: isSoftwareGl ? 0 : 0.55,
      ior: 1.5,
      thickness: 0.12,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
  } else {
    const tex = generateTextureForCategory(spec, maxAnisotropy);
    if (spec.category === 'marble' || spec.category === 'granite') {
      mat = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        map: tex.map,
        bumpMap: tex.bumpMap,
        bumpScale: spec.bumpScale,
        roughness: spec.roughness,
        metalness: spec.metalness,
        clearcoat: spec.category === 'marble' ? 0.35 : 0.25,
        clearcoatRoughness: 0.22,
      });
    } else {
      mat = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map: tex.map,
        bumpMap: tex.bumpMap,
        bumpScale: spec.bumpScale,
        roughness: spec.roughness,
        metalness: spec.metalness,
      });
    }
  }

  mat.name = spec.name;
  materialCache.set(key, mat);
  return mat;
}

export function createLawnTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const rand = seededRand(991);
  ctx.fillStyle = '#3c4f35';
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 1800; i++) {
    ctx.fillStyle = rand() > 0.5 ? '#485e3e' : '#31422b';
    ctx.globalAlpha = 0.35;
    ctx.fillRect(rand() * size, rand() * size, 2 + rand() * 3, 2 + rand() * 4);
  }
  ctx.globalAlpha = 1;
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(8, 8);
  tex.anisotropy = Math.min(8, maxAnisotropy);
  return tex;
}

export function createLabelSprite(text: string, subText?: string): THREE.Sprite {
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

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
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
  bundleCache.forEach((b) => {
    b.map.dispose();
    b.bumpMap.dispose();
  });
  bundleCache.clear();
}
