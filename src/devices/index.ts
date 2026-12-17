// The device-judging seam the CLI imports (it may only import barrels). The
// contract re-exports are here so the CLI needs no deep contracts import.

export { DEVICE_PROFILE_NAMES } from "../contracts/device-profile.js";
export {
  type BaselineFile,
  CHROME_PAGE,
  GATE_NOT_JUDGED_REASONS,
} from "../contracts/inventory.js";
export {
  BASELINE_FILENAME,
  BaselineError,
  baselinePathIn,
  readBaseline,
  shrinkBaseline,
  writeBaseline,
} from "./baseline.js";
export { judgeDevices, notJudgedReason } from "./uncovered.js";
