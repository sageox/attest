import type { PtyBackend, PtyBackendName } from "./backend.js";
import { loadNodePtyBackend } from "./node-pty.js";
import { loadScriptBackend } from "./script.js";

export type BackendChoice = "auto" | PtyBackendName;

export interface LoadedBackend {
  backend: PtyBackend;
  /** Why `auto` did not pick an installed node-pty; null when it did, when node-pty is not installed, or when the choice was explicit. */
  fallback: string | null;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * node-pty is optional, and Attest never stages optional dependencies into a
 * session VM, so its absence there is the normal case, not news. Only an
 * installed node-pty that failed to load is worth a note.
 */
export function nodePtyIsAbsent(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (
    (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") &&
    /['"]node-pty['"]/.test(reason(error))
  );
}

/** Rejects with every reason a backend was unusable, so the fix is in the message. */
export async function loadBackend(choice: BackendChoice): Promise<LoadedBackend> {
  if (choice === "script") return { backend: loadScriptBackend(), fallback: null };
  try {
    return { backend: await loadNodePtyBackend(), fallback: null };
  } catch (error) {
    if (choice === "node-pty")
      throw new Error(`the node-pty backend is not available: ${reason(error)}`);
    try {
      return {
        backend: loadScriptBackend(),
        fallback: nodePtyIsAbsent(error) ? null : `node-pty did not load: ${reason(error)}`,
      };
    } catch (scriptError) {
      throw new Error(
        `no terminal backend is available: node-pty did not load (${reason(error)}), and ${reason(scriptError)}`,
      );
    }
  }
}
