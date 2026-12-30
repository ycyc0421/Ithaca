import type {
  BootstrapResponse,
  CreateDeskInput,
  DeskProposal,
  DeskSnapshot,
  DeskSummary,
  FsBrowseResponse,
  InspectResponse,
  JoinSelectionItem,
  MemoryCardRecord,
  ModelUpdateInput,
  ModelUpdateResponse,
  ProposalRecord,
  ReceiptRecord,
} from "./types.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

type Fetcher = typeof fetch;

const enc = encodeURIComponent;

/**
 * Thin typed client over the locked `/api/*` contract. Auth rides on the
 * `ithaca_session` HttpOnly cookie established by `/auth/bootstrap`, so the
 * browser never holds the daemon token in JS-readable storage.
 */
export class IthacaClient {
  private readonly fetcher: Fetcher;
  private readonly base: string;

  constructor(options: { fetcher?: Fetcher; base?: string } = {}) {
    this.fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
    this.base = options.base ?? "";
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = {
      method,
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    };
    if (body !== undefined) {
      init.headers = { Accept: "application/json", "Content-Type": "application/json" };
      init.body = JSON.stringify(body);
    }
    const res = await this.fetcher(this.base + path, init);
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
      throw new ApiError(res.status, err?.code ?? `http_${res.status}`, err?.message ?? (res.statusText || "请求失败"));
    }
    return data as T;
  }

  bootstrap() {
    return this.request<BootstrapResponse>("GET", "/api/bootstrap");
  }

  updateModel(input: ModelUpdateInput) {
    return this.request<ModelUpdateResponse>("PATCH", "/api/model", input);
  }

  listDesks() {
    return this.request<{ desks: DeskSummary[] }>("GET", "/api/desks");
  }

  createDesk(input: CreateDeskInput) {
    return this.request<{ desk: DeskSummary }>("POST", "/api/desks", input);
  }

  renameDesk(deskId: string, title: string) {
    return this.request<{ desk: DeskSummary }>("PATCH", `/api/desks/${enc(deskId)}`, { title });
  }

  snapshot(deskId: string) {
    return this.request<DeskSnapshot>("GET", `/api/desks/${enc(deskId)}/snapshot`);
  }

  sendMessage(deskId: string, text: string, clientMessageId: string) {
    return this.request<{ accepted: true; clientMessageId: string; deskId: string }>(
      "POST",
      `/api/desks/${enc(deskId)}/messages`,
      { text, clientMessageId },
    );
  }

  abort(deskId: string, reason?: string) {
    return this.request<{ aborted: boolean }>("POST", `/api/desks/${enc(deskId)}/abort`, reason ? { reason } : {});
  }

  turnPage(deskId: string, keepRecentEvents?: number) {
    return this.request<{ checkpointEventId: string; epochNo: number; summary: string }>(
      "POST",
      `/api/desks/${enc(deskId)}/turn-page`,
      keepRecentEvents === undefined ? {} : { keepRecentEvents },
    );
  }

  steerWork(branchId: string, deskId: string, text: string) {
    return this.request<{ inboxItemId: string }>("POST", `/api/work/${enc(branchId)}/steer`, { deskId, text });
  }

  cancelWork(branchId: string, reason?: string) {
    return this.request<{ cancelled: true; statusNote: string }>(
      "POST",
      `/api/work/${enc(branchId)}/cancel`,
      reason ? { reason } : {},
    );
  }

  proposals(deskId: string, status: "open" | "all" = "open") {
    return this.request<{ proposals: DeskProposal[] }>(
      "GET",
      `/api/desks/${enc(deskId)}/proposals?status=${status}`,
    );
  }

  joinProposal(proposalId: string, requestId: string, selections: JoinSelectionItem[]) {
    return this.request<{ proposal: ProposalRecord; receipt: ReceiptRecord }>(
      "POST",
      `/api/proposals/${enc(proposalId)}/join`,
      { requestId, selections },
    );
  }

  memory(deskId: string) {
    return this.request<{ cards: MemoryCardRecord[] }>("GET", `/api/desks/${enc(deskId)}/memory`);
  }

  forgetMemory(deskId: string, cardId: string) {
    return this.request<{ forgotten: boolean }>(
      "POST",
      `/api/desks/${enc(deskId)}/memory/${enc(cardId)}/forget`,
    );
  }

  inspect(deskId: string, ref?: string) {
    const q = ref ? `?ref=${enc(ref)}` : "";
    return this.request<InspectResponse>("GET", `/api/desks/${enc(deskId)}/inspect${q}`);
  }

  browse(path?: string) {
    const q = path ? `?path=${enc(path)}` : "";
    return this.request<FsBrowseResponse>("GET", `/api/fs/browse${q}`);
  }

  eventsUrl(deskId: string) {
    return `${this.base}/api/events?deskId=${enc(deskId)}`;
  }
}

export const api = new IthacaClient();

export function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Fallback for non-secure contexts (should not happen on 127.0.0.1).
  return "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}
