// Runs comment text through Workers AI llama-guard-3-8b. Returns `safe: false`
// when the guard model flags it; callers then persist with hidden=1.
// Fail-open when the AI binding is unavailable (`[env.test]` omits it);
// production always has the binding.
export async function classifyText(ai: Ai | undefined, text: string): Promise<{ safe: boolean; reason?: string }> {
  if (!ai || typeof (ai as any).run !== "function") return { safe: true };
  const res = (await ai.run("@cf/meta/llama-guard-3-8b" as any, {
    messages: [{ role: "user", content: text }],
  })) as { response?: string };
  const verdict = (res.response ?? "").toLowerCase();
  if (verdict.includes("unsafe")) return { safe: false, reason: verdict.split("\n")[1] ?? "unsafe" };
  return { safe: true };
}
