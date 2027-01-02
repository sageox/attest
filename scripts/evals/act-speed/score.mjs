// Verdicts keep a wrong click apart from a miss on purpose: a miss fails the
// step loudly, a wrong click lets a test pass against the wrong control.

const norm = (s) => String(s).replace(/\s+/g, " ").trim().toLowerCase();

export function scoreAct(expected, log) {
  const touched = [...new Set(log.map((e) => e.t))];
  if (expected === "refuse") {
    return { outcome: touched.length === 0 ? "correct" : "wrong_click", touched };
  }
  if (touched.length === 0) return { outcome: "miss", touched };
  if (touched.some((t) => t !== expected.t)) return { outcome: "wrong_click", touched };
  if (expected.value !== undefined) {
    const last = log.filter((e) => e.type === "input").at(-1);
    if (last === undefined || last.value !== expected.value)
      return { outcome: "wrong_value", touched };
  }
  return { outcome: "correct", touched };
}

// One comparable form for a whole extracted object: text compared loosely,
// list order ignored, and a key that is null the same as a key left out.
function canonical(value) {
  if (typeof value === "string") return norm(value);
  if (Array.isArray(value)) return value.map(canonical).sort((a, b) => (a < b ? -1 : 1));
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  return JSON.stringify(
    Object.keys(value)
      .filter((key) => value[key] !== null && value[key] !== undefined)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

/** A task with its own schema: the whole object must match. */
export function scoreObject(expected, answer) {
  const want = expected.answer;
  const none = answer === null || answer === undefined;
  if (want === null) return { outcome: none ? "correct" : "wrong_value" };
  if (none) return { outcome: "miss" };
  return { outcome: canonical(answer) === canonical(want) ? "correct" : "wrong_value" };
}

export function scoreExtract(expected, answer) {
  const want = expected.answer;
  if (want === null)
    return { outcome: answer === null || answer === undefined ? "correct" : "wrong_value" };
  if (answer === null || answer === undefined) return { outcome: "miss" };
  if (Array.isArray(want)) {
    const same =
      Array.isArray(answer) &&
      answer.length === want.length &&
      [...answer].map(norm).sort().join("|") === [...want].map(norm).sort().join("|");
    return { outcome: same ? "correct" : "wrong_value" };
  }
  if (typeof want === "number") return { outcome: answer === want ? "correct" : "wrong_value" };
  return { outcome: norm(answer) === norm(want) ? "correct" : "wrong_value" };
}
