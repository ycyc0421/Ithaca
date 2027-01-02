import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { IthacaClient } from "../src/api/client.ts";
import type { AvailableModelInfo, DeskEnvelope, TimelineItem } from "../src/api/types.ts";
import { Markdown } from "../src/components/Markdown.tsx";
import { ModelPicker, shortModelName, type ModelChoiceState } from "../src/components/ModelPicker.tsx";
import { Timeline } from "../src/components/Timeline.tsx";
import { LINGER_MS, nextRevealLength, snapCodePoint } from "../src/hooks/useSmoothStream.ts";
import { initialLedger, ledgerReducer, selectRows, type LedgerAction, type LedgerState } from "../src/state/ledger.ts";

const run = (actions: LedgerAction[], from: LedgerState = initialLedger) => actions.reduce(ledgerReducer, from);
const sse = (seq: number, event: object): LedgerAction => ({
  type: "sse",
  envelope: { seq, timestamp: 1_000 + seq, deskId: "private", event } as DeskEnvelope,
});
const view = (state: LedgerState, loaded = true) => (
  <Timeline rows={selectRows(state)} loaded={loaded} onRetry={vi.fn()} onDiscard={vi.fn()} onForget={vi.fn()} onOpenReceipt={vi.fn()} emptyHint="" />
);
const proseText = (el: ParentNode) => el.querySelector(".turn-ithaca .prose")?.textContent ?? "";

describe("smooth stream pacing", () => {
  it("reveals at a calm base pace and catches up adaptively on bursts", () => {
    const text = "x".repeat(200);
    const slow = nextRevealLength(text, 199, 1000);
    expect(slow.length).toBe(200);
    const step = nextRevealLength(text, 0, 16);
    // 52 + 200 * 6.5 = 1352 chars/s → ~21 chars in a 16 ms frame: a fast glide, never a jump.
    expect(step.length).toBeGreaterThan(15);
    expect(step.length).toBeLessThan(30);
    const fractional = nextRevealLength("abc", 0, 5);
    expect(fractional.length).toBe(0);
    expect(nextRevealLength("abc", 0, 5, fractional.carry).length).toBeGreaterThanOrEqual(0);
  });

  it("reveals a complete grapheme when a frame budget ends inside it", () => {
    for (const glyph of ["👩‍💻", "👍🏽", "e\u0301"]) {
      expect(nextRevealLength(glyph + "!", 0, 18).length).toBe(glyph.length);
    }
  });

  it("never splits a surrogate pair", () => {
    const text = "墨😀迹";
    expect(snapCodePoint(text, 2)).toBe(3);
    expect(snapCodePoint(text, 1)).toBe(1);
    for (let shown = 0, carry = 0; shown < text.length; ) {
      const next = nextRevealLength(text, shown, 4, carry);
      expect(next.length === 2).toBe(false);
      shown = next.length;
      carry = next.carry;
    }
  });
});

