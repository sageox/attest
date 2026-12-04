// Throws a named error at the call site; the repo's lint bans non-null
// assertions.
export function must<T>(value: T | undefined | null, label = "value"): T {
  if (value === undefined || value === null) {
    throw new Error(`expected ${label} to be defined`);
  }
  return value;
}
