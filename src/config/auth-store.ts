import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";

function normalizeCredential(providerId: string, raw: unknown, authPath: string): Credential {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error(`Invalid empty API key string for "${providerId}" in ${authPath}`);
    }
    return { type: "api_key", key: trimmed };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid credential entry for "${providerId}" in ${authPath}`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type === "api_key") {
    const key = typeof obj.key === "string" ? obj.key : undefined;
    const env =
      obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)
        ? (obj.env as Record<string, string>)
        : undefined;
    return { type: "api_key", ...(key !== undefined ? { key } : {}), ...(env ? { env } : {}) };
  }
  if (
    obj.type === "oauth" &&
    typeof obj.access === "string" &&
    typeof obj.refresh === "string" &&
    typeof obj.expires === "number"
  ) {
    return obj as unknown as Credential;
  }
  throw new Error(`Unsupported credential format for "${providerId}" in ${authPath}`);
}

/**
 * File-backed CredentialStore for ~/.ithaca/auth.json (atomic writes, mode 0600).
 * Accepts canonical pi-ai Credential objects and ergonomic `"provider": "sk-..."` shorthand.
 */
export class FileCredentialStore implements CredentialStore {
  readonly filePath: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private loadAllSync(): Record<string, Credential> {
    if (!existsSync(this.filePath)) return {};
    const rawText = readFileSync(this.filePath, "utf8").trim();
    if (!rawText) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      throw new Error(
        `Failed to parse auth file ${this.filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Auth file ${this.filePath} must be a JSON object keyed by provider ID.`);
    }
    const result: Record<string, Credential> = {};
    for (const [providerId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (providerId === "$schema" || providerId.startsWith("_")) continue;
      result[providerId] = normalizeCredential(providerId, value, this.filePath);
    }
    return result;
  }

  private saveAllSync(data: Record<string, Credential>): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod errors on platforms/filesystems without POSIX modes.
    }
    renameSync(tmpPath, this.filePath);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(task, task);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
    const all = this.loadAllSync();
    return all[providerId];
  }

  async list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    const all = this.loadAllSync();
    return Object.entries(all).map(([providerId, cred]) => ({
      providerId,
      type: cred.type,
    }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    _options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueue(async () => {
      const all = this.loadAllSync();
      const current = all[providerId];
      const updated = await fn(current);
      if (updated === undefined) return current;
      all[providerId] = updated;
      this.saveAllSync(all);
      return updated;
    });
  }

  async delete(providerId: string, _options?: AuthOperationOptions): Promise<void> {
    await this.enqueue(async () => {
      const all = this.loadAllSync();
      if (!(providerId in all)) return;
      delete all[providerId];
      this.saveAllSync(all);
    });
  }

  async setApiKey(providerId: string, apiKey: string): Promise<Credential> {
    const trimmed = apiKey.trim();
    if (!trimmed) throw new Error("API key cannot be empty.");
    const saved = await this.modify(providerId, async () => ({
      type: "api_key",
      key: trimmed,
    }));
    return saved!;
  }
}
