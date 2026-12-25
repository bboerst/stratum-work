import http from "node:http";
import { describe, it, expect, vi } from "vitest";
import { BASE_HEIGHT } from "../fixture";
import {
  createRunFixture,
  DEFAULT_READY_TIMEOUT_S,
  parseArgs,
  splitLongTasks,
  startReplay,
  waitForPageReady,
  type ReadyPage,
} from "../run";

describe("createRunFixture (#442)", () => {
  it("gives every run the exact same prefill count and heights regardless of wall-clock drift", () => {
    const t0 = 1_800_000_000.37;
    const f1 = createRunFixture(t0);
    const f2 = createRunFixture(t0 + 180.82);

    const p1 = f1.prefill(t0 + 0.5);
    const p2 = f2.prefill(t0 + 180.82 + 0.5);
    expect(p1.tip.height).toBe(BASE_HEIGHT);
    expect(p2.tip.height).toBe(BASE_HEIGHT);
    expect(p1.heights).toEqual([BASE_HEIGHT + 1, BASE_HEIGHT, BASE_HEIGHT - 1]);
    expect(p2.heights).toEqual(p1.heights);
    expect(p1.templates).toHaveLength(930);
    expect(p2.templates).toHaveLength(p1.templates.length);
  });

  it("stays away from the 50 s prefill grid boundary across sub-second page-load timing", () => {
    const t0 = 1_800_000_000.01;
    const f = createRunFixture(t0);
    for (const offsetS of [0, 0.25, 0.75, 1.5, 5, 20]) {
      expect(f.prefill(t0 + offsetS).templates).toHaveLength(930);
    }
  });

  it("resets PRNG and sequence state between runs", () => {
    const t0 = 1_800_000_000;
    const a = createRunFixture(t0).template(0, BASE_HEIGHT + 1, t0);
    const b = createRunFixture(t0).template(0, BASE_HEIGHT + 1, t0);
    expect(a).toEqual(b);
  });
});

describe("startReplay (#442)", () => {
  it("clears sentLog and connectionLog when the client disconnects so the next prefill sees no stale height", async () => {
    const now = Date.now() / 1000;
    const fx = createRunFixture(now);
    const replay = await startReplay(fx, 40, 0.05);
    try {
      // Connect an SSE client with connections=all and wait until the halfway block burst (tip + 2) has been sent.
      await new Promise<void>((resolve, reject) => {
        const req = http.get(`${replay.url}?connections=all`, (res) => {
          let buf = "";
          res.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            if (buf.includes(`"height":${BASE_HEIGHT + 2}`)) {
              req.destroy();
              res.destroy();
              resolve();
            }
          });
          res.on("error", () => resolve());
        });
        req.on("error", (err) => {
          if ((err as NodeJS.ErrnoException).code === "ECONNRESET") resolve();
          else reject(err);
        });
      });
      // Give the local socket close event a tick to reach the server.
      await new Promise((r) => setTimeout(r, 50));

      const afterClose = Date.now() / 1000 + 2;
      const body = replay.history(afterClose, true);
      expect(body.templates.some((t) => t.height === BASE_HEIGHT + 2)).toBe(false);
      expect(body.templates).toHaveLength(930);
      expect("connections" in body ? body.connections : []).toEqual([]);
    } finally {
      replay.close();
    }
  });
  it("holds the halfway block burst until startStreamWindow() when waitForStreamStart is set (#362)", async () => {
    const now = Date.now() / 1000;
    const fx = createRunFixture(now);
    const replay = await startReplay(fx, 40, 0.05, { waitForStreamStart: true });
    try {
      const seenHeights: number[] = [];
      let streamStarted = false;
      await new Promise<void>((resolve, reject) => {
        const req = http.get(replay.url, (res) => {
          let buf = "";
          res.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const parts = buf.split("\n\n");
            buf = parts.pop() ?? "";
            for (const part of parts) {
              if (!part.startsWith("data: ")) continue;
              const msg = JSON.parse(part.slice(6)) as { height?: number };
              if (typeof msg.height === "number") seenHeights.push(msg.height);
            }
            if (seenHeights.includes(BASE_HEIGHT + 2)) {
              req.destroy();
              res.destroy();
              resolve();
            }
          });
          res.on("error", () => resolve());
        });
        req.on("error", (err) => {
          if ((err as NodeJS.ErrnoException).code === "ECONNRESET") resolve();
          else reject(err);
        });
        // Wait 120 ms (> blockAfterS=50ms) before starting the stream window: no tip+2 block should arrive yet.
        setTimeout(() => {
          expect(seenHeights.length).toBeGreaterThan(0);
          expect(seenHeights.includes(BASE_HEIGHT + 2)).toBe(false);
          streamStarted = true;
          replay.startStreamWindow();
        }, 120);
      });
      expect(streamStarted).toBe(true);
      expect(seenHeights.includes(BASE_HEIGHT + 2)).toBe(true);
    } finally {
      replay.close();
    }
  });
});

