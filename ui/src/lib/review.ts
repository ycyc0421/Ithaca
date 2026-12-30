import type { JoinSelectionItem, ProposalItem, ProposalRecord } from "../api/types.ts";

/**
 * Letter review: the safe, non-destructive selection model.
 *
 *   accept – 收下      reject – 不要      skip – 先放着 (stays pending)
 *
 * Only explicit accept/reject decisions are ever sent to the kernel. Anything
 * the human did not decide on is *omitted*, so closing the drawer, pressing
 * `先放着`, or leaving a patch unchecked never rejects anything.
 */
export type ItemChoice = "accept" | "skip" | "reject";

export interface LetterReview {
  choices: Record<string, ItemChoice>;
  endorsed: Record<string, boolean>;
}

export function isPersonalCard(item: ProposalItem): boolean {
  return item.kind === "memory_card" && item.cardDraft?.scope === "personal";
}

export function isReviewable(item: ProposalItem): boolean {
  return item.decision === "pending";
}

/** Safe defaults: conclusions, evidence and non-personal cards pre-checked; patches and personal cards not. */
export function defaultChoice(item: ProposalItem): ItemChoice {
  if (!isReviewable(item)) return "skip";
  if (item.kind === "conclusion" || item.kind === "evidence") return "accept";
  if (item.kind === "memory_card") return isPersonalCard(item) ? "skip" : "accept";
  return "skip"; // patch
}

export function initialReview(proposal: Pick<ProposalRecord, "items">): LetterReview {
  const choices: Record<string, ItemChoice> = {};
  for (const item of proposal.items) choices[item.itemId] = defaultChoice(item);
  return { choices, endorsed: {} };
}

export function setChoice(review: LetterReview, itemId: string, choice: ItemChoice): LetterReview {
  const endorsed = { ...review.endorsed };
  if (choice !== "accept") delete endorsed[itemId];
  return { choices: { ...review.choices, [itemId]: choice }, endorsed };
}

export function nextChoice(choice: ItemChoice): ItemChoice {
  return choice === "accept" ? "skip" : choice === "skip" ? "reject" : "accept";
}

/** `[ 是的，这是我的偏好 ]` — first-person endorsement implies accepting the card. */
export function toggleEndorse(review: LetterReview, itemId: string): LetterReview {
  if (review.endorsed[itemId]) {
    const endorsed = { ...review.endorsed };
    delete endorsed[itemId];
    return { choices: { ...review.choices, [itemId]: "skip" }, endorsed };
  }
  return {
    choices: { ...review.choices, [itemId]: "accept" },
    endorsed: { ...review.endorsed, [itemId]: true },
  };
}

export function buildSelections(proposal: Pick<ProposalRecord, "items">, review: LetterReview): JoinSelectionItem[] {
  const out: JoinSelectionItem[] = [];
  for (const item of proposal.items) {
    if (!isReviewable(item)) continue;
    const choice = review.choices[item.itemId] ?? defaultChoice(item);
    if (choice === "skip") continue;
    const sel: JoinSelectionItem = { itemId: item.itemId, action: choice };
    if (choice === "accept" && item.kind === "memory_card" && review.endorsed[item.itemId]) {
      sel.endorseAsUserConfirmation = true;
    }
    out.push(sel);
  }
  return out;
}

export interface DiffStat {
  added: number;
  removed: number;
}

export function diffStat(diff: string): DiffStat {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}
