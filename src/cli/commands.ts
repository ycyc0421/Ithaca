import type { SlashCommand } from "@earendil-works/pi-tui";
import type { FileCredentialStore } from "../config/auth-store.ts";
import { initConfigFile, type LoadedIthacaConfig } from "../config/config.ts";
import type { IthacaPaths } from "../config/paths.ts";
import type { DefaultIthacaHarness } from "../harness/harness.ts";
import type { BranchRecord, JoinSelectionItem, ProposalRecord } from "../contracts/types.ts";
import { ansi, shortId } from "./theme.ts";

function workerModes(harness: DefaultIthacaHarness) {
  return `workWorkspaceMode=${harness.workWorkspaceMode} · proposalJoinMode=${harness.getProposalJoinMode()}`;
}

export interface CliSessionState {
  identityId: string;
  activeSurfaceId: string;
  workspaceRoot: string;
  dbPath: string;
  modeLabel: string;
  paths?: IthacaPaths;
  config?: LoadedIthacaConfig;
  authStore?: FileCredentialStore;
  availableModels?: Array<{ provider: string; modelId: string }>;
}

export interface CommandOutcome {
  output?: string;
  openReviewProposal?: ProposalRecord;
  clearScreen?: boolean;
  quit?: boolean;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: "help", description: "Show available Ithaca commands" },
  { name: "status", description: "Show identity, surface, model, budget, jobs & inbox summary" },
  { name: "jobs", description: "List background work branches and staged patches" },
  { name: "stop", description: "Stop active background work on this surface", argumentHint: "<branchId|all>" },
  { name: "fork", description: "Fork a background work branch", argumentHint: "<goal>" },
  { name: "split", description: "Split foreground cleanly from pre-work anchor", argumentHint: "[note]" },
  { name: "steer", description: "Send a scoped steer update to a work branch", argumentHint: "<branchId> <text>" },
  { name: "distill", description: "Run native Suffix-Only distillation into a Proposal", argumentHint: "[branchId]" },
  { name: "compact", description: "Run native Suffix-Only compaction checkpoint on foreground", argumentHint: "[keepRecent]" },
  { name: "review", description: "Open interactive Proposal review checklist", argumentHint: "[proposalId]" },
  { name: "accept", description: "Accept proposal item(s) directly", argumentHint: "<proposalId> <itemId...>" },
  { name: "reject", description: "Reject proposal item(s) directly", argumentHint: "<proposalId> <itemId...>" },
  { name: "inspect", description: "Inspect exact LLM prompt/tools or an entity/artifact by ID", argumentHint: "[ref]" },
  { name: "memory", description: "List active memories and their keys" },
  { name: "forget", description: "Forget one memory", argumentHint: "<cardShortId|query>" },
  { name: "cards", description: "List memory cards and their history" },
  { name: "surface", description: "Switch or create an audience surface (e.g. private, group:lab)", argumentHint: "<surfaceId>" },
  { name: "revoke", description: "Live-revoke a scope or glob path (T11)", argumentHint: "<scope>" },
  { name: "cancel", description: "Cancel a background work branch", argumentHint: "<branchId>" },
  { name: "join-mode", description: "Show or switch proposal handling", argumentHint: "[auto_clean|review]" },
  { name: "mode", description: "Switch forkMode: model_assisted | harness_driven", argumentHint: "<forkMode>" },
  { name: "model", description: "Show or switch default model (provider/modelId)", argumentHint: "[provider/modelId]" },
  { name: "config", description: "Show ~/.ithaca paths & active config (or /config init)", argumentHint: "[init]" },
  { name: "auth", description: "Manage ~/.ithaca/auth.json credentials (0600)", argumentHint: "[set|remove ...]" },
  { name: "clear", description: "Clear screen (persisted SQLite history is untouched)" },
  { name: "quit", description: "Exit Ithaca cleanly" },
];

function matchesRef(id: string, token: string): boolean {
  return id === token || shortId(id) === token || id.startsWith(token) || id.endsWith(token);
}

export function resolveBranchRef(harness: DefaultIthacaHarness, identityId: string, token: string): string {
  const exact = harness.store.getBranch(token);
  if (exact && exact.identityId === identityId) return exact.id;
  const all = harness.store.listBranches(identityId);
  const matched = all.filter((b) => matchesRef(b.id, token));
  if (matched.length === 1) return matched[0]!.id;
  throw new Error(matched.length > 1 ? `Ambiguous branch reference: ${token}` : `Unknown branch: ${token}`);
}