describe("ink reveal in the timeline", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders historical snapshot turns in full, without replaying ink", () => {
    const s = run([
      { type: "snapshot_requested", requestId: 1 },
      {
        type: "snapshot_applied",
        requestId: 1,
        timeline: [
          { kind: "user", eventId: "u1", text: "上次说到哪了？", createdAt: 1 },
          { kind: "assistant", eventId: "a1", text: "说到 **队列并发** 的阈值。", createdAt: 2 },
        ] as TimelineItem[],
      },
    ]);
    const { container } = render(view(s));
    expect(proseText(container)).toBe("说到 队列并发 的阈值。");
    expect(container.querySelector(".ink-word")).toBeNull();
    expect(container.querySelector(".turn-ithaca.is-revealing")).toBeNull();
  });

  it("paces a live stream like ink and keeps gliding after assistant_message lands", () => {
    const loaded = run([{ type: "snapshot_requested", requestId: 1 }, { type: "snapshot_applied", requestId: 1, timeline: [] }]);
    const thinking = run([sse(1, { type: "assistant_stream", branchId: "b1", isForeground: true, kind: "thinking_delta", delta: "先看一下 queue.json 的 concurrency" })], loaded);
    const { container, rerender } = render(view(thinking));
    // No terminal caret: a gentle whisper with the live tail of the thinking.
    expect(container.querySelector(".caret")).toBeNull();
    expect(container.querySelector(".thinking-whisper")?.textContent).toContain("在想……");
    expect(container.querySelector(".thinking-tail")?.textContent).toContain("concurrency");

    const burst = run([sse(2, { type: "assistant_stream", branchId: "b1", isForeground: true, kind: "text_delta", delta: "好的，我们" })], thinking);
    rerender(view(burst));
    expect(proseText(container).length).toBeLessThan("好的，我们".length);

    const full = "好的，我们把并发调到十，然后重新跑一遍测试。";
    const done = run([sse(3, { type: "assistant_message", branchId: "b1", isForeground: true, eventId: "a9", text: full })], burst);
    rerender(view(done));
    // The final message does not snap onto the page…
    const right = proseText(container).length;
    expect(right).toBeLessThan(full.length);
    act(() => void vi.advanceTimersByTime(50));
    const later = proseText(container).length;
    expect(later).toBeGreaterThan(right);
    expect(later).toBeLessThan(full.length);
    // …it glides in over a few hundred milliseconds, in small batches.
    expect(container.querySelectorAll(".prose .ink-word").length).toBeGreaterThan(0);
    act(() => void vi.advanceTimersByTime(600));
    expect(proseText(container)).toBe(full);
    expect(container.querySelector(".turn-ithaca.is-revealing")).toBeTruthy();
    act(() => void vi.advanceTimersByTime(LINGER_MS + 50));
    expect(container.querySelector(".turn-ithaca.is-revealing")).toBeNull();
    expect(container.querySelector(".ink-word")).toBeNull();
    expect(proseText(container)).toBe(full);
  });

  it("shows the full reply on reduced motion without replaying it when motion returns", () => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    vi.spyOn(window, "matchMedia").mockReturnValue(media);
    const preference = vi.spyOn(media, "matches", "get").mockReturnValue(false);
    const text = "这是还在流式输出中的一段文字。";
    const state = run([sse(1, { type: "assistant_stream", branchId: "b1", isForeground: true, kind: "text_delta", delta: text })]);
    const { container } = render(view(state));
    act(() => void vi.advanceTimersByTime(50));
    expect(proseText(container).length).toBeLessThan(text.length);
    preference.mockReturnValue(true);
    act(() => void media.dispatchEvent(new Event("change")));
    expect(proseText(container)).toBe(text);
    expect(container.querySelector(".ink-word")).toBeNull();
    preference.mockReturnValue(false);
    act(() => void media.dispatchEvent(new Event("change")));
    expect(proseText(container)).toBe(text);
    expect(container.querySelector(".ink-word")).toBeNull();
  });

  it("keeps the original fade clock when closing Markdown moves text into a new element", () => {
    const delta = (seq: number, text: string) =>
      sse(seq, { type: "assistant_stream", branchId: "b1", isForeground: true, kind: "text_delta", delta: text });
    const open = run([delta(1, "**字")]);
    const { container, rerender } = render(view(open));
    act(() => void vi.advanceTimersByTime(80));
    expect(proseText(container)).toBe("**字");
    rerender(view(run([delta(2, "**。")], open)));
    act(() => void vi.advanceTimersByTime(80));
    expect(proseText(container)).toBe("字。");
    const moved = container.querySelector<HTMLElement>("strong .ink-word")!;
    expect(moved.textContent).toBe("字");
    expect(parseFloat(moved.style.animationDelay)).toBeLessThan(0);
    // The network can pause with the turn still open. No stale fade spans should remain.
    act(() => void vi.advanceTimersByTime(LINGER_MS + 10));
    expect(container.querySelector(".ink-word")).toBeNull();
    expect(proseText(container)).toBe("字。");
  });

  it("does not paint half a surrogate or split a joined emoji across fade spans", () => {
    const delta = (seq: number, text: string) =>
      sse(seq, { type: "assistant_stream", branchId: "b1", isForeground: true, kind: "text_delta", delta: text });
    let state = run([delta(1, "看\ud83d")]);
    const { container, rerender } = render(view(state));
    act(() => void vi.advanceTimersByTime(50));
    expect(proseText(container)).toBe("看");
    state = run([delta(2, "\udc69")], state);
    rerender(view(state));
    act(() => void vi.advanceTimersByTime(50));
    expect(proseText(container)).toBe("看👩");
    rerender(view(run([delta(3, "\u200d💻！")], state)));
    act(() => void vi.advanceTimersByTime(80));
    expect(proseText(container)).toBe("看👩‍💻！");
    const parts = [...container.querySelectorAll(".ink-word")].map((el) => el.textContent);
    expect(parts).toContain("👩‍💻");
  });

  it("animates a reply that arrives whole after the page opened", () => {
    const loaded = run([{ type: "snapshot_requested", requestId: 1 }, { type: "snapshot_applied", requestId: 1, timeline: [] }]);
    const { container, rerender } = render(view(loaded));
    const text = "A short reply that arrived without any deltas.";
    rerender(view(run([sse(1, { type: "assistant_message", branchId: "b1", isForeground: true, eventId: "a1", text })], loaded)));
    expect(proseText(container).length).toBeLessThan(text.length);
    act(() => void vi.advanceTimersByTime(1500));
    expect(proseText(container)).toBe(text);
  });
});

