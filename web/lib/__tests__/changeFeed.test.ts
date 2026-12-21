import { describe, expect, it } from "vitest";
import { TemplateChangeType as T } from "@/utils/templateChangeDetection";
import { ageText, changeEvent, changeLabels, pushEvents } from "../changeFeed";

describe("change labels", () => {
  it("short lowercase labels, each once, the transaction set first; full names for the hover", () => {
    const l = changeLabels([T.OP_RETURN_RSK, T.MERKLE_BRANCHES, T.AUXPOW_HASH, T.AUXPOW_NONCE, T.CLEAN_JOBS]);
    expect(l.map(x => x.short)).toEqual(["tx", "clean", "auxpow", "rsk"]);
    expect(l.find(x => x.short === "auxpow")!.full).toBe("AuxPOW hash updated; AuxPOW nonce changed");
  });
  it("leaves out per-job noise and our own connection's new session", () => {
    expect(changeLabels([T.NTIME, T.SCRIPTSIG_DATA, T.COINBASE_OUTPUT_VALUE, T.SESSION, T.OP_RETURN_OCB1])).toEqual([]);
  });
  it("names the merge-mined chains by short names", () => {
    expect(changeLabels([T.OP_RETURN_SYSCOIN, T.OP_RETURN_COREDAO, T.OP_RETURN_HATHOR, T.OP_RETURN_EXSAT, T.OP_RETURN_STACKS, T.VERSION]).map(x => x.short))
      .toEqual(["version", "coredao", "exsat", "hathor", "stacks", "sys"]);
  });
});

describe("change events", () => {
  const compared = (changeTypes: T[]) => ({ status: "compared" as const, changeTypes });
  it("only a compared template with a visible change adds a row", () => {
    expect(changeEvent("k", "F", 1, compared([T.MERKLE_BRANCHES]))).toEqual({ key: "k", feed: "F", at: 1, labels: [{ short: "tx", full: "Transaction merkle branches changed" }] });
    expect(changeEvent("k", "F", 1, compared([T.NTIME]))).toBeNull();
    expect(changeEvent("k", "F", 1, compared([]))).toBeNull();
    for (const status of ["first", "gap", "otherConnection", "outOfOrder"] as const) {
      expect(changeEvent("k", "F", 1, { status, changeTypes: [T.MERKLE_BRANCHES] })).toBeNull();
    }
  });
  it("keeps the newest, newest first, each template once", () => {
    const e = (key: string, at: number) => ({ key, feed: "F", at, labels: [] });
    const list = pushEvents([e("a", 1), e("b", 3)], [e("c", 2), e("b", 3), e("d", 5)], 3);
    expect(list.map(x => x.key)).toEqual(["d", "b", "c"]);
  });
  it("ages tick in seconds", () => {
    expect(ageText(1000, 1500)).toBe("now");
    expect(ageText(1000, 4200)).toBe("3s");
    expect(ageText(0, 125_000)).toBe("2m");
  });
});
