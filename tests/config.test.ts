import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig VOLTRA_MCP_READ_ONLY", () => {
  it("enables readOnly for 1, true, and yes (case-insensitive)", () => {
    for (const value of ["1", "true", "TRUE", " True ", "yes", "YES"]) {
      const cfg = loadConfig({ env: { VOLTRA_API_KEY: "vk_test_key_1234", VOLTRA_MCP_READ_ONLY: value } });
      expect(cfg.readOnly).toBe(true);
    }
  });

  it("keeps readOnly false for 0, false, empty, or unset", () => {
    for (const value of [undefined, "", "0", "false", "FALSE", "no"]) {
      const env: Partial<Record<string, string | undefined>> = { VOLTRA_API_KEY: "vk_test_key_1234" };
      if (value !== undefined) env.VOLTRA_MCP_READ_ONLY = value;
      const cfg = loadConfig({ env });
      expect(cfg.readOnly).toBe(false);
    }
  });

  it("respects explicit CLI override over env var", () => {
    const cfg = loadConfig({
      env: { VOLTRA_API_KEY: "vk_test_key_1234", VOLTRA_MCP_READ_ONLY: "false" },
      readOnly: true,
    });
    expect(cfg.readOnly).toBe(true);
  });
});
