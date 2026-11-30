import { describe, expect, it } from "vitest";

import { parseCapacityInput } from "./capacity";

describe("parseCapacityInput", () => {
  it("accepts human readable sizes", () => {
    expect(parseCapacityInput("20G")).toBe(20 * 1024 ** 3);
    expect(parseCapacityInput("20GiB")).toBe(20 * 1024 ** 3);
    expect(parseCapacityInput("20GB")).toBe(20 * 1000 ** 3);
    expect(parseCapacityInput("500M")).toBe(500 * 1024 ** 2);
    expect(parseCapacityInput("1024")).toBe(1024);
  });

  it("rejects invalid values", () => {
    expect(() => parseCapacityInput("abc")).toThrow(/容量格式/u);
    expect(() => parseCapacityInput("0G")).toThrow(/容量格式/u);
  });
});
