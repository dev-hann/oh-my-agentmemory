import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { judgeObservations } from "../../src/adapters/opencode/compaction-judge.js";
import type { CompactObservation } from "../../src/core/compaction.js";

const LLM = { baseUrl: "http://llm.test/v4", model: "test-model", apiKey: "k" };

function obs(id: string): CompactObservation {
  return { id, type: "post_tool_use", title: `t-${id}`, narrative: `n-${id}` };
}

function chatResponse(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status });
}

function verdictsJson(...entries: Array<[string, boolean, string?]>): string {
  return JSON.stringify({
    verdicts: entries.map(([id, keep, confidence]) => ({
      id,
      keep,
      ...(confidence ? { confidence } : {}),
    })),
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("judgeObservations", () => {
  it("scores observations from a single batch", async () => {
    fetchMock.mockResolvedValueOnce(
      chatResponse(verdictsJson(["a", true, "high"], ["b", false, "high"])),
    );
    const scores = await judgeObservations(LLM, 1000, "goal", [obs("a"), obs("b"), obs("c")]);

    expect(scores.get("a")).toBe(true);
    expect(scores.get("b")).toBe(false);
    expect(scores.get("c")).toBe(null); // missing from output → unscored → keep
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://llm.test/v4/chat/completions");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer k");
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe("test-model");
    expect(body.temperature).toBe(0);
    expect(body.thinking).toEqual({ type: "disabled" });
    const userContent = body.messages[1].content as string;
    expect(userContent).toContain("Session goal: goal");
    expect(userContent).toContain('"id":"a"');
  });

  it("sends no Authorization header without an api key", async () => {
    fetchMock.mockResolvedValueOnce(chatResponse(verdictsJson(["a", true])));
    await judgeObservations({ ...LLM, apiKey: "" }, 1000, "goal", [obs("a")]);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)["Authorization"]).toBeUndefined();
  });

  it("chunks at 40 observations", async () => {
    const many = Array.from({ length: 85 }, (_, i) => obs(`o${i}`));
    fetchMock.mockImplementation(async () => chatResponse('{"verdicts":[]}'));
    const scores = await judgeObservations(LLM, 1000, "goal", many);

    expect(fetchMock).toHaveBeenCalledTimes(3); // 40 + 40 + 5
    expect(scores.size).toBe(85);
    expect([...scores.values()].every((v) => v === null)).toBe(true);
  });

  it("keeps a drop without high confidence (single-signal drop is not enough)", async () => {
    fetchMock.mockResolvedValueOnce(
      chatResponse(verdictsJson(["a", false, "low"], ["b", false, "medium"])),
    );
    const scores = await judgeObservations(LLM, 1000, "goal", [obs("a"), obs("b")]);
    expect(scores.get("a")).toBe(true);
    expect(scores.get("b")).toBe(true);
  });

  it("drops only on confident drops", async () => {
    fetchMock.mockResolvedValueOnce(
      chatResponse(verdictsJson(["a", false, "high"], ["b", true, "low"])),
    );
    const scores = await judgeObservations(LLM, 1000, "goal", [obs("a"), obs("b")]);
    expect(scores.get("a")).toBe(false);
    expect(scores.get("b")).toBe(true);
  });

  it("keeps a drop with missing confidence", async () => {
    fetchMock.mockResolvedValueOnce(chatResponse('{"verdicts":[{"id":"a","keep":false}]}'));
    const scores = await judgeObservations(LLM, 1000, "goal", [obs("a")]);
    expect(scores.get("a")).toBe(true);
  });

  it("ignores unknown ids and non-boolean keeps", async () => {
    const content = JSON.stringify({
      verdicts: [
        { id: "a", keep: true },
        { id: "ghost", keep: false },
        { id: "b", keep: "yes" },
      ],
    });
    fetchMock.mockResolvedValueOnce(chatResponse(content));
    const scores = await judgeObservations(LLM, 1000, "goal", [obs("a"), obs("b")]);

    expect(scores.get("a")).toBe(true);
    expect(scores.get("b")).toBe(null);
  });

  it("tolerates prose or fenced JSON output", async () => {
    fetchMock.mockResolvedValueOnce(
      chatResponse("Sure:\n```json\n" + verdictsJson(["a", true]) + "\n```"),
    );
    const scores = await judgeObservations(LLM, 1000, "goal", [obs("a")]);
    expect(scores.get("a")).toBe(true);
  });

  it("keeps everything when the output is unparsable", async () => {
    fetchMock.mockResolvedValueOnce(chatResponse("no json here"));
    const scores = await judgeObservations(LLM, 1000, "goal", [obs("a")]);
    expect(scores.get("a")).toBe(null);
  });

  it("does not retry client errors like 401", async () => {
    fetchMock.mockResolvedValue(new Response("unauthorized", { status: 401 }));
    const scores = await judgeObservations(LLM, 1000, "goal", [obs("a")]);
    expect(scores.get("a")).toBe(null);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries once on 5xx then succeeds", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(chatResponse(verdictsJson(["a", true])));
    const scores = await judgeObservations(LLM, 1000, "goal", [obs("a")]);
    expect(scores.get("a")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries once on network failure", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(chatResponse(verdictsJson(["a", true])));
    const scores = await judgeObservations(LLM, 1000, "goal", [obs("a")]);
    expect(scores.get("a")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("nulls the chunk when both attempts fail", async () => {
    fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));
    const scores = await judgeObservations(LLM, 1000, "goal", [obs("a")]);
    expect(scores.get("a")).toBe(null);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a failing chunk does not poison other chunks", async () => {
    const many = Array.from({ length: 41 }, (_, i) => obs(`o${i}`));
    fetchMock.mockImplementation(async (_url, init) => {
      const body = JSON.parse((init as RequestInit).body as string);
      const userContent = body.messages[1].content as string;
      if (userContent.includes('"id":"o0"')) {
        return new Response("unauthorized", { status: 401 }); // first chunk (o0..o39): no retry
      }
      return chatResponse(verdictsJson(["o40", true]));
    });
    const scores = await judgeObservations(LLM, 1000, "goal", many);
    expect(scores.get("o0")).toBe(null); // failed chunk stays unscored → keep
    expect(scores.get("o40")).toBe(true); // other chunk still scored
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
