import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

const gltfPrototypeCache = new Map<string, THREE.Group>();
const pendingLoads = new Map<string, Promise<THREE.Group | null>>();
const loader = new GLTFLoader();

/**
 * Loads, caches, normalizes, and grounds an external .glb/.gltf furniture asset so it
 * matches canonical item dimensions with bottom-center pivoted cleanly at y = 0.
 */
export function loadAndNormalizeGltf(
  url: string,
  targetDims: { width: number; depth: number; height: number },
  onError?: (url: string, err: unknown) => void,
): Promise<THREE.Group | null> {
  const buildFittedClone = (proto: THREE.Group): THREE.Group => {
    const clone = proto.clone(true);
    const box = new THREE.Box3().setFromObject(clone);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    const maxAxisSrc = Math.max(size.x, size.y, size.z, 0.001);
    const maxAxisDst = Math.max(targetDims.width, targetDims.height, targetDims.depth, 0.1);
    const uniformScale = Math.min(
      targetDims.width / Math.max(size.x, 0.001),
      targetDims.height / Math.max(size.y, 0.001),
      targetDims.depth / Math.max(size.z, 0.001),
      (maxAxisDst / maxAxisSrc) * 1.15,
    );

    clone.scale.setScalar(Number.isFinite(uniformScale) && uniformScale > 0 ? uniformScale : 1);
    clone.updateMatrixWorld(true);

    const fittedBox = new THREE.Box3().setFromObject(clone);
    const fittedCenter = new THREE.Vector3();
    fittedBox.getCenter(fittedCenter);
    clone.position.x -= fittedCenter.x;
    clone.position.z -= fittedCenter.z;
    clone.position.y -= fittedBox.min.y;

    clone.traverse((child) => {
      if (child instanceof THREE.Mesh) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });

    const wrapper = new THREE.Group();
    wrapper.name = 'custom-glb-instance';
    wrapper.add(clone);
    return wrapper;
  };

  const cached = gltfPrototypeCache.get(url);
  if (cached) {
    return Promise.resolve(buildFittedClone(cached));
  }

  let promise = pendingLoads.get(url);
  if (!promise) {
    promise = new Promise<THREE.Group | null>((resolve) => {
      loader.load(
        url,
        (gltf) => {
          gltfPrototypeCache.set(url, gltf.scene);
          pendingLoads.delete(url);
          resolve(gltf.scene);
        },
        undefined,
        (err) => {
          pendingLoads.delete(url);
          console.warn(`[ALTERIA GLTF] Failed to load "${url}":`, err);
          onError?.(url, err);
          resolve(null);
        },
      );
    });
    pendingLoads.set(url, promise);
  }

  return promise.then((proto) => (proto ? buildFittedClone(proto) : null));
}

export function disposeGltfCache(): void {
  gltfPrototypeCache.forEach((scene) => {
    scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry?.dispose();
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
        else obj.material?.dispose();
      }
    });
  });
  gltfPrototypeCache.clear();
  pendingLoads.clear();
}
