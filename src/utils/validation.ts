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
            // Bounding box remains for compatibility; boundary preserves irregular room geometry.
            x: z.number().finite(),
            z: z.number().finite(),
            width: z.number().positive(),
            depth: z.number().positive(),
            boundary: z.array(Point2DSchema).min(3).optional(),
            confidence: z.number().min(0).max(1),
            source: ProvenanceSchema,
            notes: z.string().optional(),
          }),
        ),
        openings: z
          .array(
            z.object({
              type: z.enum(['door', 'window', 'sliding_door', 'archway', 'vent', 'gate']),
              label: z.string().optional(),
              roomName: z.string(),
              side: z.enum(['north', 'south', 'east', 'west']),
              width: z.number().positive(),
              // Position along the matched wall; 0 = start, 1 = end.
              offsetRatio: z.number().min(0).max(1).optional(),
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
  floorHint: z.enum(['full', 'left_ground_right_first', 'top_ground_bottom_first']).default('full'),
  userInstructions: z.string().max(1500).optional(),
  pdfPage: z.number().int().min(1).max(100).optional(),
});
