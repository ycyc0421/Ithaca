import { createInterface } from "node:readline";
import {
  Box,
  CombinedAutocompleteProvider,
  Container,
  Editor,
  Key,
  Markdown,
  matchesKey,
  ProcessTerminal,
  Text,
  TuiMainScreen,
  type OverlayHandle,
} from "@earendil-works/pi-tui";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { DefaultIthacaHarness, HarnessEvent } from "../harness/harness.ts";
import type { ProposalRecord } from "../contracts/types.ts";
import {
  executeSlashCommand,
  formatProposalPlain,
  formatStatusBar,
  SLASH_COMMANDS,
  type CliSessionState,
} from "./commands.ts";
import { ProposalReviewOverlay } from "./review-overlay.ts";
import { ansi, EDITOR_THEME, MARKDOWN_THEME, shortId } from "./theme.ts";

function proposalNotice(event: HarnessEvent, state: CliSessionState) {
  if (!("surfaceId" in event) || event.surfaceId !== state.activeSurfaceId) return;
  if (event.type === "proposal_held") {
    return ansi.yellow(`⚠ Proposal ${shortId(event.proposalId)} ${event.reason} — run /review`);
  }
  if (event.type === "receipt_applied" && event.automatic) {
    return ansi.green(`✓ Joined proposal ${shortId(event.proposalId)} (${event.acceptedCount} accepted)`);
  }
  if (event.type === "proposal_created" && !event.autoJoin) {
    return ansi.magenta(`📥 Proposal ${shortId(event.proposalId)} from ${shortId(event.branchId)}: ${event.summary} → run /review`);
  }
}

function memoryNotice(event: Extract<HarnessEvent, { type: "memory_updated" }>, state: CliSessionState) {
  if (state.config?.memoryNotices === false || event.surfaceId !== state.activeSurfaceId) return;
  return ansi.dim(`· ${event.action}: ${event.title.replace(/[\p{Cc}\s]+/gu, " ").slice(0, 72)}`);
}

function assistantTextOf(payload: unknown): string {
  const msg = (payload as { message?: AssistantMessage })?.message;
  if (!msg) return "";
  return msg.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
}

