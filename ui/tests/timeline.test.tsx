import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import type { DeskEnvelope, TimelineItem } from "../src/api/types.ts";
import { Timeline } from "../src/components/Timeline.tsx";
import { initialLedger, ledgerReducer, selectRows, type LedgerAction, type LedgerState } from "../src/state/ledger.ts";

const run = (actions: LedgerAction[], from: LedgerState = initialLedger) => actions.reduce(ledgerReducer, from);

const view = (state: LedgerState) => (
  <Timeline rows={selectRows(state)} onRetry={vi.fn()} onDiscard={vi.fn()} onForget={vi.fn()} onOpenReceipt={vi.fn()} emptyHint="" />
);

describe("<Timeline> over the ledger", () => {
  it("keeps the very same DOM node for a turn from optimistic → SSE → snapshot (no flicker, no double)", () => {
    const s1 = run([{ type: "user_optimistic", clientMessageId: "c1", text: "把测试跑一下", createdAt: Date.now() }]);
    const { container, rerender } = render(view(s1));
    const before = container.querySelector(".turn-user");
    expect(before).toBeTruthy();
    expect(before!.classList.contains("status-sending")).toBe(true);

    const s2 = run(
      [
        {
          type: "sse",
          envelope: { seq: 1, timestamp: Date.now(), deskId: "private", event: { type: "user_message", eventId: "ev1", clientMessageId: "c1", text: "把测试跑一下" } } as DeskEnvelope,
        },
        { type: "snapshot_requested", requestId: 1 },
        {
          type: "snapshot_applied",
          requestId: 1,
          timeline: [{ kind: "user", eventId: "ev1", clientMessageId: "c1", text: "把测试跑一下", createdAt: Date.now() } as TimelineItem],
        },
      ],
      s1,
    );
    rerender(view(s2));
    const turns = container.querySelectorAll(".turn-user");
    expect(turns).toHaveLength(1);
    expect(turns[0]).toBe(before); // same element: React kept the row
    expect(turns[0]!.classList.contains("status-confirmed")).toBe(true);
  });

  it("renders a fold crease that unfolds the verbatim turns", () => {
    const now = Date.now();
    const s = run([
      { type: "snapshot_requested", requestId: 1 },
      {
        type: "snapshot_applied",
        requestId: 1,
        timeline: [
          {
            kind: "fold",
            foldId: "f1",
            fromEventId: "e1",
            toEventId: "e4",
            summary: "调试 compaction 的阈值",
            turnCount: 14,
            createdAt: now,
            items: [
              { kind: "user", eventId: "e1", text: "阈值是多少？", createdAt: now },
              { kind: "assistant", eventId: "e2", text: "目前是 **0.8**。", createdAt: now },
            ],
          },
        ],
      },
    ]);
    const { getByRole, getByText, queryByText } = render(view(s));
    const band = getByRole("button", { name: /这里折起了 14 轮/ });
    expect(band.getAttribute("title")).toBe("Ithaca 眼下只记得：调试 compaction 的阈值");
    expect(queryByText("阈值是多少？")).toBeNull();
    fireEvent.click(band);
    expect(getByText("阈值是多少？")).toBeTruthy();
  });
});
