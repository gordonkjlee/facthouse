/**
 * The one shape a tool answers an error in: `{"error": "<sentence>"}` as
 * text, with `isError`. An assistant reads the sentence; a client parses one
 * shape whichever tool answered. Fields that say more (what a stopped run had
 * finished) follow the sentence in the same object; they never replace it.
 */

export type ToolErrorResult = { content: Array<{ type: "text"; text: string }>; isError: true };

export function toolError(message: string, details?: Record<string, unknown>): ToolErrorResult {
  return {
    // The sentence first, then what follows it; a detail never replaces it.
    content: [{ type: "text", text: JSON.stringify(Object.assign({ error: message }, details, { error: message })) }],
    isError: true,
  };
}
