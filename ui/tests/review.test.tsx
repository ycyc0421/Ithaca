import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DeskProposal, ProposalItem } from "../src/api/types.ts";
import { Letter } from "../src/components/LettersPage.tsx";
import { buildSelections, defaultChoice, diffStat, initialReview, setChoice, toggleEndorse } from "../src/lib/review.ts";

const item = (itemId: string, kind: ProposalItem["kind"], extra: Partial<ProposalItem> = {}): ProposalItem => ({
  itemId,
  kind,
  evidenceKind: kind === "patch" ? "tool_observation" : "model_inference",
  summary: `summary ${itemId}`,
  evidenceRefs: [],
  scopeTags: [],
  decision: "pending",
  adoptedReceiptId: null,
  ...extra,
});

const proposal = (overrides: Partial<DeskProposal> = {}): DeskProposal => ({
  id: "pr_1",
  identityId: "id",
  surfaceId: "private:desk_a",
  branchId: "br_w",
  revision: 1,
  sourceHeadEventId: "ev",
  policyVersion: 1,
  status: "open",
  summary: "查并发默认值",
  secrecy: [],
  createdAt: Date.now() - 2 * 3600_000,
  deskTitle: "Ithaca",
  workspaceRoot: "/home/ada/projects/Ithaca",
  items: [
    item("concl", "conclusion", { summary: "默认并发写在 config.ts 第 88 行，是 2。" }),
    item("evid", "evidence", { summary: "三处覆写", evidenceKind: "tool_observation" }),
    item("proj", "memory_card", {
      summary: "--jobs 不校验输入",
      cardDraft: { scope: "project", audienceId: "audience:private", title: "--jobs 不校验输入", body: "CLI 会静默忽略非法值" },
    }),
    item("pers", "memory_card", {
      summary: "你倾向于把并发设为 4",
      cardDraft: { scope: "personal", audienceId: "audience:private", title: "你倾向于把并发设为 4", body: "并发偏好 4" },
    }),
    item("patch", "patch", {
      summary: "src/cli/main.ts",
      patchDraft: {
        relativePath: "src/cli/main.ts",
        operation: "modify",
        baseSha256: "a",
        targetSha256: "b",
        stagedArtifactId: "ar_1",
        diffPreview: "--- a/src/cli/main.ts\n+++ b/src/cli/main.ts\n@@ -1,2 +1,3 @@\n-old\n+new\n+newer\n ctx",
      },
    }),
    item("done", "conclusion", { decision: "accepted" }),
  ],
  ...overrides,
});

describe("review selection model", () => {
  it("pre-checks only safe items", () => {
    const p = proposal();
    const choices = p.items.map((i) => [i.itemId, defaultChoice(i)]);
    expect(Object.fromEntries(choices)).toEqual({
      concl: "accept",
      evid: "accept",
      proj: "accept",
      pers: "skip",
      patch: "skip",
      done: "skip",
    });
  });

  it("omits skipped and already-decided items from selections", () => {
    const p = proposal();
    expect(buildSelections(p, initialReview(p))).toEqual([
      { itemId: "concl", action: "accept" },
      { itemId: "evid", action: "accept" },
      { itemId: "proj", action: "accept" },
    ]);
  });

  it("endorsement accepts the personal card as a user confirmation; un-endorsing leaves it pending", () => {
    const p = proposal();
    const endorsed = toggleEndorse(initialReview(p), "pers");
    expect(buildSelections(p, endorsed)).toContainEqual({ itemId: "pers", action: "accept", endorseAsUserConfirmation: true });
    const undone = toggleEndorse(endorsed, "pers");
    expect(buildSelections(p, undone).some((s) => s.itemId === "pers")).toBe(false);
  });

  it("explicit reject is sent; changing away from accept drops the endorsement", () => {
    const p = proposal();
    let r = toggleEndorse(initialReview(p), "pers");
    r = setChoice(r, "pers", "reject");
    expect(buildSelections(p, r)).toContainEqual({ itemId: "pers", action: "reject" });
    expect(r.endorsed.pers).toBeUndefined();
  });

  it("counts diff lines without file headers", () => {
    expect(diffStat("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n+c\n d")).toEqual({ added: 2, removed: 1 });
  });
});

describe("<Letter>", () => {
  const setup = (overrides: Partial<DeskProposal> = {}, currentDeskId = "private:desk_b") => {
    const onJoin = vi.fn().mockResolvedValue({
      proposal: proposal(),
      receipt: { decisions: [{ itemId: "concl", requestedAction: "accept", outcome: "accepted" }] },
    });
    render(<Letter proposal={proposal(overrides)} currentDeskId={currentDeskId} homePath="/home/ada" onJoin={onJoin} />);
    return onJoin;
  };

  it("shows the origin desk badge when read from another desk", () => {
    setup();
    expect(screen.getByText("[Ithaca · ~/projects/Ithaca]")).toBeTruthy();
  });

  it("[ 先放着 ] touches nothing", () => {
    const onJoin = setup();
    fireEvent.click(screen.getByRole("button", { name: "[ 先放着 ]" }));
    expect(onJoin).not.toHaveBeenCalled();
  });

  it("[ 收下所选 ] sends only explicit decisions, with an idempotent requestId", async () => {
    const onJoin = setup();
    fireEvent.click(screen.getByRole("button", { name: "[ 收下所选 ]" }));
    await waitFor(() => expect(onJoin).toHaveBeenCalledTimes(1));
    const [requestId, selections] = onJoin.mock.calls[0]!;
    expect(typeof requestId).toBe("string");
    expect(requestId.length).toBeGreaterThan(8);
    expect(selections).toEqual([
      { itemId: "concl", action: "accept" },
      { itemId: "evid", action: "accept" },
      { itemId: "proj", action: "accept" },
    ]);
    expect(await screen.findByText("收下 1 项")).toBeTruthy();
  });

  it("endorsement button sets endorseAsUserConfirmation; a checked patch and a rejected note are explicit", async () => {
    const onJoin = setup();
    fireEvent.click(screen.getByRole("button", { name: "[ 是的，这是我的偏好 ]" }));
    expect(screen.getByRole("button", { name: "✓ 是的，这是我的偏好" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("checkbox", { name: "收下：src/cli/main.ts" }));
    // cycle the project note: 收下 → 先放着 → 不要
    const chip = screen.getByRole("button", { name: /“--jobs 不校验输入”：收下/ });
    fireEvent.click(chip);
    fireEvent.click(screen.getByRole("button", { name: /“--jobs 不校验输入”：先放着/ }));
    fireEvent.click(screen.getByRole("button", { name: "[ 收下所选 ]" }));
    await waitFor(() => expect(onJoin).toHaveBeenCalledTimes(1));
    const selections = onJoin.mock.calls[0]![1];
    expect(selections).toEqual([
      { itemId: "concl", action: "accept" },
      { itemId: "evid", action: "accept" },
      { itemId: "proj", action: "reject" },
      { itemId: "pers", action: "accept", endorseAsUserConfirmation: true },
      { itemId: "patch", action: "accept" },
    ]);
  });

  it("disables 收下所选 when nothing is explicitly decided", () => {
    setup({ items: [item("patch", "patch", { patchDraft: { relativePath: "a.ts", operation: "create", baseSha256: null, targetSha256: "x", stagedArtifactId: null, diffPreview: "+a" } })] });
    expect((screen.getByRole("button", { name: "[ 收下所选 ]" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("expands a colored unified diff", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "▸ 展开差异" }));
    expect(screen.getByText("+newer").className).toBe("d-add");
    expect(screen.getByText("-old").className).toBe("d-del");
  });
});
