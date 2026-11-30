import { readFile } from "node:fs/promises";

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";

import { pluginManifestSchema } from "./manifest";
import { validPluginManifest } from "./test-fixture";

describe("published manifest JSON schema", () => {
  it("validates the same legal fixture as the runtime schema", async () => {
    const schema = JSON.parse(await readFile(new URL("../schema/humanthread-plugin.schema.json", import.meta.url), "utf8"));
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);

    expect(validate(validPluginManifest())).toBe(true);
  });

  it("rejects unknown fields consistently with runtime validation", async () => {
    const schema = JSON.parse(await readFile(new URL("../schema/humanthread-plugin.schema.json", import.meta.url), "utf8"));
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const invalid = { ...validPluginManifest(), token: "raw" };

    expect(pluginManifestSchema.safeParse(invalid).success).toBe(false);
    expect(validate(invalid)).toBe(false);
  });
});
