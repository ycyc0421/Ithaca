import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { IncomingMessage } from "node:http";
import { isReasoningEffort } from "../config/index.ts";
import { IthacaError } from "../contracts/interfaces.ts";
import type { CheckpointEventPayload, JoinSelectionItem } from "../contracts/types.ts";
import { directory, type DeskService } from "./desks.ts";

type Body = Record<string, unknown>;

function invalid(message: string): never {
  throw new IthacaError("INVALID_REQUEST", message);
}

function object(value: unknown): Body {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("Expected a JSON object");
  return value as Body;
}

export async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) invalid("Request body exceeds 1 MiB");
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    invalid("Expected a JSON object");
  }
}

function required(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) invalid("Invalid " + field);
  return value;
}

function optional(body: Body, field: string) {
  return body[field] === undefined ? undefined : required(body[field], field).trim();
}

function boolean(value: unknown, field: string) {
  if (value !== undefined && typeof value !== "boolean") invalid("Invalid " + field);
  return value;
}

function selections(value: unknown): JoinSelectionItem[] {
  if (!Array.isArray(value) || !value.length) invalid("Select at least one proposal item");
  const ids = new Set<string>();
  return value.map(raw => {
    const item = object(raw);
    const itemId = required(item.itemId, "itemId");
    if (ids.has(itemId)) invalid("Duplicate proposal item");
    ids.add(itemId);
    const { action, declassifyTo, editedSummary } = item;
    if (action !== "accept" && action !== "reject") invalid("Invalid selection action");
    if (editedSummary !== undefined && typeof editedSummary !== "string") invalid("Invalid edited summary");
    if (declassifyTo !== undefined && (!Array.isArray(declassifyTo) ||
        !declassifyTo.every(scope => typeof scope === "string" && scope.trim()))) invalid("Invalid scopes");
    return { itemId, action, editedSummary, declassifyTo,
      endorseAsUserConfirmation: boolean(item.endorseAsUserConfirmation, "endorseAsUserConfirmation") };
  });
}

function browse(path: string | null) {
  let homePath = homedir();
  try {
    homePath = realpathSync(homePath);
  } catch {
    // An inaccessible home should not prevent browsing another directory.
  }
  const currentPath = directory(path || homePath);
  const parent = dirname(currentPath);
  let children;
  try {
    children = readdirSync(currentPath, { withFileTypes: true });
  } catch {
    throw new IthacaError("INVALID_PATH", "Cannot list directory");
  }
  const entries = children.flatMap(child => {
    if (child.name.startsWith(".") || (!child.isDirectory() && !child.isSymbolicLink())) return [];
    const path = join(currentPath, child.name);
    try {
      if (!statSync(path).isDirectory()) return [];
      return [{ name: child.name, path, isGitRepo: !!statSync(join(path, ".git"), { throwIfNoEntry: false }) }];
    } catch {
      return [];
    }
  });
  entries.sort((a, b) => Number(b.isGitRepo) - Number(a.isGitRepo) || a.name.localeCompare(b.name));
  return { currentPath, parentPath: parent === currentPath ? null : parent, homePath, entries };
}

export async function api(service: DeskService, method: string, path: string, query: URLSearchParams, body: Body) {
  const route = method + " " + path;
  switch (route) {
    case "GET /api/bootstrap": return service.bootstrap();
    case "GET /api/desks": return { desks: service.list() };
    case "GET /api/fs/browse": return browse(query.get("path"));
    case "PATCH /api/model": {
      const name = (field: string) => {
        const value = body[field];
        if (value === undefined) return undefined;
        if (typeof value !== "string" || !/^[^\s\x00-\x1f\x7f]+$/.test(value)) invalid("Invalid " + field);
        return value;
      };
      const { reasoningEffort } = body;
      if (reasoningEffort !== undefined && reasoningEffort !== null && !isReasoningEffort(reasoningEffort)) {
        invalid("Invalid reasoningEffort");
      }
      return service.setModel({ provider: name("provider"), modelId: name("modelId"), reasoningEffort });
    }
    case "POST /api/desks": {
      const { audienceKind, workspaceRoot } = body;
      if (audienceKind !== undefined && audienceKind !== "private" && audienceKind !== "group" &&
          audienceKind !== "shared_screen") invalid("Invalid audience kind");
      const desk = service.create({
        audienceKind, title: optional(body, "title"), surfaceId: optional(body, "surfaceId"),
        workspaceRoot: workspaceRoot == null ? null : required(workspaceRoot, "workspaceRoot"),
        reuseExistingForWorkspace: boolean(body.reuseExistingForWorkspace, "reuseExistingForWorkspace"),
      });
      return { desk };
    }
  }
  const deskRoute = /^\/api\/desks\/([^/]+)(\/.*)?$/.exec(path);
  if (deskRoute) {
    const surface = service.surface(deskRoute[1]!);
    const suffix = deskRoute[2] ?? "";
    switch (method + " " + suffix) {
      case "PATCH ": return { desk: service.rename(surface, optional(body, "title")) };
      case "GET /snapshot": return service.snapshot(surface);
      case "GET /inspect": return service.inspect(surface, query.get("ref"));
      case "GET /memory": return { cards: service.harness(surface).visibleMemoryCards(surface.id) };
      case "GET /proposals": {
        const status = query.get("status") ?? "open";
        if (status !== "open" && status !== "all") invalid("Invalid proposal status");
        return { proposals: service.proposals(surface, status === "all") };
      }
      case "POST /messages": {
        const text = required(body.text, "text");
        const clientMessageId = required(body.clientMessageId, "clientMessageId");
        const deskId = service.submit(surface, text, clientMessageId);
        return { accepted: true, clientMessageId, deskId };
      }
      case "POST /abort": {
        const branch = service.foreground(surface);
        return { aborted: service.harness(surface).abortActiveTurn(branch.id, optional(body, "reason")) };
      }
      case "POST /turn-page": {
        const keepRecentEvents = body.keepRecentEvents ?? 0;
        if (typeof keepRecentEvents !== "number" || !Number.isSafeInteger(keepRecentEvents) ||
            keepRecentEvents < 0) invalid("Invalid keepRecentEvents");
        const checkpoint = await service.harness(surface).compact(service.foreground(surface).id, { keepRecentEvents });
        const { epochNo, summary } = checkpoint.payload as CheckpointEventPayload;
        return { checkpointEventId: checkpoint.id, epochNo, summary };
      }
    }
    const forget = /^\/memory\/([^/]+)\/forget$/.exec(suffix);
    if (method === "POST" && forget) {
      return { forgotten: service.harness(surface).forgetMemoryCard(surface.id, forget[1]!) };
    }
  }

  const work = /^POST \/api\/work\/([^/]+)\/(steer|cancel)$/.exec(route);
  if (work) {
    if (work[2] === "cancel") return service.cancel(work[1]!, optional(body, "reason"));
    return service.steer(work[1]!, required(body.deskId, "deskId"), required(body.text, "text"));
  }
  const proposal = /^POST \/api\/proposals\/([^/]+)\/join$/.exec(route);
  if (proposal) {
    return service.join({
      proposalId: proposal[1]!, requestId: required(body.requestId, "requestId"), selections: selections(body.selections),
    });
  }
  throw new IthacaError("NOT_FOUND", "Unknown endpoint");
}
