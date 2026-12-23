/**
 * The one shape a tool answers an error in: `{"error": "<sentence>"}` as
 * text, with `isError`. An assistant reads the sentence; a client parses one
 * shape whichever tool answered.
 */

export type ToolErrorResult = { content: Array<{ type: "text"; text: string }>; isError: true };

export function toolError(message: string): ToolErrorResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
}
