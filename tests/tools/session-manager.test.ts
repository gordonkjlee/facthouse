import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "../../src/db/connection.js";


const dbMod = await import("../../src/db/index.js");
const { createSessionManager, withEventLogging } = await import("../../src/tools/session-manager.js");
const { projectRelation } = await import("../../src/sources/resolve.js");

let db: Db;

beforeEach(async () => {
  db = dbMod.openDatabase(":memory:");
  await dbMod.applySchema(db);
});

afterEach(async () => {
  await dbMod.closeDatabase(db);
});

describe("session manager: client conversation project", () => {
  async function projectOf(id: string) {
    const row = (await db.prepare(`SELECT project FROM sessions WHERE id = ?`).get(id)) as
      | { project: string | null }
      | undefined;
    return row;
  }

  it("stamps the client conversation row with the session's project", async () => {
    const manager = createSessionManager(db, "client-conv-1");
    const session = await manager.startSession("claude-code", "c-dev-app", "c-dev-app");
    expect((await projectOf("client-conv-1"))?.project).toBe("c-dev-app");
    // This server's own row stays the latest session.
    expect((await dbMod.getLatestSession(db))?.id).toBe(session.id);
  });

  it("a later transcript pull of the same conversation leaves the key comparable", async () => {
    await createSessionManager(db, "client-conv-5").startSession("claude-code", "c-dev-app", "c-dev-app");
    // Pull fills null only; the stamped key stays and still keys to the group.
    await dbMod.ensureSession(db, { id: "client-conv-5", source_tool: "claude-code", project: "C--dev-app" });
    const stamped = (await projectOf("client-conv-5"))?.project ?? null;
    expect(stamped).toBe("c-dev-app");
    expect(projectRelation(stamped, "C--dev-app")).toBe("same");
  });

  it("a FACTHOUSE_PROJECT label alone does not stamp the conversation row", async () => {
    await createSessionManager(db, "client-conv-6").startSession("claude-code", "atlas");
    expect(await projectOf("client-conv-6")).toBeUndefined();
  });

  it("fills a null project but never changes an existing one", async () => {
    await dbMod.ensureSession(db, { id: "client-conv-2", source_tool: "claude-code", project: null });
    await dbMod.ensureSession(db, { id: "client-conv-3", source_tool: "claude-code", project: "C--dev-web" });
    await createSessionManager(db, "client-conv-2").startSession("claude-code", "c-dev-app", "c-dev-app");
    await createSessionManager(db, "client-conv-3").startSession("claude-code", "c-dev-app", "c-dev-app");
    expect((await projectOf("client-conv-2"))?.project).toBe("c-dev-app");
    expect((await projectOf("client-conv-3"))?.project).toBe("C--dev-web");
  });

  it("writes no client row when there is no project to stamp", async () => {
    await createSessionManager(db, "client-conv-4").startSession("cursor", null);
    expect(await projectOf("client-conv-4")).toBeUndefined();
  });
});

