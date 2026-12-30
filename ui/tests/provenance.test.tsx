import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { RecalledMemory } from "../src/api/types.ts";
import { MemoryFootnotes } from "../src/components/MemoryFootnotes.tsx";
import { footnoteLabel, footnoteVerb, provenanceBadge } from "../src/lib/provenance.ts";

const memory = (cardId: string, title: string, evidenceKind: RecalledMemory["evidenceKind"], extra: Partial<RecalledMemory> = {}): RecalledMemory => ({
  cardId,
  title,
  body: `${title} 的正文`,
  scope: "personal",
  evidenceKind,
  createdAt: 0,
  ...extra,
});

describe("provenance wording", () => {
  it("never promotes inference to memory", () => {
    expect(footnoteVerb("user_statement")).toBe("想起");
    expect(footnoteVerb("user_confirmation")).toBe("想起");
    expect(footnoteVerb("model_inference")).toBe("我猜");
    expect(footnoteVerb("tool_observation")).toBe("依据");
    expect(footnoteVerb("execution_receipt")).toBe("依据");
    expect(footnoteLabel({ title: "你喜欢并发 4", evidenceKind: "model_inference" })).toBe("我猜：你喜欢并发 4");
  });

  it("badges match the drawer vocabulary", () => {
    expect(provenanceBadge("user_statement")).toBe("你说过");
    expect(provenanceBadge("user_confirmation")).toBe("你确认过");
    expect(provenanceBadge("tool_observation")).toBe("工具观察");
    expect(provenanceBadge("model_inference")).toBe("我的推测");
  });
});

describe("<MemoryFootnotes>", () => {
  it("renders 想起 / 我猜 / 依据 lines under a reply", () => {
    render(
      <MemoryFootnotes
        onForget={vi.fn()}
        memories={[
          memory("c1", "你用 pnpm", "user_statement"),
          memory("c2", "你偏好并发 4", "model_inference"),
          memory("c3", "测试在 test/ 下", "tool_observation"),
        ]}
      />,
    );
    expect(screen.getByRole("button", { name: "· 想起：你用 pnpm" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "· 我猜：你偏好并发 4" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "· 依据：测试在 test/ 下" })).toBeTruthy();
    expect(screen.queryByText(/想起：你偏好并发 4/)).toBeNull();
  });

  it("reveals the card and forgets it on [不对]", async () => {
    const onForget = vi.fn().mockResolvedValue({ forgotten: true });
    render(<MemoryFootnotes onForget={onForget} memories={[memory("c2", "你偏好并发 4", "model_inference", { sourceQuote: "设成 4 吧" })]} />);
    fireEvent.click(screen.getByRole("button", { name: "· 我猜：你偏好并发 4" }));
    expect(screen.getByText("你偏好并发 4 的正文")).toBeTruthy();
    expect(screen.getByText("我的推测")).toBeTruthy();
    expect(screen.getByText("model_inference")).toBeTruthy();
    expect(screen.getByText("“设成 4 吧”")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "[不对]" }));
    expect(onForget).toHaveBeenCalledWith("c2");
    expect(await screen.findByText("好，不再这样以为了")).toBeTruthy();
  });

  it("renders nothing without recalled memories", () => {
    const { container } = render(<MemoryFootnotes onForget={vi.fn()} memories={[]} />);
    expect(container.innerHTML).toBe("");
  });
});
