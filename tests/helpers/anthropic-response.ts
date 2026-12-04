/** Synthetic provider boundary response; never semantic-quality evidence. */
export function anthropicResponse(text: string, overrides: Record<string, unknown> = {}): Response {
  return Response.json({
    id: "msg_synthetic",
    type: "message",
    role: "assistant",
    model: "claude-haiku-4-5-20251001",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 120, output_tokens: 24, cache_read_input_tokens: 40 },
    ...overrides,
  });
}
