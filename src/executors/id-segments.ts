// Which path segments name a record rather than a screen. Pure and
// isomorphic: capture templates routes with it, and the device comparison
// reads ids from control names with the same rule.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX = /^[0-9a-f]{12,}$/i;
const TOKEN = /^[A-Za-z0-9_-]{16,}$/;

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Whether a path segment names one record rather than one screen. Digits are
 * required for the hex and token shapes so that long words and slugs
 * (`violet-signs-up`, `onboarding`) keep the route readable.
 */
function idLike(segment: string): boolean {
  const value = decodeSegment(segment);
  if (value === "") return false;
  if (/^\d+$/.test(value) || UUID.test(value) || value.includes("@")) return true;
  if (!/\d/.test(value)) return false;
  return LONG_HEX.test(value) || (TOKEN.test(value) && /[A-Za-z]/.test(value));
}

// Type-prefixed ids (team_<id>, pln_<uuid>). The body floor of 6 keeps
// word pairs like v2_app out; requiring a digit keeps access_tokens out.
const PREFIXED = /^([a-z][a-z0-9]{0,11})_([a-z0-9][a-z0-9-]{5,})$/;

/**
 * The segment as the map stores it. A type-prefixed id keeps its type
 * (`team_:id`), which lets a consumer of the map recognize the same type's
 * ids that have no digit.
 */
export function templateSegment(segment: string): string {
  const prefixed = PREFIXED.exec(decodeSegment(segment));
  if (prefixed !== null && /\d/.test(prefixed[2])) return `${prefixed[1]}_:id`;
  return idLike(segment) ? ":id" : segment;
}