export async function runTuiApp(harness: DefaultIthacaHarness, state: CliSessionState): Promise<void> {
  const terminal = new ProcessTerminal();
  const tui = new TuiMainScreen(terminal);

  const transcript = new Container();
  const statusText = new Text("", 1, 0);
  const statusBox = new Box(0, 0, ansi.bgSubtle);
  statusBox.addChild(statusText);

  const editor = new Editor(tui, EDITOR_THEME, { paddingX: 1, autocompleteMaxVisible: 8 });
  editor.setAutocompleteProvider(new CombinedAutocompleteProvider(SLASH_COMMANDS, state.workspaceRoot, null));

  const footerHint = new Text(
    ansi.gray("Enter send · Shift+Enter newline · / commands · Esc interrupt foreground · /jobs · /stop <id|all> · Ctrl+C exit"),
    1,
    0,
  );

  tui.addChild(transcript);
  tui.addChild(statusBox);
  tui.addChild(editor);
  tui.addChild(footerHint);
  tui.setFocus(editor);

  let activeOverlay: OverlayHandle | null = null;
  let lastNotice = "";
  let quitting = false;
  let streamState: { branchId: string; markdown: Markdown; text: string; thinkingChars: number } | null = null;

  let bar = "";
  const refreshStatus = (streaming = false) => {
    if (!streaming) bar = formatStatusBar(harness, state);
    statusText.setText(lastNotice ? `${bar}\n${ansi.gray(lastNotice)}` : bar);
    tui.requestRender();
  };

  const appendNotice = (line: string) => {
    transcript.addChild(new Text(line, 1, 0));
    tui.requestRender();
  };

  const appendUser = (text: string) => {
    transcript.addChild(new Text(`\n${ansi.bold(ansi.green("you › "))}${ansi.white(text)}`, 1, 0));
    tui.requestRender();
  };

  const appendAssistant = (text: string, prefix = "ithaca") => {
    transcript.addChild(new Text(`\n${ansi.bold(ansi.brightCyan(`${prefix} ›`))}`, 1, 0));
    transcript.addChild(new Markdown(text || ansi.gray("(empty response)"), 2, 0, MARKDOWN_THEME));
    tui.requestRender();
  };

  const openReviewOverlay = (proposal: ProposalRecord) => {
    if (activeOverlay) {
      activeOverlay.hide();
      activeOverlay = null;
    }
    const overlay = new ProposalReviewOverlay(proposal, {
      requestRender: () => tui.requestRender(),
      onCancel: () => {
        activeOverlay?.hide();
        activeOverlay = null;
        tui.setFocus(editor);
        refreshStatus();
      },
      onCommit: (selections) => {
        activeOverlay?.hide();
        activeOverlay = null;
        tui.setFocus(editor);
        try {
          const { receipt } = harness.join({
            proposalId: proposal.id,
            requestId: `tui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            selections,
          });
          const lines = receipt.decisions.map(
            (d) => `  • ${shortId(d.itemId)}: ${d.outcome}${d.errorText ? ` (${d.errorText})` : ""}`,
          );
          appendNotice(`${ansi.green("✓ Joined Proposal")} ${shortId(proposal.id)} (receipt ${shortId(receipt.id)}):\n${lines.join("\n")}`);
        } catch (error) {
          appendNotice(ansi.red(`✗ Join failed: ${error instanceof Error ? error.message : String(error)}`));
        }
        refreshStatus();
      },
    });
    activeOverlay = tui.showOverlay(overlay, { anchor: "center", width: "86%", minWidth: 48 });
    tui.requestRender();
  };

  const stop = () => {
    if (quitting) return;
    quitting = true;
    unsubscribe();
    tui.stop();
    void harness.reapAllShellSessions().finally(() => harness.store.close());
  };

  const ensureStreamWidget = (branchId: string) => {
    if (streamState && streamState.branchId === branchId) return streamState;
    transcript.addChild(new Text(`\n${ansi.bold(ansi.brightCyan("ithaca ›"))}`, 1, 0));
    const markdown = new Markdown("", 2, 0, MARKDOWN_THEME);
    transcript.addChild(markdown);
    streamState = { branchId, markdown, text: "", thinkingChars: 0 };
    return streamState;
  };

  const unsubscribe = harness.onEvent((event: HarnessEvent) => {
    switch (event.type) {
      case "memory_updated": {
        const notice = memoryNotice(event, state);
        if (notice) appendNotice(notice);
        break;
      }
      case "assistant_stream": {
        if (!event.isForeground || harness.store.getSurface(state.activeSurfaceId)?.foregroundBranchId !== event.branchId) return;
        if (event.kind === "reset") {
          if (streamState?.branchId === event.branchId) {
            streamState.text = "";
            streamState.thinkingChars = 0;
            streamState.markdown.setText("");
          }
          lastNotice = "retrying… (Esc to interrupt)";
        } else if (event.kind === "thinking_delta" && event.delta) {
          const chars = (streamState?.thinkingChars ?? 0) + event.delta.length;
          if (streamState) streamState.thinkingChars = chars;
          lastNotice = `thinking… (${chars} chars · Esc to interrupt)`;
        } else if (event.kind === "text_delta" && event.delta) {
          const st = ensureStreamWidget(event.branchId);
          st.text += event.delta;
          st.markdown.setText(st.text);
          lastNotice = "streaming… (Esc to interrupt)";
        } else if (event.kind === "toolcall_start") {
          lastNotice = `⚙ preparing ${event.toolName ?? "tool"}…`;
        }
        break;
      }
      case "assistant_message": {
        if (!event.isForeground || harness.store.getSurface(state.activeSurfaceId)?.foregroundBranchId !== event.branchId) return;
        if (streamState && streamState.branchId === event.branchId) {
          streamState.markdown.setText(event.text || ansi.gray("(empty response)"));
          streamState = null;
        } else if (event.text) {
          appendAssistant(event.text);
        }
        lastNotice = "";
        break;
      }
      case "turn_interrupted": {
        if (harness.store.getSurface(state.activeSurfaceId)?.foregroundBranchId !== event.branchId) break;
        if (streamState && streamState.branchId === event.branchId) {
          const suffix = streamState.text ? `${streamState.text}\n\n_(interrupted)_` : "_(interrupted)_";
          streamState.markdown.setText(suffix);
          streamState = null;
        } else {
          appendNotice(ansi.yellow(`  ◼ [interrupted] ${event.reason}`));
        }
        lastNotice = "";
        break;
      }
      case "model_usage": {
        if (event.cacheReadTokens > 0) {
          const total = event.inputTokens + event.cacheReadTokens;
          const pct = total > 0 ? Math.round((event.cacheReadTokens / total) * 100) : 0;
          if (!lastNotice) {
            lastNotice = `cache hit ${pct}% (${event.cacheReadTokens} read / ${event.cacheWriteTokens} write)`;
          }
        }
        break;
      }
      case "branch_status":
        if (event.runStatus === "idle" && harness.store.getSurface(state.activeSurfaceId)?.foregroundBranchId === event.branchId) {
          if (streamState?.branchId === event.branchId) {
            streamState.markdown.setText(`${streamState.text}\n\n_(incomplete)_`);
            streamState = null;
          }
          lastNotice = "";
        }
        break;
      case "branch_forked":
        lastNotice = `⚡ Forked ${shortId(event.branchId)} (${event.role}): ${event.goal ?? ""}`;
        appendNotice(ansi.gray(`  ↳ [fork] ${shortId(event.branchId)} started: ${event.goal ?? "(work)"}`));
        break;
      case "foreground_split":
        if (streamState?.branchId === event.workerBranchId) streamState = null;
        lastNotice = `⇄ Split: ${shortId(event.workerBranchId)} moved to background, foreground -> ${shortId(event.newForegroundBranchId)}`;
        appendNotice(
          ansi.yellow(
            `  ⇄ [split] ${shortId(event.workerBranchId)} continues in background; clean foreground is now ${shortId(event.newForegroundBranchId)}`,
          ),
        );
        break;
      case "tool_started":
        lastNotice = `⚙ ${shortId(event.branchId)} running ${event.toolName}…`;
        break;
      case "tool_completed":
        lastNotice = `✓ ${shortId(event.branchId)} ${event.toolName}${event.isError ? " (error)" : ""}`;
        break;
      case "proposal_created":
      case "proposal_held":
      case "receipt_applied": {
        const notice = proposalNotice(event, state);
        if (notice) {
          lastNotice = "";
          appendNotice(notice);
        }
        break;
      }
      case "compaction_started":
        lastNotice =
          event.mode === "async"
            ? `◎ Compacting ${shortId(event.branchId)} in background (~${event.tokenEstimate} tok >= ${event.softLimitTokens})…`
            : `◎ Compacting ${shortId(event.branchId)} (${event.mode})…`;
        break;
      case "compaction_discarded":
        lastNotice = `◎ Background compaction discarded (${event.reason})`;
        break;
      case "checkpoint_committed":
        lastNotice = `◎ Compacted ${shortId(event.branchId)} -> Epoch ${event.epochNo} (kept ${event.keptEvents} recent)`;
        appendNotice(
          ansi.gray(
            `  ◎ [compact] Epoch ${event.epochNo} committed on ${shortId(event.branchId)} (kept ${event.keptEvents} recent event(s))`,
          ),
        );
        break;
      case "branch_error":
        lastNotice = `✗ ${shortId(event.branchId)} error`;
        appendNotice(ansi.red(`  ✗ [${shortId(event.branchId)}] ${event.message}`));
        break;
      default:
        break;
    }
    refreshStatus(event.type === "assistant_stream");
  });

  // Global Ctrl+C exit and Esc generation interrupt (when not inside overlay)
  tui.addInputListener((data) => {
    if (!activeOverlay && matchesKey(data, Key.ctrl("c"))) {
      stop();
      process.exit(0);
    }
    if (!activeOverlay && matchesKey(data, Key.escape)) {
      const s = harness.store.getSurface(state.activeSurfaceId);
      if (s?.foregroundBranchId && harness.abortActiveTurn(s.foregroundBranchId, "Interrupted via Esc")) {
        lastNotice = "interrupting…";
        refreshStatus();
        return { consume: true };
      }
    }
    return undefined;
  });

  // Banner & boot recovery check
  const recovered = harness.recover();
  appendNotice(
    [
      `${ansi.bold(ansi.brightCyan("Ithaca"))} ${ansi.gray("· Minimalist Forkable Personal Agent Harness")}`,
      ansi.gray(
        `${state.paths ? `home: ${state.paths.homeDir} · ` : ""}workspace: ${state.workspaceRoot} · ${state.modeLabel}`,
      ),
      ansi.gray("Type a message to chat, or /help for commands (/config, /auth, /fork, /split, /review, /inspect)."),
    ].join("\n"),
  );
  if (recovered.interruptedBranches.length > 0) {
    appendNotice(
      ansi.yellow(
        `Recovered ${recovered.interruptedBranches.length} interrupted run(s) from previous process; closed ${recovered.closedInvocations.length} invocation(s).`,
      ),
    );
  }

  // Render brief persisted tail if reopening an existing identity!
  const surface = harness.store.getSurface(state.activeSurfaceId);
  const fg = surface?.foregroundBranchId ? harness.store.getBranch(surface.foregroundBranchId) : null;
  if (fg?.headEventId) {
    const recent = harness.store
      .getAncestry(fg.headEventId)
      .filter((e) => e.kind === "user" || e.kind === "assistant" || e.kind === "receipt_note")
      .slice(-6);
    if (recent.length > 0) {
      appendNotice(ansi.gray(`── Resumed persisted lifeline (${recent.length} recent entries) ──`));
      for (const ev of recent) {
        if (ev.kind === "user") appendUser((ev.payload as { text: string }).text);
        else if (ev.kind === "assistant") {
          const txt = assistantTextOf(ev.payload);
          if (txt) appendAssistant(txt);
        } else if (ev.kind === "receipt_note") {
          const p = ev.payload as { receiptId: string; acceptedSummary: string | null };
          appendNotice(ansi.gray(`  ✓ [receipt ${shortId(p.receiptId)}] ${p.acceptedSummary ?? "adopted"}`));
        }
      }
    }
  }

  editor.onSubmit = (rawText: string) => {
    const text = rawText.trim();
    if (!text) return;
    editor.addToHistory(text);

    if (text.startsWith("/")) {
      void (async () => {
        try {
          const res = await executeSlashCommand(text, harness, state, { interactiveTui: true });
          if (res.clearScreen) {
            transcript.clear();
          }
          if (res.output) appendNotice(res.output);
          if (res.openReviewProposal) openReviewOverlay(res.openReviewProposal);
          if (res.quit) {
            stop();
            process.exit(0);
          }
        } catch (error) {
          appendNotice(ansi.red(`✗ ${error instanceof Error ? error.message : String(error)}`));
        }
        refreshStatus();
      })();
      return;
    }

    appendUser(text);
    lastNotice = "thinking…";
    refreshStatus();

    // Non-blocking submit: editor stays live so typing during a suspended tool turn immediately triggers split()!
    void (async () => {
      try {
        const result = await harness.submitUserMessage({
          surfaceId: state.activeSurfaceId,
          text,
        });
        if (harness.store.getSurface(state.activeSurfaceId)?.foregroundBranchId === result.branchId) lastNotice = "";
      } catch (error) {
        appendNotice(ansi.red(`✗ ${error instanceof Error ? error.message : String(error)}`));
      }
      refreshStatus();
    })();
  };

  refreshStatus();
  tui.start();

  await new Promise<void>((resolve) => {
    const onSig = () => {
      stop();
      resolve();
    };
    process.once("SIGINT", onSig);
    process.once("SIGTERM", onSig);
  });
}

/**
 * Clean non-TTY plain REPL fallback (useful for piping, CI, or --plain mode).
 */
export async function runPlainRepl(harness: DefaultIthacaHarness, state: CliSessionState): Promise<void> {
  const recovered = harness.recover();
  console.log(`Ithaca (plain mode) · ${state.modeLabel} · workspace=${state.workspaceRoot}`);
  if (recovered.interruptedBranches.length > 0) {
    console.log(`Recovered ${recovered.interruptedBranches.length} interrupted run(s).`);
  }
  const unsubscribe = harness.onEvent(event => {
    const notice = event.type === "memory_updated" ? memoryNotice(event, state) : proposalNotice(event, state);
    if (notice) console.log(notice);
  });
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "you> " });
  rl.prompt();
  for await (const line of rl) {
    const text = line.trim();
    if (!text) {
      rl.prompt();
      continue;
    }
    try {
      if (text.startsWith("/")) {
        const res = await executeSlashCommand(text, harness, state, { interactiveTui: false });
        if (res.output) console.log(res.output);
        if (res.openReviewProposal) console.log(formatProposalPlain(res.openReviewProposal));
        if (res.quit) break;
      } else {
        const res = await harness.submitUserMessage({ surfaceId: state.activeSurfaceId, text });
        if (res.didSplit) {
          console.log(`[split] moved ${res.workerBranchId} to background; foreground=${res.branchId}`);
        }
        if (res.assistantEvent) {
          console.log(`ithaca> ${assistantTextOf(res.assistantEvent.payload)}`);
        }
      }
    } catch (error) {
      console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    }
    rl.prompt();
  }
  rl.close();
  await harness.waitForBackgroundWork();
  unsubscribe();
  await harness.reapAllShellSessions();
  harness.store.close();
}
