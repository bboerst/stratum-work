import { describe, it, expect } from "vitest";
import { PerfReadyRegistry } from "../perfReady";

function makeHarness() {
  let clock = 100;
  let nextFrame = 1;
  const frames = new Map<number, () => void>();
  const writes: { readyAt: number | null; pending: string[] }[] = [];

  const reg = new PerfReadyRegistry({
    now: () => clock,
    requestFrame: (cb) => {
      const id = nextFrame++;
      frames.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      frames.delete(id);
    },
    writeState: (readyAt, pending) => {
      writes.push({ readyAt, pending: [...pending] });
    },
  });

  const stepFrame = (advanceMs = 16) => {
    clock += advanceMs;
    const pending = [...frames.entries()];
    frames.clear();
    for (const [, cb] of pending) cb();
  };

  return { reg, writes, stepFrame, setClock: (ms: number) => { clock = ms; }, queuedFrames: () => frames.size };
}

describe("PerfReadyRegistry (#362)", () => {
  it("never marks ready before a page gate mounts, even when global gates settle", () => {
    const { reg, writes, stepFrame } = makeHarness();
    const prefill = Symbol("prefill");

    reg.set(prefill, "prefill", false);
    expect(reg.pendingNames()).toEqual(["page", "prefill"]);
    expect(reg.getReadyAt()).toBeNull();

    reg.set(prefill, "prefill", true);
    expect(reg.pendingNames()).toEqual(["page"]);
    stepFrame();
    stepFrame();
    expect(reg.getReadyAt()).toBeNull();
    expect(writes.at(-1)).toEqual({ readyAt: null, pending: ["page"] });
  });

  it("waits for all gates plus two paint frames before signalling ready", () => {
    const { reg, writes, stepFrame, setClock } = makeHarness();
    const prefill = Symbol("prefill");
    const home = Symbol("home");
    const forks = Symbol("forks-tile");

    reg.set(prefill, "prefill", false);
    reg.set(home, "home", false, true);
    reg.set(forks, "forks-tile", false);
    expect(reg.pendingNames()).toEqual(["forks-tile", "home", "prefill"]);

    reg.set(prefill, "prefill", true);
    reg.set(home, "home", true, true);
    expect(reg.pendingNames()).toEqual(["forks-tile"]);

    setClock(1200);
    reg.set(forks, "forks-tile", true);
    expect(reg.pendingNames()).toEqual([]);
    expect(reg.getReadyAt()).toBeNull();

    // First rAF is before paint; still not signalled.
    stepFrame(16);
    expect(reg.getReadyAt()).toBeNull();

    // Second rAF runs after paint; now signalled with the post-paint timestamp.
    stepFrame(16);
    expect(reg.getReadyAt()).toBe(1232);
    expect(writes.at(-1)).toEqual({ readyAt: 1232, pending: [] });
  });

  it("cancels a pending paint confirmation if a new gate registers false between frames", () => {
    const { reg, stepFrame, setClock } = makeHarness();
    const page = Symbol("block-page");
    const lanes = Symbol("block-fork-lanes");

    setClock(500);
    reg.set(page, "block-page", true, true);
    stepFrame(16); // first rAF ran, second rAF queued
    expect(reg.getReadyAt()).toBeNull();

    // Child component mounts in the meantime and registers pending work.
    reg.set(lanes, "block-fork-lanes", false);
    stepFrame(16);
    stepFrame(16);
    expect(reg.getReadyAt()).toBeNull();
    expect(reg.pendingNames()).toEqual(["block-fork-lanes"]);

    // Once the child settles, two more frames complete readiness.
    setClock(900);
    reg.set(lanes, "block-fork-lanes", true);
    stepFrame(16);
    expect(reg.getReadyAt()).toBeNull();
    stepFrame(16);
    expect(reg.getReadyAt()).toBe(932);
  });

  it("resets readiness when a page unmounts or a gate flips back to pending, and handles duplicate gate names", () => {
    const { reg, stepFrame } = makeHarness();
    const page = Symbol("page");
    const stripA = Symbol("blocks-strip");
    const stripB = Symbol("blocks-strip");

    reg.set(page, "home", true, true);
    reg.set(stripA, "blocks-strip", true);
    reg.set(stripB, "blocks-strip", false);
    expect(reg.pendingNames()).toEqual(["blocks-strip"]);

    // Deleting one instance with the same name does not clobber the other.
    reg.delete(stripB);
    stepFrame();
    stepFrame();
    expect(reg.getReadyAt()).not.toBeNull();

    // Unmounting the page gate drops back to pending so a subsequent route must re-signal.
    reg.delete(page);
    expect(reg.getReadyAt()).toBeNull();
    expect(reg.pendingNames()).toEqual(["page"]);
  });

  it("keeps the original readyAt timestamp when unrelated ready gates update", () => {
    const { reg, stepFrame, setClock } = makeHarness();
    const page = Symbol("page");
    const extra = Symbol("extra");

    setClock(300);
    reg.set(page, "visuals-index", true, true);
    stepFrame(16);
    stepFrame(16);
    expect(reg.getReadyAt()).toBe(332);

    setClock(800);
    reg.set(extra, "extra", true);
    stepFrame(16);
    stepFrame(16);
    expect(reg.getReadyAt()).toBe(332);
  });
});
