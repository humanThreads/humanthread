import { describe, expect, it } from "vitest";

import * as sdk from "./index";

describe("plugin SDK public surface", () => {
  it("exports manifest, package, project, and CLI capabilities", () => {
    expect(sdk).toMatchObject({
      pluginManifestSchema: expect.any(Object),
      checkHumanThreadCompatibility: expect.any(Function),
      packPluginPackage: expect.any(Function),
      inspectPluginPackage: expect.any(Function),
      initPluginProject: expect.any(Function),
      validatePluginProject: expect.any(Function),
      runPluginCli: expect.any(Function),
    });
  });
});