export function resolveProposalRef(
  harness: DefaultIthacaHarness, identityId: string, token?: string, surfaceId?: string,
): ProposalRecord {
  const visible = (proposal: ProposalRecord) => !surfaceId || harness.inspect(proposal.id, surfaceId).allowed;
  if (!token) {
    const open = harness.store.listProposals(identityId, { status: "open" }).filter(visible);
    if (!open.length) throw new Error("No open proposals in Review Inbox.");
    return open.at(-1)!;
  }
  const exact = harness.store.getProposal(token);
  if (exact && exact.identityId === identityId && visible(exact)) return exact;
  const all = harness.store.listProposals(identityId);
  const matched = all.filter((p) => matchesRef(p.id, token) && visible(p));
  if (matched.length === 1) return matched[0]!;
  throw new Error(matched.length > 1 ? `Ambiguous proposal reference: ${token}` : `Unknown proposal: ${token}`);
}

export function formatContextWatermark(tokenEstimate: number, softLimit: number, hardReserve: number): string {
  const hardLimit = softLimit + hardReserve;
  const pct = softLimit > 0 ? Math.round((tokenEstimate / softLimit) * 100) : 0;
  const width = 12;
  const filled = Math.max(0, Math.min(width, Math.round((tokenEstimate / Math.max(1, softLimit)) * width)));
  const bar = "█".repeat(filled) + "░".repeat(width - filled);
  const color = tokenEstimate >= hardLimit ? ansi.red : tokenEstimate >= softLimit ? ansi.yellow : ansi.green;
  return `${color(`[${bar}]`)} ~${tokenEstimate} / soft ${softLimit} / hard ${hardLimit} tok (${pct}% of soft)`;
}

const statusMetrics = new WeakMap<DefaultIthacaHarness, {
  branchId: string;
  headEventId: string | null;
  policyVersion: number;
  tokenEstimate: number;
}>();

function statusTokens(harness: DefaultIthacaHarness, branch: BranchRecord, policyVersion: number): number {
  const cached = statusMetrics.get(harness);
  if (cached?.branchId === branch.id && cached.headEventId === branch.headEventId && cached.policyVersion === policyVersion) {
    return cached.tokenEstimate;
  }
  const { tokenEstimate } = harness.project(branch.id);
  statusMetrics.set(harness, { branchId: branch.id, headEventId: branch.headEventId, policyVersion, tokenEstimate });
  return tokenEstimate;
}

function activeJobs(harness: DefaultIthacaHarness, state: CliSessionState) {
  return harness.store.listBranches(state.identityId, {
    surfaceId: state.activeSurfaceId,
    lifecycleStatus: "active",
    role: "work",
  }).filter((b) => ["running", "suspended", "queued"].includes(b.runStatus) || harness.isDistilling(b.id));
}

function jobLabel(harness: DefaultIthacaHarness, branch: BranchRecord): string {
  const status = harness.isDistilling(branch.id) ? "distilling" : branch.runStatus;
  return `${shortId(branch.id)} [${branch.lifecycleStatus}/${status}] ${branch.goal?.replace(/\s+/g, " ") ?? "(no goal)"}`;
}

export function formatStatusBar(harness: DefaultIthacaHarness, state: CliSessionState): string {
  const global = harness.store.getIdentity(state.identityId);
  const surface = harness.store.getSurface(state.activeSurfaceId);
  if (!global || !surface) return "Ithaca · uninitialized";
  const identity = harness.effectiveIdentity(global);

  const fg = surface.foregroundBranchId ? harness.store.getBranch(surface.foregroundBranchId) : null;
  const activeWork = activeJobs(harness, state);
  const openProposals = harness.store.listProposals(state.identityId, { surfaceId: surface.id, status: "open" });

  const modelStr = `${identity.config.defaultModel.provider}/${identity.config.defaultModel.modelId}`;
  const fgBadge = fg ? `${shortId(fg.id)}[${fg.runStatus}]` : "none";
  const surfaceColor = surface.audienceKind === "private" ? ansi.green : ansi.yellow;
  const parts = [
    ansi.bold(ansi.brightCyan("Ithaca")),
    surfaceColor(`● ${surface.id}`),
    ansi.gray(`fg:${fgBadge}`),
    ansi.cyan(modelStr),
    ansi.gray(`mode:${identity.config.forkMode}`),
  ];
  if (fg && harness.isCompacting(fg.id)) {
    parts.push(ansi.brightCyan("◎ compacting…"));
  }
  if (activeWork.length > 0) {
    parts.push(ansi.yellow(`⚡ ${activeWork.length} bg job${activeWork.length > 1 ? "s" : ""}`));
  }
  if (openProposals.length > 0) {
    parts.push(ansi.magenta(`📥 ${openProposals.length} proposal${openProposals.length > 1 ? "s" : ""} (/review)`));
  }
  if (fg) {
    const tokenEstimate = statusTokens(harness, fg, identity.policyVersion);
    const pct = Math.round((tokenEstimate / Math.max(1, identity.config.compaction.softLimitTokens)) * 100);
    const ctxColor = pct >= 100 ? ansi.yellow : ansi.gray;
    parts.push(ctxColor(`ctx:${pct}%`));
  }
  const cacheTotal = identity.budgetUsed.inputTokens + identity.budgetUsed.cacheReadTokens;
  if (identity.budgetUsed.cacheReadTokens > 0 && cacheTotal > 0) {
    const hitPct = Math.round((identity.budgetUsed.cacheReadTokens / cacheTotal) * 100);
    parts.push(ansi.green(`cache:${hitPct}%`));
  }
  const used = identity.budgetUsed.inputTokens + identity.budgetUsed.outputTokens;
  parts.push(ansi.gray(`tok:${used} total`));
  const jobs = activeWork.map((branch) => ansi.yellow(`  ↳ ${jobLabel(harness, branch)}`));
  return [parts.join(ansi.gray(" · ")), ...jobs].join("\n");
}

