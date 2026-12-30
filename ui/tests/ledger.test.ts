import { describe, expect, it } from "vitest";
import type { DeskEnvelope, DeskEvent, TimelineItem } from "../src/api/types.ts";
import { initialLedger, ledgerReducer, selectRows, type LedgerAction, type LedgerState } from "../src/state/ledger.ts";

let seq = 0;
const sse = (event: DeskEvent, timestamp = 1_000 + seq): LedgerAction => ({
  type: "sse",
  envelope: { seq: ++seq, timestamp, deskId: "private", event } as DeskEnvelope,
});

const run = (actions: LedgerAction[], from: LedgerState = initialLedger) => actions.reduce(ledgerReducer, from);

const user = (eventId: string, text: string, createdAt: number, clientMessageId: string | null = null): TimelineItem => ({
  kind: "user",
  eventId,
  clientMessageId,
  text,
  createdAt,
});

const reply = (eventId: string, text: string, createdAt: number): TimelineItem => ({
  kind: "assistant",
  eventId,
  text,
  recalledMemories: [],
  createdAt,
});

const userRows = (s: LedgerState) => selectRows(s).filter((r) => r.kind === "user");

describe("optimistic user turns", () => {
  it("reconcile into the server row under the same key — no duplicate, no vanish", () => {
    const s1 = run([
      { type: "snapshot_requested", requestId: 1 },
      { type: "snapshot_applied", requestId: 1, timeline: [] },
      { type: "user_optimistic", clientMessageId: "c1", text: "早上好", createdAt: 2_000 },
    ]);
    const optimistic = userRows(s1);
    expect(optimistic).toHaveLength(1);
    expect(optimistic[0]!.status).toBe("sending");
    const key = optimistic[0]!.rowKey;

    // SSE echo races ahead of the POST response.
    const s2 = run([sse({ type: "user_message", eventId: "ev1", clientMessageId: "c1", text: "早上好" })], s1);
    expect(userRows(s2)).toHaveLength(1);
    expect(userRows(s2)[0]!.status).toBe("sent");

    // Fresh snapshot now contains the turn.
    const s3 = run(
      [
        { type: "snapshot_requested", requestId: 2 },
        { type: "snapshot_applied", requestId: 2, timeline: [user("ev1", "早上好", 2_010, "c1")] },
        { type: "user_accepted", clientMessageId: "c1" }, // late POST response is a no-op
      ],
      s2,
    );
    const rows = userRows(s3);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("confirmed");
    expect(rows[0]!.rowKey).toBe(key);
    expect(s3.pending).toHaveLength(0);
  });

  it("a snapshot requested before the send never wipes the optimistic row", () => {
    const s = run([
      { type: "snapshot_requested", requestId: 1 }, // in flight…
      { type: "user_optimistic", clientMessageId: "c1", text: "在吗", createdAt: 2_000 },
      { type: "snapshot_applied", requestId: 1, timeline: [] }, // …lands after the send
    ]);
    expect(userRows(s).map((r) => r.text)).toEqual(["在吗"]);
  });

  it("a stale snapshot landing after a newer one is ignored entirely", () => {
    const s = run([
      { type: "snapshot_requested", requestId: 1 },
      { type: "user_optimistic", clientMessageId: "c1", text: "第一句", createdAt: 2_000 },
      { type: "user_accepted", clientMessageId: "c1" },
      { type: "snapshot_requested", requestId: 2 },
      { type: "snapshot_applied", requestId: 2, timeline: [user("ev1", "第一句", 2_001, "c1")] },
      { type: "snapshot_applied", requestId: 1, timeline: [] }, // slow, stale
    ]);
    expect(s.appliedRequestId).toBe(2);
    expect(userRows(s).map((r) => r.text)).toEqual(["第一句"]);
  });

  it("falls back to text matching only for a newly appeared id-less server turn", () => {
    const base = run([
      { type: "snapshot_requested", requestId: 1 },
      { type: "snapshot_applied", requestId: 1, timeline: [user("old", "好", 1_000)] },
      { type: "user_optimistic", clientMessageId: "c2", text: "好", createdAt: 5_000 },
    ]);
    // Server snapshot without clientMessageId echo: the old "好" must not be claimed.
    const s = run(
      [
        { type: "snapshot_requested", requestId: 2 },
        { type: "snapshot_applied", requestId: 2, timeline: [user("old", "好", 1_000), user("new", "好", 5_002)] },
      ],
      base,
    );
    const rows = userRows(s);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.rowKey).toBe("u:c2"); // the new server row inherited the optimistic key
    expect(s.pending).toHaveLength(0);
  });

  it("keeps a failed send visible and retryable", () => {
    const s = run([
      { type: "user_optimistic", clientMessageId: "c1", text: "这句没送到", createdAt: 2_000 },
      { type: "user_failed", clientMessageId: "c1", error: "network" },
    ]);
    expect(userRows(s)[0]).toMatchObject({ status: "failed", error: "network" });
    const retried = ledgerReducer(s, { type: "user_retry", clientMessageId: "c1" });
    expect(userRows(retried)[0]).toMatchObject({ status: "sending" });
    expect(userRows(retried)[0]).not.toHaveProperty("error");
  });

  it("shows a turn typed in another window exactly once", () => {
    const s1 = run([sse({ type: "user_message", eventId: "ev9", clientMessageId: "other", text: "另一个窗口" }, 3_000)]);
    const s2 = run([sse({ type: "user_message", eventId: "ev9", clientMessageId: "other", text: "另一个窗口" }, 3_000)], s1);
    expect(userRows(s2)).toHaveLength(1);
    const s3 = run(
      [
        { type: "snapshot_requested", requestId: 1 },
        { type: "snapshot_applied", requestId: 1, timeline: [user("ev9", "另一个窗口", 3_000, "other")] },
      ],
      s2,
    );
    expect(userRows(s3)).toHaveLength(1);
    expect(userRows(s3)[0]!.rowKey).toBe(userRows(s1)[0]!.rowKey);
  });

  it("ignores cross-desk notifications in the page itself", () => {
    const s = run([sse({ type: "user_message", eventId: "x", text: "别的桌子", originDeskId: "private:desk_b" })]);
    expect(selectRows(s)).toHaveLength(0);
  });
});

