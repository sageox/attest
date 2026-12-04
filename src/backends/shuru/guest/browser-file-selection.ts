import type { GuestCdpSession } from "./stagehand-launch.js";

/** Keeps the matched node id from validation through selection, so a rerender
 *  cannot retarget another input. */
export async function setBrowserInputFile(
  session: GuestCdpSession,
  selector: string,
  file: string,
  signal: AbortSignal,
): Promise<void> {
  async function send<T>(method: string, params?: object): Promise<T> {
    signal.throwIfAborted();
    try {
      if (!session.send) throw new Error("unsupported");
      const result = await session.send<T>(method, params);
      signal.throwIfAborted();
      return result;
    } catch {
      signal.throwIfAborted();
      throw new Error("web.setInputFiles browser target is unavailable or selector is invalid");
    }
  }
  const { root } = await send<{ root: { nodeId: number } }>("DOM.getDocument");
  const { nodeIds } = await send<{ nodeIds: number[] }>("DOM.querySelectorAll", {
    nodeId: root.nodeId,
    selector,
  });
  if (nodeIds.length !== 1)
    throw new Error(`web.setInputFiles expected exactly one file input; found ${nodeIds.length}`);
  const nodeId = nodeIds[0];
  const { node } = await send<{ node: { nodeName: string; attributes?: string[] } }>(
    "DOM.describeNode",
    { nodeId },
  );
  const attributes = new Map<string, string>();
  const attrs = node.attributes ?? [];
  for (let i = 0; i < attrs.length; i += 2) {
    attributes.set(attrs[i], attrs[i + 1]);
  }
  if (
    node.nodeName !== "INPUT" ||
    attributes.get("type")?.toLowerCase() !== "file" ||
    attributes.has("webkitdirectory")
  ) {
    throw new Error(
      "web.setInputFiles target must be an input[type=file] without directory selection",
    );
  }
  await send("DOM.setFileInputFiles", { nodeId, files: [file] });
}