export function formatProposalPlain(proposal: ProposalRecord): string {
  const lines = [
    `${ansi.bold(`Proposal ${shortId(proposal.id)}`)} (full: ${proposal.id} · from ${shortId(proposal.branchId)} · rev ${proposal.revision} · status: ${proposal.status})`,
    `Summary: ${proposal.summary}`,
    "",
  ];
  for (const [idx, item] of proposal.items.entries()) {
    const mark =
      item.decision === "accepted" || item.decision === "already_satisfied"
        ? ansi.green("[accepted]")
        : item.decision === "rejected"
          ? ansi.gray("[rejected]")
          : item.decision === "conflict"
            ? ansi.red("[conflict]")
            : ansi.yellow("[pending]");
    lines.push(`  ${idx + 1}. ${mark} ${ansi.cyan(item.kind)} (${shortId(item.itemId)}) — ${item.summary}`);
    const report = item.evidenceRefs.find((ref) => ref.startsWith("ar_"));
    if (report) lines.push(ansi.gray(`     Full report: /inspect ${report}`));
    if (item.cardDraft) {
      lines.push(ansi.gray(`     card [${item.cardDraft.scope}] ${item.cardDraft.title}: ${item.cardDraft.body}`));
    }
    if (item.patchDraft) {
      lines.push(ansi.gray(`     patch ${item.patchDraft.operation} ${item.patchDraft.relativePath}`));
      for (const dline of item.patchDraft.diffPreview.split("\n").slice(0, 8)) {
        lines.push(`       ${dline}`);
      }
    }
  }
  lines.push("");
  lines.push(ansi.gray(`Tip: /accept ${shortId(proposal.id)} <itemId...>  or  /reject ${shortId(proposal.id)} <itemId...>`));
  return lines.join("\n");
}

