import { describe, it, expect } from "vitest";
import { classifyText } from "../src/feedback/moderation";

const fakeAi = (response: string) => ({ run: async () => ({ response }) }) as unknown as Ai;

describe("classifyText", () => {
  it("flags text the guard model calls unsafe, and reports the category", async () => {
    const verdict = await classifyText(fakeAi("unsafe\nS1"), "nasty");
    expect(verdict.safe).toBe(false);
    expect(verdict.reason).toBe("s1");
  });

  it("passes text the guard model calls safe", async () => {
    expect(await classifyText(fakeAi("safe"), "works great")).toEqual({ safe: true });
  });

  it("matches case-insensitively — the model does not promise casing", async () => {
    expect((await classifyText(fakeAi("UNSAFE\nS10"), "x")).safe).toBe(false);
  });

  it("FAIL-OPENS when there is no AI binding — this is why route tests can't cover it", async () => {
    expect(await classifyText(undefined, "anything")).toEqual({ safe: true });
    expect(await classifyText({} as unknown as Ai, "anything")).toEqual({ safe: true });
  });

  it("treats an empty model response as safe rather than throwing", async () => {
    expect(await classifyText(fakeAi(""), "x")).toEqual({ safe: true });
  });
});
