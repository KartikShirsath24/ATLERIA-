import React, { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import {
  AlteriaViewport,
  CameraMode,
  SelectionPayload,
  ViewportOptions,
} from '../engine/AlteriaViewport';
import { CanonicalBuilding, MaterialSpec } from '../types/architecture';

export interface ThreeCanvasHostHandle {
  setCameraPreset: (preset: CameraMode | 'hero' | 'rear' | 'top' | 'side') => void;
  captureImage: (mimeType?: 'image/png' | 'image/jpeg', quality?: number) => string;
  exportGLB: () => Promise<Blob>;
  exportGLTF: () => Promise<string>;
  exportOBJ: () => string;
}

interface ThreeCanvasHostProps {
  building: CanonicalBuilding;
  customMaterials: MaterialSpec[];
  options: ViewportOptions;
  onSelect?: (payload: SelectionPayload | null) => void;
  className?: string;
}

/**
 * Isolated WebGL host component: mounts Three.js WebGLRenderer once and keeps
 * React state updates completely decoupled from renderer teardown.
 */
export const ThreeCanvasHost = forwardRef<ThreeCanvasHostHandle, ThreeCanvasHostProps>(
  ({ building, customMaterials, options, onSelect, className = '' }, ref) => {
    const mountRef = useRef<HTMLDivElement | null>(null);
    const viewportRef = useRef<AlteriaViewport | null>(null);
    const onSelectRef = useRef(onSelect);
    onSelectRef.current = onSelect;

    useEffect(() => {
      const el = mountRef.current;
      if (!el) return;
      const vp = new AlteriaViewport(el, (payload) => onSelectRef.current?.(payload));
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