export async function executeSlashCommand(
  rawLine: string,
  harness: DefaultIthacaHarness,
  state: CliSessionState,
  opts?: { interactiveTui?: boolean },
): Promise<CommandOutcome> {
  const trimmed = rawLine.trim();
  const spaceIdx = trimmed.indexOf(" ");
  const cmd = (spaceIdx < 0 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).toLowerCase();
  const rest = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx + 1).trim();

  const global = harness.store.getIdentity(state.identityId);
  const surface = harness.store.getSurface(state.activeSurfaceId);
  if (!global || !surface) throw new Error("Identity or surface not initialized.");
  const identity = harness.effectiveIdentity(global);

  switch (cmd) {
    case "help":
    case "h": {
      const rows = SLASH_COMMANDS.map(
        (c) => `  ${ansi.brightCyan("/" + c.name.padEnd(10))} ${c.argumentHint ? ansi.yellow(c.argumentHint.padEnd(20)) : " ".repeat(20)} ${c.description ?? ""}`,
      );
      return {
        output: [
          ansi.bold("Ithaca Commands (Pi Minimal Surface)"),
          ...rows,
          "",
          ansi.gray("Hint: While foreground work is suspended, just type a new message to split immediately."),
        ].join("\n"),
      };
    }

    case "status": {
      const fg = surface.foregroundBranchId ? harness.store.getBranch(surface.foregroundBranchId) : null;
      const work = harness.store.listBranches(identity.id, { surfaceId: surface.id, role: "work" });
      const openProps = harness.store.listProposals(identity.id, { surfaceId: surface.id, status: "open" });
      const cards = harness.visibleMemoryCards(surface.id);
      const tokenEstimate = fg ? statusTokens(harness, fg, identity.policyVersion) : null;
      const cacheTotal = identity.budgetUsed.inputTokens + identity.budgetUsed.cacheReadTokens;
      const hitStr =
        identity.budgetUsed.cacheReadTokens > 0 && cacheTotal > 0
          ? ` (${Math.round((identity.budgetUsed.cacheReadTokens / cacheTotal) * 100)}% hit)`
          : "";
      return {
        output: [
          ansi.bold(`Identity: ${identity.name} (${shortId(identity.id)})`),
          `  Mode       : ${state.modeLabel}`,
          ...(state.paths ? [`  Home Dir   : ${state.paths.homeDir}`] : []),
          `  Workspace  : ${state.workspaceRoot}`,
          `  Workers    : ${workerModes(harness)}`,
          `  SQLite DB  : ${state.dbPath}`,
          `  Surface    : ${surface.id} (${surface.audienceKind}) · allowed=[${surface.allowedScopes.join(", ")}]`,
          `  Foreground : ${fg ? `${fg.id} (${fg.runStatus}, headVer=${fg.headVersion})` : "none"}`,
          ...(tokenEstimate !== null
            ? [
                `  Context    : ${formatContextWatermark(
                  tokenEstimate,
                  identity.config.compaction.softLimitTokens,
                  identity.config.compaction.hardReserveTokens,
                )}`,
              ]
            : []),
          `  Model      : ${identity.config.defaultModel.provider}/${identity.config.defaultModel.modelId} · forkMode=${identity.config.forkMode}`,
          `  Policy     : v${identity.policyVersion} · revoked=[${identity.revokedScopes.join(", ")}]`,
          `  Usage      : ${identity.budgetUsed.inputTokens + identity.budgetUsed.outputTokens} tok, ${identity.budgetUsed.turns} turns total, reserved=${identity.budgetReservedTokens}`,
          `  Budget     : ${state.config?.budgetLimit.maxTokens ?? identity.budgetLimit.maxTokens} tok, ${state.config?.budgetLimit.maxTurns ?? identity.budgetLimit.maxTurns} turns per run`,
          `  KV Cache   : read=${identity.budgetUsed.cacheReadTokens} tok, write=${identity.budgetUsed.cacheWriteTokens} tok${hitStr}`,
          `  Work / Box : ${work.length} work branch(es) · ${openProps.length} open proposal(s) · ${cards.length} active card(s)`,
        ].join("\n"),
      };
    }

    case "jobs": {
      const branches = harness.store.listBranches(identity.id, { surfaceId: surface.id, role: "work" });
      if (!branches.length) return { output: ansi.gray("No background work branches on this surface.") };
      const lines = [ansi.bold(`Background Work Branches (${surface.id}):`)];
      for (const b of branches) {
        const staged = Object.keys(b.overlay).filter((k) => b.overlay[k]?.stagedArtifactId || b.overlay[k]?.deleted).length;
        const used = b.budgetUsed.inputTokens + b.budgetUsed.outputTokens;
        lines.push(
          `  ${ansi.cyan(jobLabel(harness, b))} ${ansi.gray(`· staged=${staged} · tok=${used}`)}`,
        );
      }
      return { output: lines.join("\n") };
    }

    case "stop": {
      if (!rest) return { output: ansi.yellow("Usage: /stop <branchId|all>") };
      const jobs = activeJobs(harness, state);
      const targets = rest === "all" ? jobs : jobs.filter((b) => matchesRef(b.id, rest));
      if (rest !== "all" && targets.length > 1) {
        throw new Error(`Ambiguous branch reference: ${rest}. Use a full branch ID.`);
      }
      if (!targets.length) return { output: ansi.yellow("No matching active background work on this surface.") };
      for (const branch of targets) harness.cancel(branch.id, "Stopped via /stop");
      return { output: ansi.yellow(`Stopped ${targets.map((b) => shortId(b.id)).join(", ")}`) };
    }

    case "fork": {
      if (!rest) return { output: ansi.yellow("Usage: /fork <goal>") };
      if (!surface.foregroundBranchId) throw new Error("No foreground branch to fork from.");
      const fg = harness.store.getBranch(surface.foregroundBranchId)!;
      if (!fg.headEventId) {
        return { output: ansi.yellow("Send at least one message first so there is an anchor to fork from.") };
      }
      const anchor = harness.anchor(fg.id);
      const worker = harness.fork(anchor.id, { goal: rest, role: "work", workspaceMode: harness.workWorkspaceMode });
      void harness.launchBackgroundWork(worker.id);
      return {
        output: `${ansi.green("✓ Forked")} ${ansi.cyan(shortId(worker.id))} from ${shortId(anchor.id)} · running in background: "${rest}"`,
      };
    }

    case "split": {
      if (!surface.foregroundBranchId) throw new Error("No foreground branch.");
      const fg = harness.store.getBranch(surface.foregroundBranchId)!;
      if (!fg.headEventId) return { output: ansi.yellow("Foreground has no events to split.") };
      let anchorId = harness.getPreWorkAnchor(fg.id);
      if (!anchorId) {
        const ancestry = harness.store.getAncestry(fg.headEventId);
        const firstClosed = ancestry.find((e) => e.kind === "assistant") ?? ancestry[0];
        if (!firstClosed) return { output: ansi.yellow("Cannot find an earlier anchor to split to.") };
        // Plant an anchor on the current head if no pre-work anchor exists.
        anchorId = harness.anchor(fg.id).id;
      }
      const splitRes = harness.split({
        surfaceId: surface.id,
        oldBranchId: fg.id,
        anchorId,
        keepEventIds: harness.userEventsSinceAnchor(fg, anchorId),
        workerGoal: rest || fg.goal || "Background work",
        workerStatusNote: rest || `Moved ${shortId(fg.id)} to background.`,
      });
      return {
        output: `${ansi.green("✓ Split foreground")}: old ${ansi.cyan(shortId(splitRes.workerBranch.id))} -> work, new foreground ${ansi.brightCyan(shortId(splitRes.newForegroundBranch.id))}`,
      };
    }

    case "steer": {
      const parts = rest.split(/\s+/);
      const targetToken = parts[0];
      const note = parts.slice(1).join(" ").trim();
      if (!targetToken || !note) return { output: ansi.yellow("Usage: /steer <branchId> <instruction>") };
      const targetId = resolveBranchRef(harness, identity.id, targetToken);
      const fgId = surface.foregroundBranchId;
      if (!fgId) throw new Error("No foreground branch.");
      const fgEvent = harness.store.appendEvent({
        identityId: identity.id,
        surfaceId: surface.id,
        branchId: fgId,
        kind: "user",
        payload: { text: `[Steer ${shortId(targetId)}] ${note}` },
        secrecy: surface.allowedScopes,
        audience: surface.allowedScopes,
        evidenceKind: "user_statement",
      });
      const item = harness.steer(targetId, fgEvent.id, note);
      return {
        output: `${ansi.green("✓ Steer queued")} (${shortId(item.id)}) -> ${ansi.cyan(shortId(targetId))}: "${note}"`,
      };
    }

    case "distill": {
      let targetId: string;
      if (rest) {
        targetId = resolveBranchRef(harness, identity.id, rest);
      } else {
        const work = harness.store.listBranches(identity.id, { surfaceId: surface.id, role: "work" });
        if (!work.length) return { output: ansi.yellow("No work branch found. Specify /distill <branchId>.") };
        targetId = work.at(-1)!.id;
      }
      const proposal = await harness.distill(targetId);
      if (proposal.status === "resolved") {
        return { output: ansi.green(`Proposal ${shortId(proposal.id)} resolved`) };
      }
      if (opts?.interactiveTui) {
        return {
          output: `${ansi.green("✓ Distilled")} ${shortId(targetId)} -> Proposal ${ansi.magenta(shortId(proposal.id))} (${proposal.items.length} item(s)). Opening review...`,
          openReviewProposal: proposal,
        };
      }
      return { output: formatProposalPlain(proposal) };
    }

    case "compact": {
      if (!surface.foregroundBranchId) throw new Error("No foreground branch.");
      let keepRecentEvents: number | undefined;
      if (rest) {
        keepRecentEvents = Number.parseInt(rest, 10);
        if (Number.isNaN(keepRecentEvents) || keepRecentEvents < 0) {
          return { output: ansi.yellow("Usage: /compact [keepRecentEvents>=0]") };
        }
      }
      const ckpt = await harness.compact(
        surface.foregroundBranchId,
        keepRecentEvents !== undefined ? { keepRecentEvents } : undefined,
      );
      const payload = ckpt.payload as { epochNo: number; summary: string; coveredThroughEventId: string };
      return {
        output: [
          `${ansi.green("✓ Compacted foreground")} -> Epoch ${payload.epochNo} (${shortId(ckpt.id)})`,
          `  Covered through: ${shortId(payload.coveredThroughEventId)}`,
          `  Summary        : ${payload.summary}`,
        ].join("\n"),
      };
    }

    case "review": {
      const proposal = resolveProposalRef(harness, identity.id, rest || undefined, surface.id);
      if (opts?.interactiveTui) {
        return { openReviewProposal: proposal };
      }
      return { output: formatProposalPlain(proposal) };
    }

    case "accept":
    case "reject": {
      const parts = rest.split(/\s+/).filter(Boolean);
      const proposalToken = parts[0];
      const itemTokens = parts.slice(1);
      if (!proposalToken) return { output: ansi.yellow(`Usage: /${cmd} <proposalId> [itemId... | all]`) };
      const proposal = resolveProposalRef(harness, identity.id, proposalToken, surface.id);
      const targets =
        itemTokens.length === 0 || (itemTokens.length === 1 && itemTokens[0] === "all")
          ? proposal.items.filter((i) => i.decision === "pending")
          : itemTokens.map((tok) => {
              const matches = proposal.items.filter((item) => matchesRef(item.itemId, tok));
              if (matches.length > 1) throw new Error(`Ambiguous proposal item: ${tok}. Use a full item ID.`);
              if (!matches.length) throw new Error(`Unknown proposal item: ${tok}`);
              return matches[0]!;
            });
      if (!targets.length) return { output: ansi.gray("No matching pending items.") };
      const selections: JoinSelectionItem[] = targets.map((item) => ({
        itemId: item.itemId,
        action: cmd === "accept" ? "accept" : "reject",
      }));
      const { receipt } = harness.join({
        proposalId: proposal.id,
        requestId: `cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        selections,
      });
      const summaryLines = receipt.decisions.map(
        (d) => `  - ${shortId(d.itemId)}: ${d.outcome}${d.errorText ? ` (${d.errorText})` : ""}`,
      );
      return {
        output: [`${ansi.green("✓ Receipt")} ${shortId(receipt.id)} applied:`, ...summaryLines].join("\n"),
      };
    }

    case "inspect": {
      if (!rest) {
        if (!surface.foregroundBranchId) throw new Error("No foreground branch.");
        const proj = harness.project(surface.foregroundBranchId);
        const toolNames = proj.context.tools?.map((t) => t.name) ?? [];
        const msgLines = proj.context.messages.map((m, idx) => {
          const preview =
            typeof m.content === "string"
              ? m.content.replace(/\s+/g, " ").slice(0, 120)
              : JSON.stringify(m.content).slice(0, 120);
          return `  [${idx}] ${ansi.cyan(m.role.padEnd(10))} ${preview}`;
        });
        return {
          output: [
            ansi.bold(`Projected LLM Request for foreground ${shortId(surface.foregroundBranchId)} (surface: ${surface.id})`),
            `  prefixDigest : ${proj.prefixDigest.slice(0, 16)}…`,
            `  tokenEst     : ~${proj.tokenEstimate} tokens`,
            `  modelTools   : [${toolNames.join(", ")}] (${toolNames.length})`,
            `  activeCards  : [${proj.activeCardIds.map(shortId).join(", ")}]`,
            `  omittedByIFC : ${proj.omittedByAudienceCount} · omittedOpenGroups: ${proj.omittedOpenToolGroupsCount} · ckptBypassed: ${proj.checkpointBypassedForTaint}`,
            ansi.gray(`  systemPrompt : ${proj.context.systemPrompt ?? ""}`),
            ansi.bold(`  Messages (${proj.context.messages.length}):`),
            ...msgLines,
          ].join("\n"),
        };
      }
      const res = harness.inspect(rest, surface.id);
      if (!res.allowed) {
        return { output: ansi.red(`✗ Inspect denied for ${rest}: ${res.reason ?? "forbidden"}`) };
      }
      return {
        output: [
          ansi.bold(`Inspect [${res.kind}] ${rest}`),
          JSON.stringify(res.data, null, 2).slice(0, 4000),
        ].join("\n"),
      };
    }

    case "forget": {
      if (!rest) return { output: "Usage: /forget <cardShortId|query>" };
      const cards = harness.visibleMemoryCards(surface.id);
      const byId = cards.filter(card => card.id === rest || shortId(card.id) === rest);
      const matches = byId.length ? byId : cards.filter(card =>
        [card.title, card.body, card.canonicalKey, ...card.tags, ...(card.cues ?? [])]
          .some(field => field?.toLowerCase().includes(rest.toLowerCase())));
      if (matches.length > 1) return { output: "Multiple matching memories. Use a short ID from /memory." };
      const card = matches[0];
      if (!card || !harness.forgetMemoryCard(surface.id, card.id)) return { output: "No matching memory." };
      if (state.config?.memoryNotices === false) {
        return { output: ansi.gray(`· forgotten: ${card.title} (${shortId(card.id)})`) };
      }
      return {};
    }
    case "memory":
    case "cards": {
      const cards = harness.visibleMemoryCards(surface.id, cmd === "cards");
      if (!cards.length) return { output: ansi.gray("No memory cards yet.") };
      const lines = [ansi.bold(`Memory Cards (${cards.length}):`)];
      for (const c of cards) {
        const pin = c.pinned ? ansi.yellow("★ ") : "  ";
        lines.push(
          `${pin}${ansi.cyan(shortId(c.id))} [${c.status}/${c.scope}] ${ansi.bold(c.title)} ` +
            ansi.gray(`(${c.memoryTier ?? "explicit"}, key=${c.canonicalKey ?? "—"}, ${c.evidenceKind}, aud=${c.audienceId})`),
        );
        lines.push(`     ${c.body}`);
      }
      return { output: lines.join("\n") };
    }

    case "surface": {
      if (!rest) {
        const surfaces = harness.store.listSurfaces(identity.id);
        const lines = surfaces.map((s) => {
          const active = s.id === state.activeSurfaceId ? ansi.green("* ") : "  ";
          return `${active}${ansi.bold(s.id)} (${s.audienceKind}) · scopes=[${s.allowedScopes.join(", ")}]`;
        });
        return { output: [ansi.bold("Surfaces:"), ...lines].join("\n") };
      }
      let target = harness.store.getSurface(rest);
      if (rest === "private" && target?.workspaceRoot !== state.workspaceRoot) {
        target = harness.store.listSurfaces(identity.id).find(desk =>
          desk.audienceKind === "private" && desk.workspaceRoot === state.workspaceRoot) ?? target;
      }
      if (target && (target.identityId !== identity.id || target.workspaceRoot !== state.workspaceRoot)) {
        return { output: ansi.yellow("Open this desk in its own workspace with ithaca web --desk " + rest) };
      }
      if (!target) {
        const isGroup = rest.startsWith("group:");
        const isShared = rest.startsWith("shared");
        const created = harness.store.createSurface({
          id: rest,
          identityId: identity.id,
          audienceKind: isGroup ? "group" : isShared ? "shared_screen" : "private",
          allowedScopes: isGroup || isShared ? ["public", `audience:${rest}`] : ["public", "audience:private"],
          workspaceRef: state.workspaceRoot,
        });
        target = created.surface;
      }
      state.activeSurfaceId = target.id;
      return {
        output: `${ansi.green("✓ Switched surface")} -> ${ansi.bold(target.id)} (${target.audienceKind}) · allowed=[${target.allowedScopes.join(", ")}]`,
      };
    }

    case "revoke": {
      if (!rest) return { output: ansi.yellow("Usage: /revoke <scope>  (e.g. path:**/*.env or cap:bash or project:foo)") };
      const res = harness.store.revokeScopes(identity.id, [rest], "Revoked via CLI");
      return {
        output: `${ansi.yellow("✓ Revoked")} ${rest} · policyVersion -> v${res.identity.policyVersion} · cards revoked: ${res.revokedCardIds.length}`,
      };
    }

    case "cancel": {
      if (!rest) return { output: ansi.yellow("Usage: /cancel <branchId>") };
      const targetId = resolveBranchRef(harness, identity.id, rest);
      harness.cancel(targetId, "Cancelled via CLI");
      return { output: `${ansi.yellow("✓ Cancelled")} branch ${shortId(targetId)}` };
    }

    case "join-mode": {
      if (rest === "auto_clean" || rest === "review") harness.setProposalJoinMode(rest);
      else if (rest) return { output: ansi.yellow("Usage: /join-mode [auto_clean|review]") };
      return { output: `proposalJoinMode=${harness.getProposalJoinMode()}` };
    }

    case "mode": {
      if (rest !== "model_assisted" && rest !== "harness_driven") {
        return {
          output: `Current forkMode: ${ansi.bold(identity.config.forkMode)}. Usage: /mode model_assisted | harness_driven`,
        };
      }
      harness.updateModelConfig({ forkMode: rest });
      return { output: `${ansi.green("✓ forkMode")} -> ${ansi.bold(rest)}` };
    }

    case "model": {
      if (!rest) {
        const avail = state.availableModels?.slice(0, 12).map((m) => `  - ${m.provider}/${m.modelId}`) ?? [];
        return {
          output: [
            `Active model: ${ansi.cyan(`${identity.config.defaultModel.provider}/${identity.config.defaultModel.modelId}`)}`,
            ...(avail.length ? ["Configured models (sample):", ...avail] : []),
            ansi.gray("Usage: /model <provider>/<modelId>"),
          ].join("\n"),
        };
      }
      const slash = rest.indexOf("/");
      if (slash <= 0 || slash === rest.length - 1) {
        return { output: ansi.yellow("Usage: /model <provider>/<modelId>") };
      }
      const provider = rest.slice(0, slash);
      const modelId = rest.slice(slash + 1);
      harness.updateModelConfig({ defaultModel: { provider, modelId } });
      return { output: `${ansi.green("✓ Active model")} -> ${ansi.cyan(`${provider}/${modelId}`)}` };
    }

    case "config": {
      const paths = state.paths;
      if (!paths) {
        return { output: ansi.gray(`SQLite DB: ${state.dbPath} (no home config attached)\n${workerModes(harness)}`) };
      }
      if (rest === "init") {
        const res = initConfigFile(paths.configPath);
        return {
          output: res.created
            ? `${ansi.green("✓ Created starter config")} at ${res.path}`
            : ansi.yellow(`Config already exists at ${res.path} (left untouched).`),
        };
      }
      const cfg = state.config;
      const storedCreds = state.authStore ? await state.authStore.list() : [];
      const customProviders = cfg ? Object.entries(cfg.providers) : [];
      const roleModelLines = cfg?.roleModels
        ? Object.entries(cfg.roleModels).map(([r, m]) => `${r}=${m!.provider}/${m!.modelId}`)
        : [];
      return {
        output: [
          ansi.bold("Ithaca Configuration (~/.ithaca)"),
          `  Home Dir       : ${paths.homeDir}`,
          `  User Config    : ${paths.configPath} ${cfg?.loadedGlobalConfig ? ansi.green("(loaded)") : ansi.gray("(not created; run /config init)")}`,
          `  Project Config : ${paths.projectConfigPath} ${cfg?.loadedProjectConfig ? ansi.green("(loaded, safe subset)") : ansi.gray("(none)")}`,
          ...(cfg?.ignoredProjectKeys.length
            ? [ansi.yellow(`  Ignored Keys   : [${cfg.ignoredProjectKeys.join(", ")}] (blocked from repo-local config)`)]
            : []),
          `  Auth Store     : ${paths.authPath} (${storedCreds.length} stored provider(s): ${storedCreds.map((c) => `${c.providerId}:${c.type}`).join(", ") || "none"})`,
          `  SQLite DB      : ${paths.dbPath}`,
          `  Blob Store     : ${paths.blobDir}`,
          `  Workers        : ${workerModes(harness)}`,
          `  Fork Mode      : ${identity.config.forkMode} · autoCompact=${cfg?.autoCompactBackground ?? true} · autoDistill=${cfg?.autoDistillBackground ?? false}`,
          `  Role Models    : ${roleModelLines.join(", ") || "(defaultModel for all roles)"}`,
          `  Custom Provs   : ${customProviders.map(([id, p]) => `${id} -> ${p.baseUrl}`).join(", ") || "(built-in only)"}`,
        ].join("\n"),
      };
    }

    case "auth": {
      if (!state.authStore) {
        return { output: ansi.yellow("No auth.json store attached in this session.") };
      }
      const parts = rest.split(/\s+/).filter(Boolean);
      const sub = parts[0]?.toLowerCase();
      if (!sub || sub === "list") {
        const creds = await state.authStore.list();
        const lines = [
          ansi.bold(`Stored Credentials (${state.authStore.filePath}, mode 0600):`),
          ...(creds.length
            ? creds.map((c) => `  • ${ansi.cyan(c.providerId)} (${c.type})`)
            : [ansi.gray("  (none stored; env vars like ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY also work)")]),
          ansi.gray("Usage: /auth set <provider> <apiKey>  |  /auth remove <provider>"),
        ];
        return { output: lines.join("\n") };
      }
      if (sub === "set") {
        const providerId = parts[1];
        const key = parts.slice(2).join(" ").trim();
        if (!providerId || !key) {
          return { output: ansi.yellow("Usage: /auth set <provider> <apiKey>") };
        }
        await state.authStore.setApiKey(providerId, key);
        return {
          output: `${ansi.green("✓ Saved API key")} for ${ansi.cyan(providerId)} in ${state.authStore.filePath} (0600). Restart Ithaca to activate if currently in DEMO mode.`,
        };
      }
      if (sub === "remove" || sub === "delete" || sub === "rm") {
        const providerId = parts[1];
        if (!providerId) return { output: ansi.yellow("Usage: /auth remove <provider>") };
        await state.authStore.delete(providerId);
        return { output: `${ansi.yellow("✓ Removed stored credential")} for ${ansi.cyan(providerId)}.` };
      }
      return { output: ansi.yellow("Usage: /auth [list | set <provider> <apiKey> | remove <provider>]") };
    }

    case "clear":
      return { clearScreen: true };

    case "quit":
    case "exit":
      return { quit: true };

    default:
      return { output: ansi.red(`Unknown command: /${cmd}. Type /help for commands.`) };
  }
}
