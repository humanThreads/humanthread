import { describe, expect, it } from "vitest";

import { parseKubernetesQuantity } from "./quantity";

describe("parseKubernetesQuantity", () => {
  it("parses binary and decimal units", () => {
    expect(parseKubernetesQuantity("10Gi")).toBe(10 * 1024 ** 3);
    expect(parseKubernetesQuantity("500Mi")).toBe(500 * 1024 ** 2);
    expect(parseKubernetesQuantity("1G")).toBe(1000 ** 3);
    expect(parseKubernetesQuantity("1024")).toBe(1024);
  });

  it("rejects invalid or zero values", () => {
    expect(parseKubernetesQuantity(undefined)).toBeUndefined();
    expect(parseKubernetesQuantity("0Gi")).toBeUndefined();
    expect(parseKubernetesQuantity("abc")).toBeUndefined();
  });
});
