import { z } from 'zod';

export const Point2DSchema = z.object({
  x: z.number().finite(),
  z: z.number().finite(),
});

export const ProvenanceSchema = z.enum(['detected', 'inferred', 'confirmed', 'unknown']);

export const RoomTypeSchema = z.enum([
  'bedroom',
  'living',
  'dining',
  'living_dining',
  'kitchen',
  'bathroom',
  'toilet',
  'balcony',
  'utility',
  'parking',
  'verandah',
  'lounge',
  'staircase',
  'corridor',
  'foyer',
  'unclassified',
  'other',
]);

export const AiFloorAnalysisSchema = z.object({
  buildingType: z.string().min(1),
  architecturalStyle: z.string().min(1),
  notes: z.array(z.string()).default([]),
  scaleWarning: z.string().default('Dimensions inferred proportionally — calibrate scale using one known measurement.'),
  floors: z
    .array(
      z.object({
        name: z.string().min(1),
        level: z.number().int().min(0).max(10),
        rooms: z.array(
          z.object({
            name: z.string().min(1),
            type: RoomTypeSchema,
            x: z.number().finite(),
            z: z.number().finite(),
            width: z.number().positive(),
            depth: z.number().positive(),
            confidence: z.number().min(0).max(1),
            source: ProvenanceSchema,
            notes: z.string().optional(),
            boundary: z.array(Point2DSchema).min(3).optional(),
            dimensionsEstimated: z.boolean().optional(),
          }),
        ),
        openings: z
          .array(
            z.object({
              type: z.enum(['door', 'window', 'sliding_door', 'archway', 'vent', 'gate']),
              label: z.string().optional(),
              roomName: z.string(),
              connectsToRoom: z.string().optional(),
              side: z.enum(['north', 'south', 'east', 'west']),
              offsetRatio: z.number().min(0).max(1).optional(),
              width: z.number().positive(),
              isEntrance: z.boolean().optional(),
              swingDirection: z
                .enum(['inward_left', 'inward_right', 'outward_left', 'outward_right', 'sliding', 'fixed', 'none'])
                .optional(),
              reviewRequired: z.boolean().optional(),
              reviewReason: z.string().optional(),
              confidence: z.number().min(0).max(1),
              source: ProvenanceSchema,
            }),
          )
          .default([]),
        hasStaircase: z.boolean().default(false),
        staircasePosition: z
          .object({
            x: z.number().finite(),
            z: z.number().finite(),
            width: z.number().positive(),
            length: z.number().positive(),
            style: z.enum(['dog_leg', 'straight', 'l_shaped', 'u_shaped']).optional(),
            rotationDeg: z.number().finite().optional(),
          })
          .optional(),
      }),
    )
    .min(1),
});

export type AiFloorAnalysis = z.infer<typeof AiFloorAnalysisSchema>;

export const CreateProjectBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  buildingType: z.string().trim().min(1).max(80).optional(),
  floors: z.number().int().min(1).max(5).optional(),
});

export const AnalyzePlanRequestSchema = z.object({
  projectId: z.string().min(1),
  uploadId: z.string().min(1).optional(),
  imageBase64: z.string().min(20).optional(),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'application/pdf']).optional(),
  analysisBase64: z.string().min(20).optional(),
  analysisMimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']).optional(),
  floorHint: z.enum(['full', 'left_ground_right_first', 'top_ground_bottom_first']).default('full'),
  userInstructions: z.string().max(1500).optional(),
  pdfPage: z.number().int().min(1).max(100).optional(),
  analysisMode: z.enum(['fast', 'balanced', 'detailed']).default('balanced'),
  imageTransformKey: z.string().max(120).optional(),
  forceRefresh: z.boolean().optional(),
});

export const PROMPT_VERSION = 'v4-strict-topology-helium';

export type GeminiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export interface ModelAttemptConfig {
  model: string;
  thinkingLevel: GeminiThinkingLevel;
  timeoutMs: number;
}

export function resolveModelChain(
  mode: 'fast' | 'balanced' | 'detailed',
  opts?: { envModel?: string; envThinkingLevel?: string; defaultTimeoutMs?: number },
): ModelAttemptConfig[] {
  const defaultTimeout = opts?.defaultTimeoutMs ?? 90_000;
  const envModel = opts?.envModel?.trim();
  const envThink = opts?.envThinkingLevel?.trim();
  const validThink = (t?: string): GeminiThinkingLevel | undefined =>
    t === 'minimal' || t === 'low' || t === 'medium' || t === 'high' ? t : undefined;

  if (envModel) {
    const primaryThink = validThink(envThink) ?? (envModel.includes('helium') ? 'high' : 'minimal');
    return [
      { model: envModel, thinkingLevel: primaryThink, timeoutMs: defaultTimeout },
      ...(envModel !== 'gemini-helium'
        ? [{ model: 'gemini-helium', thinkingLevel: 'high' as const, timeoutMs: Math.max(defaultTimeout, 90_000) }]
        : [{ model: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal' as const, timeoutMs: 30_000 }]),
    ];
  }

  if (mode === 'fast') {
    return [
      { model: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal', timeoutMs: Math.min(defaultTimeout, 30_000) },
      { model: 'gemini-helium', thinkingLevel: 'high', timeoutMs: Math.max(defaultTimeout, 90_000) },
    ];
  }

  if (mode === 'detailed') {
    return [
      { model: 'gemini-helium', thinkingLevel: 'high', timeoutMs: Math.max(defaultTimeout, 120_000) },
      { model: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal', timeoutMs: 30_000 },
    ];
  }

  // 'balanced' (default): approved gemini-helium with high thinking, transient fallback to gemini-3.5-flash-lite
  return [
    { model: 'gemini-helium', thinkingLevel: 'high', timeoutMs: Math.max(defaultTimeout, 90_000) },
    { model: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal', timeoutMs: 30_000 },
  ];
}