describe("waitForPageReady (#362)", () => {
  function mockPage(overrides: Partial<ReadyPage>): ReadyPage {
    return {
      waitForSelector: vi.fn().mockResolvedValue({}),
      evaluate: vi.fn().mockResolvedValue(true),
      waitForFunction: vi.fn().mockResolvedValue({}),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
  }

  it("waits for the page-ready signal when header[data-topbar][data-perf-signal] is present", async () => {
    const waitForFunction = vi.fn().mockResolvedValue({});
    const waitForTimeout = vi.fn().mockResolvedValue(undefined);
    const evaluate = vi.fn()
      .mockResolvedValueOnce(true) // hasSignal
      .mockResolvedValueOnce(2345.6); // window.__perf.ready
    const page = mockPage({ evaluate, waitForFunction, waitForTimeout });

    const res = await waitForPageReady(page, "http://127.0.0.1:3100/timing", {
      settleSeconds: 5,
      readyTimeoutSeconds: 20,
    });
    expect(res).toEqual({ mode: "signal", readyMs: 2345.6 });
    expect(waitForFunction).toHaveBeenCalledWith(expect.any(Function), undefined, { timeout: 20_000 });
    expect(waitForTimeout).not.toHaveBeenCalled();
  });

  it("falls back to fixed settleSeconds on pre-#362 builds without data-perf-signal", async () => {
    const waitForFunction = vi.fn().mockResolvedValue({});
    const waitForTimeout = vi.fn().mockResolvedValue(undefined);
    const evaluate = vi.fn()
      .mockResolvedValueOnce(false) // hasSignal
      .mockResolvedValueOnce(5040); // performance.now()
    const page = mockPage({ evaluate, waitForFunction, waitForTimeout });

    const res = await waitForPageReady(page, "http://127.0.0.1:3102/timing", {
      settleSeconds: 5,
      readyTimeoutSeconds: 20,
    });
    expect(res).toEqual({ mode: "settle-fallback", readyMs: 5040 });
    expect(waitForTimeout).toHaveBeenCalledWith(5000);
    expect(waitForFunction).not.toHaveBeenCalled();
  });

  it("fails with clear pending-gate diagnostics when a page never reaches ready within readyTimeoutSeconds", async () => {
    const evaluate = vi.fn()
      .mockResolvedValueOnce(true) // hasSignal
      .mockResolvedValueOnce({ attr: "pending", pending: ["forks-tile", "prefill"], elapsedMs: 15012 });
    const page = mockPage({
      evaluate,
      waitForFunction: vi.fn().mockRejectedValue(new Error("Timeout 15000ms exceeded")),
    });

    await expect(
      waitForPageReady(page, "http://127.0.0.1:3100/", { settleSeconds: 5, readyTimeoutSeconds: 15 }),
    ).rejects.toThrow(
      'http://127.0.0.1:3100/ did not reach page-ready within 15s (data-perf-ready="pending", pending=[forks-tile, prefill], elapsed=15012ms)',
    );
  });

  it("fails clearly when header[data-topbar] never renders", async () => {
    const page = mockPage({
      waitForSelector: vi.fn().mockRejectedValue(new Error("Timeout")),
    });
    await expect(
      waitForPageReady(page, "http://127.0.0.1:3100/broken", { settleSeconds: 5, readyTimeoutSeconds: 15 }),
    ).rejects.toThrow("http://127.0.0.1:3100/broken did not render header[data-topbar]");
  });
});

describe("splitLongTasks (#362)", () => {
  it("keeps pre-fill long tasks inside the load window regardless of whether pre-fill lands before or after 5 s", () => {
    // Same work shifted from 4.6 s (ready at 4.8 s) to 5.4 s (ready at 5.6 s): with a ready boundary both classify
    // identically (2 load tasks, 1 stream task), whereas a fixed 5 s cut would have moved the pre-fill task across.
    const early = splitLongTasks([[1200, 90], [4600, 180], [9000, 65]], 4800);
    const late = splitLongTasks([[1200, 90], [5400, 180], [9800, 65]], 5600);
    expect(early).toEqual({ loadLt: [90, 180], streamLt: [65] });
    expect(late).toEqual(early);
  });
});

describe("parseArgs", () => {
  it("uses defaults and parses flags", () => {
    const o = parseArgs(["--pages", "/,/timing", "--runs", "5", "--ready-timeout", "45", "--connections-all"], {});
    expect(o.pages).toEqual(["/", "/timing"]);
    expect(o.runs).toBe(5);
    expect(o.readyTimeoutSeconds).toBe(45);
    expect(o.connectionsAll).toBe(true);
    expect(parseArgs([], {}).readyTimeoutSeconds).toBe(DEFAULT_READY_TIMEOUT_S);
  });

  it("rejects unknown flags and invalid timeouts", () => {
    expect(() => parseArgs(["--unknown"], {})).toThrow(/unknown argument/);
    expect(() => parseArgs(["--ready-timeout", "0"], {})).toThrow(/--ready-timeout/);
    expect(() => parseArgs(["--settle", "-1"], {})).toThrow(/--settle/);
  });

  it("parses --shard and rejects invalid shard specs", () => {
    expect(parseArgs(["--shard", "2/4"], {}).shard).toEqual({ index: 2, total: 4 });
    expect(parseArgs([], {}).shard).toBeUndefined();
    expect(() => parseArgs(["--shard", "0/4"], {})).toThrow(/--shard/);
    expect(() => parseArgs(["--shard", "5/4"], {})).toThrow(/--shard/);
    expect(() => parseArgs(["--shard"], {})).toThrow(/--shard/);
  });
});
