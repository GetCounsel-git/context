import { describe, expect, it } from "vite-plus/test";
import { activityStepTarget } from "./activityNavigation.logic";

const list = [..."abcde"].map((id) => ({ id }));

const step = (current: string | null, direction: 1 | -1 | "latest") =>
  activityStepTarget(list, current, direction)?.id ?? null;

describe("activityStepTarget", () => {
  it("steps to the neighbouring update", () => {
    expect(step("b", 1)).toBe("c");
    expect(step("b", -1)).toBe("a");
  });

  it("stops at the ends instead of wrapping", () => {
    expect(step("e", 1)).toBeNull();
    expect(step("a", -1)).toBeNull();
  });

  it("starts from the matching end when nothing is open", () => {
    expect(step(null, 1)).toBe("a");
    expect(step(null, -1)).toBe("e");
    expect(step("zz", 1)).toBe("a");
  });

  it("goes straight to the newest update for latest", () => {
    expect(step("c", "latest")).toBe("a");
    expect(step(null, "latest")).toBe("a");
  });

  it("returns nothing for an empty list", () => {
    expect(activityStepTarget([], null, 1)).toBeNull();
    expect(activityStepTarget([], null, "latest")).toBeNull();
  });
});
