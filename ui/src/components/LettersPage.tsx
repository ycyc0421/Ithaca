import { useMemo, useRef, useState } from "react";
import { newId } from "../api/client.ts";
import type { DeskProposal, JoinSelectionItem, ProposalItem, ProposalRecord, ReceiptRecord } from "../api/types.ts";
import type { DeskModel } from "../hooks/useDesk.ts";
import { relativeTime, tildify } from "../lib/format.ts";
import { provenanceBadge } from "../lib/provenance.ts";
import {
  buildSelections,
  diffStat,
  initialReview,
  isPersonalCard,
  isReviewable,
  nextChoice,
  setChoice,
  toggleEndorse,
  type ItemChoice,
  type LetterReview,
} from "../lib/review.ts";
import { Markdown } from "./Markdown.tsx";

export function LettersPage({ deskId, model, homePath }: { deskId: string; model: DeskModel; homePath: string | null }) {
  const letters = model.openProposals;
  return (
    <div className="letters-page">
      <h3 className="page-title">回信 <span className="muted">· 方便时再看，不看也不会替你决定</span></h3>
      {!letters.length && <p className="page-empty">没有待看的回信。</p>}
      {letters.map((p) => (
        <Letter
          key={`${p.id}:${p.revision}`}
          proposal={p}
          currentDeskId={deskId}
          homePath={homePath}
          onJoin={(requestId, selections) => model.join(p.id, requestId, selections)}
        />
      ))}
    </div>
  );
}

const CHOICE_LABEL: Record<ItemChoice, string> = { accept: "收下", skip: "先放着", reject: "不要" };

const DECISION_LABEL: Record<string, string> = {
  applying: "正在收下…",
  accepted: "已收下",
  rejected: "已退回",
  conflict: "有冲突",
  already_satisfied: "早已如此",
  interrupted: "中途停了",
};

function DiffView({ diff }: { diff: string }) {
  return (
    <pre className="diff">
      {diff.split("\n").map((line, i) => {
        const cls =
          line.startsWith("+++") || line.startsWith("---")
            ? "d-file"
            : line.startsWith("@@")
              ? "d-hunk"
              : line.startsWith("+")
                ? "d-add"
                : line.startsWith("-")
                  ? "d-del"
                  : "d-ctx";
        return (
          <span key={i} className={cls}>
            {line || " "}
            {"\n"}
          </span>
        );
      })}
    </pre>
  );
}

function ItemRow({
  item,
  choice,
  endorsed,
  onChoice,
  onEndorse,
}: {
  item: ProposalItem;
  choice: ItemChoice;
  endorsed: boolean;
  onChoice: (c: ItemChoice) => void;
  onEndorse: () => void;
}) {
  const [showDiff, setShowDiff] = useState(false);
  const reviewable = isReviewable(item);
  const personal = isPersonalCard(item);
  const patch = item.patchDraft;
  const stat = patch ? diffStat(patch.diffPreview) : null;
  const title = item.cardDraft
    ? `“${item.cardDraft.title}”`
    : patch
      ? patch.relativePath
      : item.kind === "conclusion"
        ? "结论"
        : `证据 · ${item.summary}`;
  const refs = item.evidenceRefs.length;

  return (
    <li className={`letter-item kind-${item.kind} choice-${choice}${reviewable ? "" : " is-decided"}`}>
      <div className="letter-item-line">
        {reviewable ? (
          <input
            type="checkbox"
            className="letter-check"
            checked={choice === "accept"}
            aria-label={`收下：${title}`}
            onChange={(e) => onChoice(e.target.checked ? "accept" : "skip")}
          />
        ) : (
          <span className="letter-check-done" aria-hidden="true">·</span>
        )}
        <span className="letter-item-title">{title}</span>
        {stat && (
          <span className="diffstat">
            <span className="d-add">+{stat.added}</span> <span className="d-del">−{stat.removed}</span>
          </span>
        )}
        {item.kind === "conclusion" && (
          <span className="muted letter-item-note">上面这段{refs > 0 ? ` · 附 ${refs} 处出处` : ""}</span>
        )}
        {item.kind === "evidence" && refs > 0 && <span className="muted letter-item-note">{refs} 处出处</span>}
        {item.cardDraft && !personal && item.summary !== item.cardDraft.title && (
          <span className="muted letter-item-note">{item.summary}</span>
        )}
        <span className="spacer" />
        {reviewable ? (
          <button
            type="button"
            className={`choice-chip c-${choice}`}
            title="收下 / 先放着 / 不要"
            aria-label={`${title}：${CHOICE_LABEL[choice]}（点击切换）`}
            onClick={() => onChoice(nextChoice(choice))}
          >
            {CHOICE_LABEL[choice]}
          </button>
        ) : (
          <span className="muted">{DECISION_LABEL[item.decision] ?? item.decision}</span>
        )}
      </div>

      {item.cardDraft && (
        <div className="letter-card">
          <p>{item.cardDraft.body}</p>
          <p className="muted">
            <span className="badge">{provenanceBadge(item.evidenceKind)}</span>
            {personal && item.evidenceKind === "model_inference" && " 这是我在这次工作里的推断，你没有这样说过。"}
          </p>
          {personal && reviewable && (
            <button type="button" className={`endorse${endorsed ? " is-endorsed" : ""}`} aria-pressed={endorsed} onClick={onEndorse}>
              {endorsed ? "✓ 是的，这是我的偏好" : "[ 是的，这是我的偏好 ]"}
            </button>
          )}
        </div>
      )}

      {patch && (
        <div className="letter-patch">
          <button type="button" className="quiet-button" aria-expanded={showDiff} onClick={() => setShowDiff((v) => !v)}>
            {showDiff ? "▾ 收起差异" : "▸ 展开差异"}
          </button>
          <span className="muted"> {patch.operation === "create" ? "新建" : patch.operation === "delete" ? "删除" : "修改"}</span>
          {showDiff && (patch.binary ? <p className="muted">二进制文件，无法预览</p> : <DiffView diff={patch.diffPreview} />)}
        </div>
      )}
      {item.errorText && <p className="letter-error">{item.errorText}</p>}
    </li>
  );
}

