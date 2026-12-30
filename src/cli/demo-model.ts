import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelCallInput } from "../contracts/interfaces.ts";
import { assistantText, assistantToolCalls, ScriptedModelDriver } from "../model/scripted.ts";

/**
 * Interactive zero-API-key demo driver allowing users to immediately experience
 * Ithaca's §01 walkthrough (E40–E55), VirtualOverlayFS staged patches, Suffix-Only
 * distill/compact, interactive /review overlay, and /surface T10 isolation!
 */
export function createDemoModelDriver(workspaceRoot: string | null): ScriptedModelDriver {
  const samplePath = workspaceRoot && join(workspaceRoot, "queue.json");
  if (samplePath && !existsSync(samplePath)) {
    writeFileSync(
      samplePath,
      JSON.stringify({ name: "vexel-test-queue", concurrency: 10, memoryLimitGiB: 8 }, null, 2) + "\n",
      "utf8",
    );
  }

  return new ScriptedModelDriver(async (input: ModelCallInput) => {
    const msgs = input.projected.context.messages;
    const last = msgs.at(-1);
    const lastText =
      last && typeof last.content === "string"
        ? last.content
        : last
          ? JSON.stringify(last.content)
          : "";

    // 1. Suffix-Only distill
    if (input.projected.suffixOnly && lastText.includes("proposedCards")) {
      const head = input.branch.headEventId ?? "ev_demo";
      return assistantText(
        JSON.stringify({
          conclusion: "Under 8 GiB RAM, 4-way concurrency is fastest among tested settings (staged patch ready, disk untouched).",
          evidence: ["Measured queue.json baseline concurrency=10 vs staged concurrency=4."],
          proposedCards: [
            {
              scope: "project",
              title: "Queue concurrency benchmark (8 GiB)",
              body: "Recommended 4-way concurrency under 8 GiB RAM; verify applied receipt before assuming disk changed.",
              evidenceRefs: [head],
            },
          ],
        }),
      );
    }

    // 2. Suffix-Only compact
    if (input.projected.suffixOnly && lastText.includes("compaction checkpoint")) {
      return assistantText(
        JSON.stringify({
          summary: "Continued architectural discussion on Fork vs free rollback; work stayed isolated in background branches.",
          userIntentVerbatim: ["If rollback is free, why fork?"],
          activeConstraints: ["Keep foreground clean", "Do not modify defaults without explicit review"],
          keyDecisions: ["Isolate background edits in virtual_overlay until explicit /review join"],
          openQuestions: ["When does zero-cost rollback leave independent value for Fork?"],
        }),
      );
    }

    // 3. Background work branch tool execution flow
    if (!input.projected.context.tools?.length) {
      return assistantText("[Demo Mode] " + lastText.slice(0, 120));
    }
    if (input.branch.role === "work") {
      const hasEdited = msgs.some((m) => m.role === "toolResult" && m.toolName === "edit");
      const hasRead = msgs.some((m) => m.role === "toolResult" && m.toolName === "read");
      if (!hasRead) {
        return assistantToolCalls([{ name: "read", arguments: { path: "queue.json" } }]);
      }
      if (!hasEdited) {
        return assistantToolCalls([
          {
            name: "edit",
            arguments: {
              path: "queue.json",
              oldText: '"concurrency": 10',
              newText: '"concurrency": 4',
            },
          },
        ]);
      }
      return assistantText(
        "Completed isolated benchmark in `virtual_overlay`: read `queue.json` (concurrency=10) and staged a candidate patch to `concurrency=4`. Real disk is untouched until you approve in `/review`.",
      );
    }

    // 4. Foreground Main branch behavior
    // Ignore trailing ephemeral active_work notice when inspecting the latest turn event.
    let effectiveLast = last;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (!m) continue;
      if (m.role === "user" && typeof m.content === "string" && m.content.includes("<active_work>")) {
        continue;
      }
      effectiveLast = m;
      break;
    }

    if (effectiveLast?.role === "toolResult") {
      const resultText = effectiveLast.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      if (effectiveLast.toolName === "fork") {
        return assistantText(
          `Started background work (${resultText}). Foreground is free—we can keep talking, or run \`/jobs\` & \`/review\` once it finishes.`,
        );
      }
      return assistantText(`Tool \`${effectiveLast.toolName}\` result:\n\n\`\`\`\n${resultText}\n\`\`\``);
    }

    const userText =
      effectiveLast && typeof effectiveLast.content === "string"
        ? effectiveLast.content
        : effectiveLast
          ? JSON.stringify(effectiveLast.content)
          : "";
    const lower = userText.toLowerCase();

    if (lower.includes("queue") || lower.includes("代码") || lower.includes("查") || lower.includes("bench")) {
      const tools = input.projected.context.tools?.map((t) => t.name) ?? [];
      if (tools.includes("fork")) {
        return assistantToolCalls([
          { name: "fork", arguments: { goal: "Inspect queue.json and benchmark 4-way concurrency" } },
        ]);
      }
      return assistantToolCalls([{ name: "read", arguments: { path: "queue.json" } }]);
    }

    if (lower.includes("rollback") || lower.includes("回滚")) {
      return assistantText(
        "Even when serial rollback is free, **Fork** still adds three things: retaining multiple expensive live futures simultaneously, isolating noisy multi-step work from the foreground conversation, and selectively committing only vetted conclusions/patches via asymmetric `join`.",
      );
    }

    if (lower.includes("改") || lower.includes("applied") || lower.includes("faster")) {
      const hasReceipt = msgs.some(
        (m) => typeof m.content === "string" && m.content.includes('kind="receipt"'),
      );
      if (hasReceipt) {
        return assistantText(
          "Checking the accepted receipt in my context: the benchmark recommended **4-way concurrency**, and you can verify exact `appliedPatchPaths` from the receipt (`[]` if the patch was rejected).",
        );
      }
    }

    return assistantText(
      `[Demo Mode · surface=${input.branch.surfaceId}] Received: "${userText.slice(0, 120)}".\n\nTry:\n- Ask about **queue.json** (triggers background \`fork\` + staged patch + auto \`distill\`)\n- Run \`/review\` to open the interactive Proposal checklist\n- Run \`/inspect\` to see the exact clean LLM context & tool list\n- Run \`/surface group:lab\` to verify T10 privacy isolation`,
    );
  });
}
