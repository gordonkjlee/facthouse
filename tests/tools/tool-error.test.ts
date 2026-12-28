/**
 * The one shape a tool answers an error in. The sentence comes first, a
 * detail can never replace it, and the one-argument form is byte-for-byte
 * what every tool answered before details existed.
 */

import { describe, it, expect } from "vitest";
import { toolError } from "../../src/tools/tool-error.js";

describe("toolError", () => {
  it("one argument: exactly {\"error\": sentence}, isError", () => {
    expect(toolError("No session.")).toEqual({
      content: [{ type: "text", text: '{"error":"No session."}' }],
      isError: true,
    });
  });

  it("details follow the sentence", () => {
    const text = toolError("Stopped.", { facts_in: 2, consolidation_id: "c1" }).content[0]!.text;
    expect(text.startsWith('{"error":"Stopped."')).toBe(true);
    expect(JSON.parse(text)).toEqual({ error: "Stopped.", facts_in: 2, consolidation_id: "c1" });
  });

  it("a detail named error cannot replace the sentence", () => {
    const text = toolError("Stopped.", { error: "something else", n: 1 }).content[0]!.text;
    expect(JSON.parse(text)).toEqual({ error: "Stopped.", n: 1 });
    expect(text.startsWith('{"error":"Stopped."')).toBe(true);
  });
});
