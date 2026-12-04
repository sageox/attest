// Bound each phase so a stuck invocation or resource cannot block deletion.
export const DISPOSE_DRAIN_HARD_CAP_MS = 60 * 1000;
// Preparation waits for the invocation queue and then resource teardown.
// Ten seconds beyond both caps allows the final response and artifact listing.
export const PREPARE_TRANSPORT_TIMEOUT_MS = 2 * DISPOSE_DRAIN_HARD_CAP_MS + 10_000;
