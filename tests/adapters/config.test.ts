import { describe, expect, it } from "vitest";
import { mergeConfig, parseJsonc, validateConfig } from "../../src/adapters/opencode/config.js";
import type { OhAmConfig } from "../../src/core/config-types.js";

describe("parseJsonc", () => {
  it("strips line comments", () => {
    const out = parseJsonc('{ "a": 1 // hi\n }') as { a: number };
    expect(out.a).toBe(1);
  });

  it("strips block comments", () => {
    const out = parseJsonc('{ "a": /* hi */ 2 }') as { a: number };
    expect(out.a).toBe(2);
  });

  it("strips trailing commas", () => {
    const out = parseJsonc('{ "a": 3, "b": [1, 2,], }') as { a: number; b: number[] };
    expect(out.a).toBe(3);
    expect(out.b).toEqual([1, 2]);
  });

  it("preserves // inside strings", () => {
    const out = parseJsonc('{ "url": "http://example.com/x" }') as { url: string };
    expect(out.url).toBe("http://example.com/x");
  });

  it("preserves /* inside strings", () => {
    const out = parseJsonc('{ "regex": "/a/*b/" }') as { regex: string };
    expect(out.regex).toBe("/a/*b/");
  });

  it("throws on invalid json", () => {
    expect(() => parseJsonc("{")).toThrow();
  });
});

describe("validateConfig", () => {
  it("accepts empty object", () => {
    expect(() => validateConfig({})).not.toThrow();
  });

  it("accepts valid mode", () => {
    expect(() => validateConfig({ mode: "mcp-only" })).not.toThrow();
  });

  it("rejects invalid mode", () => {
    expect(() => validateConfig({ mode: "wat" })).toThrow(/mode/);
  });

  it("rejects invalid phase in disabled", () => {
    expect(() => validateConfig({ disabled: ["phase1"] })).toThrow(/disabled entry/);
  });

  it("accepts valid phase in disabled", () => {
    expect(() => validateConfig({ disabled: ["learning", "intent"] })).not.toThrow();
  });

  it("rejects malformed projectMap entry", () => {
    expect(() =>
      validateConfig({
        projectMap: [{ match: "x" }],
      }),
    ).toThrow(/projectId/);
  });

  it("rejects non-object root", () => {
    expect(() => validateConfig("nope")).toThrow();
  });
});

describe("mergeConfig", () => {
  it("uses defaults when no env, no config", () => {
    const r = mergeConfig(null, {});
    expect(r.url).toBe("http://localhost:3111");
    expect(r.mode).toBe("auto");
    expect(r.disabled.size).toBe(0);
    expect(r.sources.url).toBe("default");
  });

  it("AGENTMEMORY_URL env wins over config.url", () => {
    const cfg: OhAmConfig = { url: "http://from-file:1" };
    const r = mergeConfig(cfg, { AGENTMEMORY_URL: "http://from-env:2" });
    expect(r.url).toBe("http://from-env:2");
    expect(r.sources.url).toBe("env");
  });

  it("config.url wins over default", () => {
    const cfg: OhAmConfig = { url: "http://from-file:1" };
    const r = mergeConfig(cfg, {});
    expect(r.url).toBe("http://from-file:1");
    expect(r.sources.url).toBe("config");
  });

  it("OH_AM_DISABLE env wins over config.disabled", () => {
    const cfg: OhAmConfig = { disabled: ["learning"] };
    const r = mergeConfig(cfg, { OH_AM_DISABLE: "intent" });
    expect(r.disabled.has("intent")).toBe(true);
    expect(r.disabled.has("learning")).toBe(false); // env overwrote
    expect(r.sources.disabled).toBe("env");
  });

  it("config.disabled used when no env", () => {
    const cfg: OhAmConfig = { disabled: ["learning", "archive"] };
    const r = mergeConfig(cfg, {});
    expect(r.disabled.size).toBe(2);
    expect(r.disabled.has("learning")).toBe(true);
    expect(r.disabled.has("archive")).toBe(true);
    expect(r.sources.disabled).toBe("config");
  });

  it("OH_AM_MODE env wins over config.mode", () => {
    const cfg: OhAmConfig = { mode: "full" };
    const r = mergeConfig(cfg, { OH_AM_MODE: "mcp-only" });
    expect(r.mode).toBe("mcp-only");
    expect(r.sources.mode).toBe("env");
  });

  it("OH_AM_DEBUG=1 wins over config.debug=false", () => {
    const cfg: OhAmConfig = { debug: false };
    const r = mergeConfig(cfg, { OH_AM_DEBUG: "1" });
    expect(r.debug).toBe(true);
    expect(r.sources.debug).toBe("env");
  });
});

