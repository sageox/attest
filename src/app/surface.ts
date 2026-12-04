import { z } from "zod";
import { surfaceIdSchema } from "../contracts/run-spec.js";

// A surface is an address space (a verb namespace and its access policy), not
// machinery. It never installs an executor: every dispatched action names its
// executor, independent of the verb's surface.

export type SurfaceId = string;

export const SURFACE_VISIBILITIES = ["scenario", "internal"] as const;
export const SURFACE_CALLERS = ["runspec", "runner", "system"] as const;

export interface SurfaceDefinition<S extends SurfaceId = SurfaceId> {
  kind: "attest.surface";
  id: S;
  title?: string;
  visibility?: (typeof SURFACE_VISIBILITIES)[number];
  allowedCallers?: Array<(typeof SURFACE_CALLERS)[number]>;
}

/**
 * App-owned handle to a registered surface. Driver registration accepts only
 * this, so a verb namespace cannot be addressed by a bare string.
 */
export interface SurfaceRef<S extends SurfaceId = SurfaceId> {
  readonly kind: "attest.surfaceRef";
  readonly id: S;
}

// The id uses the same grammar RunSpec addresses do, so a surface a RunSpec
// could never name is rejected at finalize.
export const surfaceDefinitionSchema = z.strictObject({
  kind: z.literal("attest.surface"),
  id: surfaceIdSchema,
  title: z.string().min(1).optional(),
  visibility: z.enum(SURFACE_VISIBILITIES).optional(),
  allowedCallers: z.array(z.enum(SURFACE_CALLERS)).optional(),
});

export interface DefineSurfaceInput<S extends SurfaceId> {
  id: S;
  title?: string;
  visibility?: (typeof SURFACE_VISIBILITIES)[number];
  allowedCallers?: Array<(typeof SURFACE_CALLERS)[number]>;
}

/** Builds a surface definition. Pure data; validation happens at finalize. */
export function defineSurface<S extends SurfaceId>(
  input: DefineSurfaceInput<S>,
): SurfaceDefinition<S> {
  return {
    kind: "attest.surface",
    id: input.id,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    ...(input.allowedCallers !== undefined ? { allowedCallers: input.allowedCallers } : {}),
  };
}
