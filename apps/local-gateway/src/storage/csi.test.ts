import { describe, expect, it } from "vitest";

import { selectCsiDriver, type InstalledCsiDriver } from "./csi";

const drivers: InstalledCsiDriver[] = [
  { name: "csi-webdav.example.com", backend: "webdav" },
  { name: "ru.yandex.s3.csi", backend: "minio" },
  { name: "pd.csi.storage.gke.io", backend: "other" },
];

describe("CSI driver selection", () => {
  it("selects a driver by backend without asking the user", () => {
    expect(selectCsiDriver(drivers, "webdav")).toBe("csi-webdav.example.com");
    expect(selectCsiDriver(drivers, "minio-csi")).toBe("ru.yandex.s3.csi");
  });

  it("returns null when no matching driver is installed", () => {
    expect(selectCsiDriver([], "webdav")).toBeNull();
    expect(selectCsiDriver(drivers, "minio-csi")).toBe("ru.yandex.s3.csi");
  });
});