describe("session manager", () => {
  it("starts a session and returns it via getActiveSession", async () => {
    const manager = createSessionManager(db);
    expect(manager.getActiveSession()).toBeNull();

    const session = await manager.startSession("claude-code", "facthouse");
    expect(session.id).toBeTruthy();
    expect(session.source_tool).toBe("claude-code");
    expect(session.project).toBe("facthouse");
    expect(manager.getActiveSession()).toEqual(session);
  });

  it("logEvent creates an event with correct fields", async () => {
    const manager = createSessionManager(db);
    await manager.startSession("cursor", null);

    const event = await manager.logEvent({
      event_type: "message",
      role: "user",
      content: "hello world",
    });

    expect(event.event_type).toBe("message");
    expect(event.role).toBe("user");
    expect(event.content).toBe("hello world");
    expect(event.sequence).toBe(1);
    expect(event.content_type).toBe("text");
    expect(event.speaker).toBeNull();
    expect(event.occurred_at).not.toBeNull();
    expect(
      Math.abs(Date.parse(event.occurred_at!) - Date.parse(event.created_at)),
    ).toBeLessThan(1000);
  });

  it("logEvent auto-increments sequence numbers", async () => {
    const manager = createSessionManager(db);
    await manager.startSession(null, null);

    const e1 = await manager.logEvent({ event_type: "message", role: "user", content: "a" });
    const e2 = await manager.logEvent({ event_type: "message", role: "assistant", content: "b" });
    const e3 = await manager.logEvent({ event_type: "tool_call", role: "assistant", content: "c" });

    expect(e1.sequence).toBe(1);
    expect(e2.sequence).toBe(2);
    expect(e3.sequence).toBe(3);
  });

  it("logEvent stores a named speaker without changing role", async () => {
    const manager = createSessionManager(db);
    await manager.startSession(null, null);

    const event = await manager.logEvent({
      event_type: "message",
      role: "user",
      content: "the grain is bookings",
      speaker: "Alex",
    });

    expect(event.role).toBe("user");
    expect(event.speaker).toBe("Alex");
  });

  it("logEvent updates session last_activity_at", async () => {
    const manager = createSessionManager(db);
    const session = await manager.startSession(null, null);
    const before = session.last_activity_at;

    await manager.logEvent({ event_type: "message", role: "user", content: "hello" });

    const updated = manager.getActiveSession()!;
    expect(updated.last_activity_at >= before).toBe(true);
  });

  it("logEvent throws if no session started", async () => {
    const manager = createSessionManager(db);

    await expect(
      manager.logEvent({ event_type: "message", role: "user", content: "hello" }),
    ).rejects.toThrow(/^The session has not started: .*This line was not saved\./);
  });
});

describe("withEventLogging", () => {
  it("wraps a sync handler and logs tool_call + tool_result", async () => {
    const manager = createSessionManager(db);
    await manager.startSession(null, null);

    const handler = (args: any) => ({
      content: [{ type: "text" as const, text: `result for ${args.query}` }],
    });

    const wrapped = withEventLogging(manager, "search_knowledge", handler);
    const result = await wrapped({ query: "allergies" });

    expect(result.content[0].text).toBe("result for allergies");

    // Should have logged 2 events: tool_call + tool_result
    const events = await dbMod.getEvents(db, manager.getActiveSession()!.id);
    expect(events).toHaveLength(2);
    expect(events[0].event_type).toBe("tool_call");
    expect(events[0].role).toBe("assistant");
    expect(events[1].event_type).toBe("tool_result");
    expect(events[1].role).toBe("tool");
    expect(events[1].metadata).toEqual({ tool: "search_knowledge" });
  });

  it("wraps an async handler", async () => {
    const manager = createSessionManager(db);
    await manager.startSession(null, null);

    const handler = async (args: any) => ({
      content: [{ type: "text" as const, text: "async result" }],
    });

    const wrapped = withEventLogging(manager, "async_tool", handler);
    const result = await wrapped({});

    expect(result.content[0].text).toBe("async result");

    const events = await dbMod.getEvents(db, manager.getActiveSession()!.id);
    expect(events).toHaveLength(2);
  });
});

describe("get_events read tool", () => {
  it("returns events from the current session", async () => {
    const manager = createSessionManager(db);
    await manager.startSession(null, null);

    await manager.logEvent({ event_type: "message", role: "user", content: "hello" });
    await manager.logEvent({ event_type: "message", role: "assistant", content: "hi there" });

    const sessionId = manager.getActiveSession()!.id;
    const events = await dbMod.getEvents(db, sessionId);

    expect(events).toHaveLength(2);
    expect(events[0].content).toBe("hello");
    expect(events[1].content).toBe("hi there");
  });

  it("respects after_sequence for pagination", async () => {
    const manager = createSessionManager(db);
    await manager.startSession(null, null);

    for (let i = 0; i < 5; i++) {
      await manager.logEvent({ event_type: "message", role: "user", content: `msg ${i}` });
    }

    const sessionId = manager.getActiveSession()!.id;
    const page = await dbMod.getEvents(db, sessionId, { after_sequence: 3, limit: 10 });

    expect(page).toHaveLength(2);
    expect(page[0].sequence).toBe(4);
    expect(page[1].sequence).toBe(5);
  });
});
