/**
 * Returns the cap, `undefined` when neither source is set, or an error message.
 * Strict on purpose: coercing `8x` to 8 or `0` to "unlimited" would run a
 * different parallelism than the one asked for.
 */
export function parseSessionCap(
  flag: string | undefined,
  env: string | undefined,
): number | string | undefined {
  const [raw, source] =
    flag !== undefined
      ? [flag, "--sessions"]
      : env !== undefined && env.trim() !== ""
        ? [env.trim(), "ATTEST_SESSIONS"]
        : [undefined, ""];
  if (raw === undefined) return undefined;
  const cap = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(cap) || cap < 1) {
    return `${source} "${raw}" must be a positive integer`;
  }
  return cap;
}
