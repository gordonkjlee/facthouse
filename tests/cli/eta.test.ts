import { describe, it, expect } from "vitest";
import { ChunkEta, RateEta, formatEta } from "../../src/cli/eta.js";

describe("ChunkEta", () => {
  it("hides ETA until three model chunks", () => {
    const eta = new ChunkEta();
    eta.noteModelChunk(1000, 50);
    eta.noteModelChunk(1000, 50);
    expect(eta.etaMs(100)).toBeNull();
    eta.noteModelChunk(1000, 50);
    expect(eta.etaMs(150)).toBe(3000);
  });

  it("uses only the last eight samples", () => {
    const eta = new ChunkEta();
    for (let i = 0; i < 8; i++) eta.noteModelChunk(10_000, 50);
    for (let i = 0; i < 8; i++) eta.noteModelChunk(1000, 50);
    expect(eta.etaMs(50)).toBe(1000);
  });

  it("noteBatch uses the same estimator in fact units", () => {
    const eta = new ChunkEta();
    eta.noteModelChunk(10_000, 50);
    eta.reset();
    eta.noteBatch(1000, 128);
    eta.noteBatch(1000, 128);
    expect(eta.etaMs(5802)).toBeNull();
    eta.noteBatch(1000, 128);
    expect(eta.etaMs(5802)).toBe(Math.round((5802 / 128) * 1000));
  });

  it("formatEta is seconds, minutes, or hours and minutes", () => {
    expect(formatEta(1000)).toBe("1s");
    expect(formatEta(60_000)).toBe("1m");
    expect(formatEta(59 * 60_000)).toBe("59m");
    expect(formatEta(140 * 60_000)).toBe("2h 20m");
    expect(formatEta(120 * 60_000)).toBe("2h");
  });
});

describe("RateEta", () => {
  it("stays silent until five events and twenty seconds", () => {
    const eta = new RateEta();
    for (let i = 1; i <= 4; i++) eta.note(i, i * 10_000);
    expect(eta.etaMs(100, 40_000)).toBeNull();
    eta.note(5, 50_000);
    expect(eta.etaMs(100, 50_000)).not.toBeNull();

    const quick = new RateEta();
    for (let i = 1; i <= 10; i++) quick.note(i, i * 100);
    expect(quick.etaMs(100, 1000)).toBeNull();
  });

  it("is the recent rate: four seconds a fact, 100 left, about 400 seconds", () => {
    const eta = new RateEta();
    for (let i = 0; i <= 10; i++) eta.note(i, i * 4000);
    expect(eta.etaMs(100, 40_000)).toBe(400_000);
  });

  it("grows while the step stalls", () => {
    const eta = new RateEta();
    for (let i = 0; i <= 10; i++) eta.note(i, i * 4000);
    const now = eta.etaMs(100, 40_000)!;
    const later = eta.etaMs(100, 80_000)!;
    expect(later).toBeGreaterThan(now);
  });

  it("reset forgets the step", () => {
    const eta = new RateEta();
    for (let i = 0; i <= 10; i++) eta.note(i, i * 4000);
    eta.reset();
    expect(eta.etaMs(100, 40_000)).toBeNull();
  });
});
