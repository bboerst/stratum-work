import http from "node:http";
import { describe, it, expect } from "vitest";
import { BASE_HEIGHT } from "../fixture";
import { createRunFixture, hasRedesignHtml, parseArgs, startReplay, verifyRedesign } from "../run";
import { markdown, type PageMetrics, type Results } from "../report";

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

describe("parseArgs & redesign checks (#455)", () => {
  it("defaults redesign from ENABLE_REDESIGN and lets --redesign / --no-redesign override it", () => {
    expect(parseArgs([], {}).redesign).toBe(false);
    expect(parseArgs([], { ENABLE_REDESIGN: "false" }).redesign).toBe(false);
    expect(parseArgs([], { ENABLE_REDESIGN: "true" }).redesign).toBe(true);
    expect(parseArgs([], { ENABLE_REDESIGN: "TRUE" }).redesign).toBe(true);
    expect(parseArgs(["--redesign"], {}).redesign).toBe(true);
    expect(parseArgs(["--no-redesign"], { ENABLE_REDESIGN: "true" }).redesign).toBe(false);
  });

  it("detects data-redesign on the root <html> element", () => {
    expect(hasRedesignHtml('<!DOCTYPE html><html lang="en" data-redesign=""><head></head></html>')).toBe(true);
    expect(hasRedesignHtml('<html data-redesign lang="en"></html>')).toBe(true);
    expect(hasRedesignHtml('<!DOCTYPE html><html lang="en"><head></head></html>')).toBe(false);
    expect(hasRedesignHtml('<!DOCTYPE html><html lang="en"><body>data-redesign</body></html>')).toBe(false);
  });

  it("verifyRedesign passes on redesigned HTML and rejects classic HTML or HTTP errors", async () => {
    const fakeFetch = (status: number, body: string): typeof fetch =>
      (async () => new Response(body, { status })) as unknown as typeof fetch;

    await expect(
      verifyRedesign("http://127.0.0.1:3100", fakeFetch(200, '<!DOCTYPE html><html lang="en" data-redesign=""></html>'))
    ).resolves.toBeUndefined();

    await expect(
      verifyRedesign("http://127.0.0.1:3100", fakeFetch(200, '<!DOCTYPE html><html lang="en"></html>'))
    ).rejects.toThrow(/ENABLE_REDESIGN=true/);

    await expect(
      verifyRedesign("http://127.0.0.1:3100", fakeFetch(500, "boom"))
    ).rejects.toThrow(/500/);
  });

  it("notes redesign in the markdown report header only when enabled", () => {
    const page: PageMetrics = {
      loadScriptS: 1, loadLongestTaskMs: 100, loadLongTasksMs: 100, streamCpuPct: 10, streamLongTasks: 0,
      streamLongestTaskMs: 0, fps: 60, heapMB: 6, heapGrowthMB: 0, domNodes: 500,
    };
    const make = (redesign?: boolean): Results => ({
      options: { runs: 3, cpu: 4, settleSeconds: 5, streamSeconds: 30, rate: 10, ...(redesign !== undefined ? { redesign } : {}) },
      pages: { "/": page },
    });
    expect(markdown(make(true))).toContain("; redesign)");
    expect(markdown(make(false))).not.toContain("redesign");
    expect(markdown(make())).not.toContain("redesign");
  });
});
