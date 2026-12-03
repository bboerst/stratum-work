import { afterEach, describe, expect, it, vi } from "vitest";
import { showDetailsOnPhone } from "@/lib/showDetailsOnPhone";

function withWidth(phone: boolean) {
  vi.stubGlobal("window", { matchMedia: (q: string) => ({ matches: phone && q === "(max-width: 767px)" }) });
}
const panel = () => ({ scrollIntoView: vi.fn() }) as unknown as HTMLElement & { scrollIntoView: ReturnType<typeof vi.fn> };

describe("showDetailsOnPhone (#391)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("brings the details panel's top into view when it opens on a phone", () => {
    withWidth(true);
    const el = panel();
    showDetailsOnPhone(el);
    expect(el.scrollIntoView).toHaveBeenCalledWith({ block: "start" });
  });

  it("leaves the page alone on wider screens, where the panel is beside the table", () => {
    withWidth(false);
    const el = panel();
    showDetailsOnPhone(el);
    expect(el.scrollIntoView).not.toHaveBeenCalled();
  });

  it("does nothing when the panel unmounts", () => {
    withWidth(true);
    expect(() => showDetailsOnPhone(null)).not.toThrow();
  });
});
