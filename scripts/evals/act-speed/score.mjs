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
