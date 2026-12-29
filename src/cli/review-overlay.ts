import { Key, matchesKey, truncateToWidth, visibleWidth, type Component, type Focusable } from "@earendil-works/pi-tui";
import type { JoinSelectionItem, ProposalItem, ProposalRecord } from "../contracts/types.ts";
import { ansi, formatDiffColored, shortId } from "./theme.ts";

type Choice = "accept" | "reject" | "skip";

export interface ReviewOverlayCallbacks {
  onCommit: (selections: JoinSelectionItem[]) => void;
  onCancel: () => void;
  requestRender: () => void;
}

/**
 * Interactive Claude Code / Pi style Proposal Review modal overlay.
 * Allows selective per-item accept/reject/skip, explicit user endorsement on personal cards,
 * and live diff previews for staged patches before atomic harness.join().
 */
export class ProposalReviewOverlay implements Component, Focusable {
  focused = true;
  readonly capturesViewportInput = true;

  private readonly proposal: ProposalRecord;
  private readonly callbacks: ReviewOverlayCallbacks;
  private readonly choices = new Map<string, Choice>();
  private readonly endorsed = new Set<string>();
  private cursor = 0;

  constructor(proposal: ProposalRecord, callbacks: ReviewOverlayCallbacks) {
    this.proposal = proposal;
    this.callbacks = callbacks;
    for (const item of proposal.items) {
      if (item.decision !== "pending") {
        this.choices.set(item.itemId, "skip");
      } else {
        // Safe default matching §05: pre-check conclusion/evidence/project card, leave patches & personal cards unchecked!
        const defaultAccept =
          item.kind === "conclusion" ||
          item.kind === "evidence" ||
          (item.kind === "memory_card" && item.cardDraft?.scope !== "personal");
        this.choices.set(item.itemId, defaultAccept ? "accept" : "reject");
      }
    }
  }

  invalidate(): void {
    // Stateless render on small proposal list.
  }

  handleInput(data: string): void {
    const items = this.proposal.items;
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.callbacks.onCancel();
      return;
    }
    if (!items.length) {
      if (matchesKey(data, Key.enter)) this.callbacks.onCancel();
      return;
    }
    if (matchesKey(data, Key.up) || data === "k") {
      this.cursor = (this.cursor - 1 + items.length) % items.length;
      this.callbacks.requestRender();
      return;
    }
    if (matchesKey(data, Key.down) || data === "j") {
      this.cursor = (this.cursor + 1) % items.length;
      this.callbacks.requestRender();
      return;
    }
    const current = items[this.cursor]!;
    if (data === " " && current.decision === "pending") {
      const cur = this.choices.get(current.itemId) ?? "reject";
      const next: Choice = cur === "accept" ? "reject" : cur === "reject" ? "skip" : "accept";
      this.choices.set(current.itemId, next);
      this.callbacks.requestRender();
      return;
    }
    if ((data === "e" || data === "E") && current.kind === "memory_card" && current.decision === "pending") {
      if (this.endorsed.has(current.itemId)) {
        this.endorsed.delete(current.itemId);
      } else {
        this.endorsed.add(current.itemId);
        this.choices.set(current.itemId, "accept");
      }
      this.callbacks.requestRender();
      return;
    }
    if (matchesKey(data, Key.enter)) {
      const selections: JoinSelectionItem[] = [];
      for (const item of items) {
        if (item.decision !== "pending") continue;
        const choice = this.choices.get(item.itemId);
        if (choice === "accept" || choice === "reject") {
          selections.push({
            itemId: item.itemId,
            action: choice,
            endorseAsUserConfirmation: choice === "accept" && this.endorsed.has(item.itemId) ? true : undefined,
          });
        }
      }
      if (!selections.length) {
        this.callbacks.onCancel();
        return;
      }
      this.callbacks.onCommit(selections);
    }
  }

  private boxLine(content: string, innerWidth: number): string {
    const truncated = truncateToWidth(content, innerWidth);
    const pad = Math.max(0, innerWidth - visibleWidth(truncated));
    return ansi.cyan("│") + " " + truncated + " ".repeat(pad) + " " + ansi.cyan("│");
  }

  private renderDetail(item: ProposalItem): string[] {
    const out: string[] = [];
    if (item.cardDraft) {
      out.push(ansi.gray(`Card [${item.cardDraft.scope}] aud=${item.cardDraft.audienceId}: ${item.cardDraft.title}`));
      out.push(ansi.white(item.cardDraft.body));
      if (item.cardDraft.scope === "personal") {
        const endorsed = this.endorsed.has(item.itemId);
        out.push(
          endorsed
            ? ansi.green("✓ Endorsed as user_confirmation (press 'e' to undo)")
            : ansi.yellow("⚠ Personal card requires user evidence or press 'e' to explicitly endorse"),
        );
      }
    } else if (item.patchDraft) {
      out.push(ansi.gray(`Patch (${item.patchDraft.operation}) ${item.patchDraft.relativePath}`));
      out.push(...formatDiffColored(item.patchDraft.diffPreview).slice(0, 10));
    } else {
      out.push(ansi.white(item.summary));
      out.push(ansi.gray(`Evidence (${item.evidenceKind}): ${item.evidenceRefs.map(shortId).join(", ")}`));
    }
    return out;
  }

  render(width: number): readonly string[] {
    const outerWidth = Math.max(44, Math.min(width, 96));
    const innerWidth = outerWidth - 4;
    const title = ` Review Proposal ${shortId(this.proposal.id)} · from ${shortId(this.proposal.branchId)} · rev ${this.proposal.revision} `;
    const topFill = Math.max(1, outerWidth - 2 - visibleWidth(title));
    const lines: string[] = [
      ansi.cyan("╭─") + ansi.bold(ansi.brightCyan(title)) + ansi.cyan("─".repeat(Math.max(0, topFill - 1)) + "╮"),
      this.boxLine(ansi.gray(this.proposal.summary), innerWidth),
      this.boxLine("", innerWidth),
    ];

    for (const [idx, item] of this.proposal.items.entries()) {
      const selected = idx === this.cursor;
      const pointer = selected ? ansi.brightCyan("▸") : " ";
      let badge: string;
      if (item.decision !== "pending") {
        badge = ansi.gray(`[${item.decision}]`);
      } else {
        const c = this.choices.get(item.itemId) ?? "reject";
        badge = c === "accept" ? ansi.green("[x]") : c === "reject" ? ansi.red("[ ]") : ansi.gray("[-]");
      }
      const endorseTag = this.endorsed.has(item.itemId) ? ansi.green(" ★endorsed") : "";
      const row = `${pointer} ${badge} ${ansi.cyan(item.kind.padEnd(11))} ${item.summary}${endorseTag}`;
      lines.push(this.boxLine(selected ? ansi.bold(row) : row, innerWidth));
    }

    const activeItem = this.proposal.items[this.cursor];
    if (activeItem) {
      lines.push(this.boxLine(ansi.gray("─".repeat(innerWidth)), innerWidth));
      for (const detailLine of this.renderDetail(activeItem)) {
        lines.push(this.boxLine(detailLine, innerWidth));
      }
    }

    lines.push(this.boxLine("", innerWidth));
    lines.push(
      this.boxLine(
        ansi.gray("↑/↓ move · Space accept/reject/skip · e endorse personal card · Enter join · Esc close"),
        innerWidth,
      ),
    );
    lines.push(ansi.cyan("╰" + "─".repeat(outerWidth - 2) + "╯"));
    return lines;
  }
}
