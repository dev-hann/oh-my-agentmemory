import { describe, expect, it } from "vitest";
import plugin from "../../src/adapters/openclaw/index.js";

type Register = Parameters<typeof plugin.register>[0]["on"];
type Handler = Parameters<Register>[1];
type Context = Parameters<Handler>[1];

const recall = "agentmemory__memory_smart_search";
const save = "agentmemory__memory_save";

function register(agentIds: string[] = ["clawbot"]) {
  let handler: Handler | undefined;
  plugin.register({
    pluginConfig: { agentIds },
    on(hook, callback, options) {
      expect(hook).toBe("before_prompt_build");
      expect(options.requiresToolAuthority).toBe(true);
      handler = callback;
    },
  });
  return handler;
}

function run(tools: string[], currentUserMessage?: string, overrides?: Partial<Context>) {
  return register()?.({ currentUserMessage }, {
    agentId: "clawbot",
    toolAuthority: { allows: (tool) => tools.includes(tool) },
    ...overrides,
  })?.prependContext;
}

describe("OpenClaw AgentMemory guidance", () => {
  it("recommends recall before file exploration and names only admitted tools", () => {
    const guidance = run([recall], "저번에 어떻게 해결했지?");
    expect(guidance).toContain(`call ${recall} before exploring`);
    expect(guidance).toContain(`start with ${recall}`);
    expect(guidance).not.toContain("agentmemory__memory_recall");
    expect(guidance).not.toContain(save);
  });

  it("prompts for saving before replying to an explicit request", () => {
    expect(run([save], "이거 기억해")).toContain(`call ${save} before replying`);
    expect(run([save], "Useful approach")).not.toContain("before replying");
    expect(run([save], "Don't save this")).not.toContain("before replying");
  });

  it("does not register without an agent allowlist or contribute without tool authority", () => {
    expect(register([])).toBeUndefined();
    expect(run([])).toBeUndefined();
    expect(run([save], "기억해", { toolAuthority: undefined })).toBeUndefined();
  });

  it("does not contribute for other agents or system and inter-session turns", () => {
    expect(run([save], "기억해", { agentId: "intake" })).toBeUndefined();
    expect(run([save], "기억해", { trigger: "heartbeat" })).toBeUndefined();
    expect(run([save], "기억해", { trigger: "user", jobId: "job" })).toBeUndefined();
    expect(run([save], "기억해", {
      trigger: "user",
      inputProvenance: { kind: "inter_session" },
    })).toBeUndefined();
  });
});