describe("sessionGc", () => {
  it("defaults to disabled with a 7d threshold", () => {
    const r = mergeConfig(null, {});
    expect(r.sessionGc.enabled).toBe(false);
    expect(r.sessionGc.maxAgeDays).toBe(7);
  });

  it("merges per-field from config", () => {
    const cfg: OhAmConfig = { sessionGc: { enabled: true } };
    const r = mergeConfig(cfg, {});
    expect(r.sessionGc.enabled).toBe(true);
    expect(r.sessionGc.maxAgeDays).toBe(7);
  });

  it("rejects malformed sessionGc", () => {
    expect(() => validateConfig({ sessionGc: "on" })).toThrow(/sessionGc/);
    expect(() => validateConfig({ sessionGc: { maxAgeDays: 0 } })).toThrow(/maxAgeDays/);
  });
});

describe("compaction", () => {
  it("defaults the judge off with empty llm fields", () => {
    const r = mergeConfig(null, {});
    expect(r.compaction.enabled).toBe(false);
    expect(r.compaction.llm.baseUrl).toBe("");
    expect(r.compaction.llm.model).toBe("");
    expect(r.compaction.llm.apiKey).toBe("");
    expect(r.compaction.importanceGuard).toBe(2);
    expect(r.compaction.timeoutMs).toBe(60000);
    expect(r.compaction.maxObservations).toBe(500);
    expect(r.compaction.outputDir).toBe("~/.local/share/oh-am/compaction");
  });

  it("merges llm fields from config", () => {
    const cfg: OhAmConfig = {
      compaction: { enabled: true, llm: { baseUrl: "http://llm:1", model: "m" } },
    };
    const r = mergeConfig(cfg, {});
    expect(r.compaction.enabled).toBe(true);
    expect(r.compaction.llm.baseUrl).toBe("http://llm:1");
    expect(r.compaction.llm.model).toBe("m");
    expect(r.compaction.llm.apiKey).toBe("");
  });

  it("OH_AM_LLM_API_KEY env wins over config llm.apiKey", () => {
    const cfg: OhAmConfig = { compaction: { llm: { apiKey: "from-file" } } };
    const r = mergeConfig(cfg, { OH_AM_LLM_API_KEY: "from-env" });
    expect(r.compaction.llm.apiKey).toBe("from-env");
  });

  it("config llm.apiKey used when no env", () => {
    const cfg: OhAmConfig = { compaction: { llm: { apiKey: "from-file" } } };
    const r = mergeConfig(cfg, {});
    expect(r.compaction.llm.apiKey).toBe("from-file");
  });

  it("OH_AM_COMPACTION=1 forces enable", () => {
    const r = mergeConfig(null, { OH_AM_COMPACTION: "1" });
    expect(r.compaction.enabled).toBe(true);
  });

  it("rejects malformed compaction", () => {
    expect(() => validateConfig({ compaction: "on" })).toThrow(/compaction/);
    expect(() =>
      validateConfig({ compaction: { enabled: "yes" } }),
    ).toThrow(/compaction.enabled/);
    expect(() =>
      validateConfig({ compaction: { llm: "http://x" } }),
    ).toThrow(/compaction.llm/);
    expect(() =>
      validateConfig({ compaction: { llm: { model: 5 } } }),
    ).toThrow(/llm.model/);
    expect(() =>
      validateConfig({ compaction: { llm: { baseUrl: 5 } } }),
    ).toThrow(/llm.baseUrl/);
    expect(() =>
      validateConfig({ compaction: { llm: { apiKey: 5 } } }),
    ).toThrow(/llm.apiKey/);
  });
});