function outcomeLine(receipt: ReceiptRecord): string {
  const n = (o: string) => receipt.decisions.filter((d) => d.outcome === o).length;
  const parts = [
    n("accepted") + n("already_adopted") + n("already_satisfied") ? `收下 ${n("accepted") + n("already_adopted") + n("already_satisfied")} 项` : "",
    n("rejected") ? `退回 ${n("rejected")} 项` : "",
    n("conflict") ? `${n("conflict")} 项有冲突` : "",
    n("denied") ? `${n("denied")} 项被拒绝` : "",
    n("error") ? `${n("error")} 项出错` : "",
  ].filter(Boolean);
  return parts.join(" · ") || "已处理";
}

/**
 * One open Proposal, as a letter on stationery. Closing it or pressing
 * `先放着` touches nothing; `收下所选` sends only explicit accept/reject.
 */
export function Letter({
  proposal,
  currentDeskId,
  homePath,
  onJoin,
}: {
  proposal: DeskProposal;
  currentDeskId: string;
  homePath: string | null;
  onJoin: (requestId: string, selections: JoinSelectionItem[]) => Promise<{ proposal: ProposalRecord; receipt: ReceiptRecord }>;
}) {
  const [review, setReview] = useState<LetterReview>(() => initialReview(proposal));
  const [folded, setFolded] = useState(false);
  const [state, setState] = useState<"idle" | "sending" | "done" | "error">("idle");
  const [message, setMessage] = useState<string | null>(null);
  // One requestId per decision attempt: a double click or retry is idempotent.
  const requestId = useRef<string>(newId());

  const groups = useMemo(() => {
    const body = proposal.items.filter((i) => i.kind === "conclusion" || i.kind === "evidence");
    const notes = proposal.items.filter((i) => i.kind === "memory_card" && !isPersonalCard(i));
    const aboutYou = proposal.items.filter(isPersonalCard);
    const patches = proposal.items.filter((i) => i.kind === "patch");
    return { body, notes, aboutYou, patches };
  }, [proposal.items]);

  const selections = buildSelections(proposal, review);
  const conclusionText = groups.body
    .filter((i) => i.kind === "conclusion")
    .map((i) => i.summary)
    .join("\n\n");
  const foreign = proposal.surfaceId !== currentDeskId;

  const accept = async () => {
    if (!selections.length || state === "sending") return;
    setState("sending");
    setMessage(null);
    try {
      const r = await onJoin(requestId.current, selections);
      setState("done");
      setMessage(outcomeLine(r.receipt));
      requestId.current = newId();
    } catch (err) {
      setState("error");
      setMessage(`没收成：${(err as Error).message}`);
    }
  };

  const row = (item: ProposalItem) => (
    <ItemRow
      key={item.itemId}
      item={item}
      choice={review.choices[item.itemId] ?? "skip"}
      endorsed={Boolean(review.endorsed[item.itemId])}
      onChoice={(c) => setReview((r) => setChoice(r, item.itemId, c))}
      onEndorse={() => setReview((r) => toggleEndorse(r, item.itemId))}
    />
  );

  return (
    <article className={`letter${folded ? " is-folded" : ""}`} aria-label={`回信：${proposal.summary}`}>
      <header className="letter-head">
        <h4>回信 · {proposal.summary}</h4>
        <span className="muted">来自 {relativeTime(proposal.createdAt)}</span>
      </header>
      {foreign && (
        <p className="letter-origin">
          [{proposal.deskTitle}
          {proposal.workspaceRoot ? ` · ${tildify(proposal.workspaceRoot, homePath)}` : ""}]
        </p>
      )}
      {!folded && (
        <>
          {conclusionText && (
            <div className="letter-body prose">
              <Markdown text={conclusionText} />
            </div>
          )}
          <div className="letter-rule">
            <span>带回来的东西</span>
          </div>
          {(groups.body.length > 0 || groups.notes.length > 0) && (
            <ul className="letter-items">
              {groups.body.map(row)}
              {groups.notes.map(row)}
            </ul>
          )}
          {groups.aboutYou.length > 0 && (
            <>
              <h5 className="letter-section">关于你</h5>
              <ul className="letter-items">{groups.aboutYou.map(row)}</ul>
            </>
          )}
          {groups.patches.length > 0 && (
            <>
              <h5 className="letter-section">文件改动</h5>
              <ul className="letter-items">{groups.patches.map(row)}</ul>
            </>
          )}
        </>
      )}
      <footer className="letter-foot">
        {message && <span className={`letter-message${state === "error" ? " is-error" : ""}`}>{message}</span>}
        <span className="spacer" />
        <button type="button" className="quiet-button" onClick={() => setFolded((f) => !f)}>
          {folded ? "[ 再看看 ]" : "[ 先放着 ]"}
        </button>
        {!folded && (
          <button type="button" className="ink-button" disabled={!selections.length || state === "sending"} onClick={() => void accept()}>
            {state === "sending" ? "收下中…" : "[ 收下所选 ]"}
          </button>
        )}
      </footer>
    </article>
  );
}