describe("ink markdown", () => {
  it("wraps only the new batches, even after a long CJK prefix, and leaves code intact", () => {
    const prefix = "墨迹".repeat(1000);
    const md = prefix + " spreads slowly.\n\n`abc`\n\n```ts\nconst a = 1;\n```";
    const ink = [{ start: prefix.length, at: 10 }, { start: prefix.length + 9, at: 40 }];
    const { container } = render(<Markdown text={md} ink={ink} />);
    const words = [...container.querySelectorAll(".ink-word")];
    expect(words.map((w) => w.textContent)).toEqual([" spreads ", "slowly."]);
    expect(words.map((w) => Number(w.getAttribute("data-ink")))).toEqual(ink.map((b) => b.start));
    expect(container.querySelector("p")?.textContent).toBe(prefix + " spreads slowly.");
    expect(container.querySelector("code .ink-word")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toContain("const a = 1;");
  });

  it("keeps earlier spans mounted and fades just the suffix of a growing word", () => {
    const firstBatch = { start: 0, at: 10 };
    const { container, rerender } = render(<Markdown text="Ink spre" ink={[firstBatch]} />);
    const first = container.querySelector(".ink-word");
    rerender(<Markdown text="Ink spreads" ink={[firstBatch, { start: 8, at: 50 }]} />);
    expect(container.querySelector(".ink-word")).toBe(first);
    expect([...container.querySelectorAll(".ink-word")].map((el) => el.textContent)).toEqual(["Ink spre", "ads"]);
  });

  it("leaves decoded Markdown entities intact when display and source offsets differ", () => {
    const { container } = render(<Markdown text="one &amp; 😀" ink={[{ start: 10, at: 10 }]} />);
    expect(container.textContent).toBe("one & 😀");
    expect(container.querySelector(".ink-word")).toBeNull();
  });
});

describe("speaker distinction", () => {
  it("renders you as a right-anchored card and Ithaca under its eyebrow", () => {
    const s = run([
      { type: "snapshot_requested", requestId: 1 },
      {
        type: "snapshot_applied",
        requestId: 1,
        timeline: [
          { kind: "user", eventId: "u1", text: "帮我看看这段", createdAt: 1 },
          { kind: "assistant", eventId: "a1", text: "好。", createdAt: 2 },
        ] as TimelineItem[],
      },
    ]);
    const { container } = render(view(s));
    const user = container.querySelector(".turn-user.turn-user-wrap")!;
    expect(user.querySelector(".user-caption .speaker")?.textContent).toBe("你");
    expect(user.querySelector(".turn-user-card .user-text")?.textContent).toBe("帮我看看这段");
    expect(container.querySelector(".turn-ithaca .ithaca-eyebrow .speaker")?.textContent).toBe("Ithaca");
  });
});

const astra: AvailableModelInfo = {
  provider: "magpie",
  modelId: "chatgpt-api/gpt-6.3-astra",
  reasoning: true,
  thinkingLevels: ["low", "medium", "high", "xhigh"],
};
const plain: AvailableModelInfo = { provider: "local", modelId: "tiny", reasoning: false, thinkingLevels: ["off"] };

describe("<ModelPicker>", () => {
  const choice = (over: Partial<ModelChoiceState> = {}): ModelChoiceState => ({
    defaultModel: { provider: astra.provider, modelId: astra.modelId },
    reasoningEffort: "medium",
    availableModels: [astra, plain],
    ...over,
  });

  it("shows a compact label and only the model's configured thinking levels", () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const { getByRole, queryByRole, getAllByRole } = render(<ModelPicker choice={choice()} onChange={onChange} />);
    const pill = getByRole("button", { name: /gpt-6\.3-astra · medium/ });
    expect(pill.getAttribute("title")).toContain("magpie/chatgpt-api/gpt-6.3-astra");
    expect(queryByRole("dialog")).toBeNull();
    fireEvent.click(pill);
    const levels = getAllByRole("radio").map((r) => r.textContent);
    expect(levels).toEqual(["low", "medium", "high", "xhigh"]);
    fireEvent.click(getByRole("radio", { name: "high" }));
    expect(onChange).toHaveBeenCalledWith({ reasoningEffort: "high" });
  });

  it("hides thinking entirely for a model without configurable reasoning", () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const c = choice({ defaultModel: { provider: "local", modelId: "tiny" }, reasoningEffort: "medium" });
    const { getByRole, queryByRole } = render(<ModelPicker choice={c} onChange={onChange} />);
    const pill = getByRole("button", { name: /tiny/ });
    expect(pill.textContent).not.toContain("medium");
    fireEvent.click(pill);
    expect(queryByRole("radiogroup")).toBeNull();
    expect(queryByRole("radio")).toBeNull();
  });

  it("offers 默认 only while unset, switches models from the list and by typed provider/model", () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const { getByRole, getAllByRole, getByLabelText } = render(
      <ModelPicker choice={choice({ reasoningEffort: null })} onChange={onChange} />,
    );
    fireEvent.keyDown(window, { key: "m", ctrlKey: true });
    expect(getAllByRole("radio").map((r) => r.textContent)).toEqual(["默认", "low", "medium", "high", "xhigh"]);
    const active = getByRole("option", { selected: true });
    expect(active.textContent).toContain("✓");
    fireEvent.click(getByRole("option", { name: /tiny/ }));
    expect(onChange).toHaveBeenLastCalledWith({ provider: "local", modelId: "tiny" });
    const input = getByLabelText("筛选或输入模型");
    fireEvent.change(input, { target: { value: "openai/gpt-x" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith({ provider: "openai", modelId: "gpt-x" });
  });

  it("strips routing prefixes for the pill", () => {
    expect(shortModelName("chatgpt-api/gpt-6.3-astra")).toBe("gpt-6.3-astra");
    expect(shortModelName("tiny")).toBe("tiny");
  });

  it("PATCHes /api/model through the client", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ defaultModel: astra, reasoningEffort: "high", availableModels: [astra] })));
    const client = new IthacaClient({ fetcher: fetcher as unknown as typeof fetch });
    const r = await client.updateModel({ reasoningEffort: "high" });
    expect(r.reasoningEffort).toBe("high");
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/model");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ reasoningEffort: "high" });
  });
});
