import http from "node:http";
import { describe, it, expect } from "vitest";
import { BASE_HEIGHT } from "../fixture";
import { createRunFixture, parseArgs, startReplay } from "../run";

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
});

describe("parseArgs", () => {
  it("uses defaults and parses flags", () => {
    const o = parseArgs(["--pages", "/,/timing", "--runs", "5", "--connections-all"], {});
    expect(o.pages).toEqual(["/", "/timing"]);
    expect(o.runs).toBe(5);
    expect(o.connectionsAll).toBe(true);
  });

  it("rejects unknown flags", () => {
    expect(() => parseArgs(["--unknown"], {})).toThrow(/unknown argument/);
  });
});