describe("assistant streaming", () => {
  it("streams, finalises and reconciles without changing the row key", () => {
    const s1 = run([
      { type: "snapshot_requested", requestId: 1 },
      { type: "snapshot_applied", requestId: 1, timeline: [user("ev1", "问", 1_000, "c1")] },
      sse({ type: "assistant_stream", branchId: "b1", kind: "thinking_delta", delta: "嗯…", isForeground: true }, 1_100),
      sse({ type: "assistant_stream", branchId: "b1", kind: "text_delta", delta: "答", isForeground: true }, 1_101),
      sse({ type: "assistant_stream", branchId: "b1", kind: "text_delta", delta: "案", isForeground: true }, 1_102),
    ]);
    const streaming = selectRows(s1).at(-1)!;
    expect(streaming).toMatchObject({ kind: "assistant", streaming: true, text: "答案", thinkingText: "嗯…" });
    const key = streaming.rowKey;

    const s2 = run([sse({ type: "assistant_message", branchId: "b1", eventId: "ev2", text: "答案。", isForeground: true })], s1);
    const finalRow = selectRows(s2).at(-1)!;
    expect(finalRow).toMatchObject({ kind: "assistant", streaming: false, text: "答案。" });
    expect(finalRow.rowKey).toBe(key);

    const s3 = run(
      [
        { type: "snapshot_requested", requestId: 2 },
        { type: "snapshot_applied", requestId: 2, timeline: [user("ev1", "问", 1_000, "c1"), reply("ev2", "答案。", 1_100)] },
      ],
      s2,
    );
    const rows = selectRows(s3);
    expect(rows.filter((r) => r.kind === "assistant")).toHaveLength(1);
    expect(rows.at(-1)!.rowKey).toBe(key);
    expect(s3.live).toHaveLength(0);
  });

  it("keeps an SSE reply that a stale snapshot does not contain", () => {
    const s = run([
      { type: "snapshot_requested", requestId: 1 },
      sse({ type: "assistant_message", branchId: "b1", eventId: "ev2", text: "已经说完", isForeground: true }),
      { type: "snapshot_applied", requestId: 1, timeline: [] },
    ]);
    expect(selectRows(s).map((r) => r.kind === "assistant" && r.text)).toEqual(["已经说完"]);
  });

  it("ignores background branches in the foreground page", () => {
    const s = run([
      sse({ type: "assistant_stream", branchId: "w1", kind: "text_delta", delta: "后台", isForeground: false }),
      sse({ type: "assistant_message", branchId: "w1", eventId: "evw", text: "后台", isForeground: false }),
    ]);
    expect(selectRows(s)).toHaveLength(0);
  });

  it("keeps interrupted text until a snapshot requested afterwards arrives", () => {
    const s1 = run([
      { type: "snapshot_requested", requestId: 1 },
      sse({ type: "assistant_stream", branchId: "b1", kind: "text_delta", delta: "说到一半", isForeground: true }),
      sse({ type: "turn_interrupted", branchId: "b1", reason: "Esc" }),
    ]);
    expect(selectRows(s1).at(-1)).toMatchObject({ interrupted: true, text: "说到一半", streaming: false });
    const s2 = run([{ type: "snapshot_applied", requestId: 1, timeline: [] }], s1); // requested before: keep
    expect(selectRows(s2)).toHaveLength(1);
    const s3 = run(
      [
        { type: "snapshot_requested", requestId: 2 },
        { type: "snapshot_applied", requestId: 2, timeline: [{ ...reply("ev3", "说到一半", 1_000), interrupted: true } as TimelineItem] },
      ],
      s2,
    );
    expect(selectRows(s3)).toHaveLength(1);
    expect(selectRows(s3)[0]).toMatchObject({ eventId: "ev3", interrupted: true });
  });

  it("lets the worker's stream step aside on foreground_split", () => {
    const s = run([
      sse({ type: "assistant_stream", branchId: "b1", kind: "toolcall_start", toolName: "bash", isForeground: true }),
      sse({ type: "foreground_split", workerBranchId: "b1", newForegroundBranchId: "b2" }),
    ]);
    expect(s.stream).toBeNull();
  });

  it("drops a stuck stream once an idle snapshot requested later lands", () => {
    const s = run([
      sse({ type: "assistant_stream", branchId: "b1", kind: "text_delta", delta: "…", isForeground: true }),
      { type: "snapshot_requested", requestId: 1 },
      { type: "snapshot_applied", requestId: 1, timeline: [reply("ev2", "完整的回答", 1_000)], foregroundStatus: "idle" },
    ]);
    expect(s.stream).toBeNull();
    expect(selectRows(s).map((r) => r.kind === "assistant" && r.text)).toEqual(["完整的回答"]);
  });
});

describe("desk switch", () => {
  it("reset ignores snapshots that were in flight for the previous desk", () => {
    const s = run([
      { type: "snapshot_requested", requestId: 1 },
      { type: "user_optimistic", clientMessageId: "c1", text: "旧桌子", createdAt: 1 },
      { type: "reset" },
      { type: "snapshot_applied", requestId: 1, timeline: [user("e", "旧桌子的内容", 1)] },
    ]);
    expect(selectRows(s)).toHaveLength(0);
  });
});
