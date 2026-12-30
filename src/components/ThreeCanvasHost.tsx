import React, { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import {
  AlteriaViewport,
  CameraMode,
  SelectionPayload,
  ViewportOptions,
} from '../engine/AlteriaViewport';
import {
  CameraPreset,
  CanonicalBuilding,
  MaterialSpec,
  RendererHardwareProfile,
  SceneVerificationReport,
} from '../types/architecture';

export interface ThreeCanvasHostHandle {
  setCameraPreset: (preset: CameraMode | 'hero' | 'rear' | 'top' | 'side') => void;
  applyCameraPreset: (cam: CameraPreset) => void;
  getCurrentCameraState: () => {
    position: { x: number; y: number; z: number };
    target: { x: number; y: number; z: number };
    fov: number;
    focalLengthMm: number;
  } | null;
  getHardwareProfile: () => RendererHardwareProfile | null;
  getSceneVerification: () => SceneVerificationReport | null;
  captureImage: (mimeType?: 'image/png' | 'image/jpeg', quality?: number) => string;
  exportGLB: () => Promise<Blob>;
  exportGLTF: () => Promise<string>;
  exportOBJ: () => string;
  loadCustomHdri: (file: File) => Promise<void>;
  resetEnvironment: () => void;
}

interface ThreeCanvasHostProps {
  building: CanonicalBuilding;
  customMaterials: MaterialSpec[];
  options: ViewportOptions;
  onSelect?: (payload: SelectionPayload | null) => void;
  onSceneVerified?: (report: SceneVerificationReport) => void;
  className?: string;
}

/**
 * Isolated WebGL host component: mounts Three.js WebGLRenderer once and keeps
 * React state updates completely decoupled from renderer teardown.
 */
export const ThreeCanvasHost = forwardRef<ThreeCanvasHostHandle, ThreeCanvasHostProps>(
  ({ building, customMaterials, options, onSelect, onSceneVerified, className = '' }, ref) => {
    const mountRef = useRef<HTMLDivElement | null>(null);
    const viewportRef = useRef<AlteriaViewport | null>(null);
    const onSelectRef = useRef(onSelect);
    onSelectRef.current = onSelect;
    const onVerifiedRef = useRef(onSceneVerified);
    onVerifiedRef.current = onSceneVerified;

    useEffect(() => {
      const el = mountRef.current;
      if (!el) return;
      const vp = new AlteriaViewport(
        el,
        (payload) => onSelectRef.current?.(payload),
        (report) => onVerifiedRef.current?.(report),
      );
      viewportRef.current = vp;
      return () => {
        vp.dispose();
        viewportRef.current = null;
      };
    }, []);

    useEffect(() => {
      viewportRef.current?.setBuilding(building, customMaterials, options);
    }, [building, customMaterials, options]);

    useImperativeHandle(ref, () => ({
      setCameraPreset: (preset) => viewportRef.current?.setCameraPreset(preset),
      applyCameraPreset: (cam) => viewportRef.current?.applyCameraPreset(cam),
      getCurrentCameraState: () => viewportRef.current?.getCurrentCameraState() ?? null,
      getHardwareProfile: () => viewportRef.current?.getHardwareProfile() ?? null,
      getSceneVerification: () => viewportRef.current?.getSceneVerification() ?? null,
      captureImage: (mimeType = 'image/png', quality = 0.94) =>
        viewportRef.current?.captureImage(mimeType, quality) ?? '',
      exportGLB: () => {
        if (!viewportRef.current) throw new Error('Viewport unavailable');
        return viewportRef.current.exportGLB();
      },
      exportGLTF: () => {
        if (!viewportRef.current) throw new Error('Viewport unavailable');
        return viewportRef.current.exportGLTF();
      },
      exportOBJ: () => {
        if (!viewportRef.current) throw new Error('Viewport unavailable');
        return viewportRef.current.exportOBJ();
      },
      loadCustomHdri: (file: File) => {
        if (!viewportRef.current) throw new Error('Viewport unavailable');
        return viewportRef.current.loadCustomHdri(file);
      },
      resetEnvironment: () => {
        viewportRef.current?.resetEnvironment();
      },
    }));

    return (
      <div
        ref={mountRef}
        className={`relative h-full w-full overflow-hidden bg-[#131720] ${className}`}
        data-testid="alteria-3d-viewport"
      />
    );
  },
);

ThreeCanvasHost.displayName = 'ThreeCanvasHost';
