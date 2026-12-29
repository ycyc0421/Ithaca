import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openSqliteStore } from "../src/store/sqlite-store.ts";
import { buildInitPragmas, SCHEMA_DDL, SCHEMA_VERSION } from "../src/store/schema.ts";
import { canonicalJson, newId, sha256Hex } from "../src/contracts/ids.ts";

describe("Step 0 contract & 11-table STRICT schema smoke", () => {
  it("applies cleanly on node:sqlite in both Node 24 and Bun 1.4", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(buildInitPragmas("normal"));
    db.exec(SCHEMA_DDL);
    db.prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)").run(
      "version",
      String(SCHEMA_VERSION),
    );

    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;

    const names = tables.map((t) => t.name);
    assert.deepEqual(names, [
      "anchors",
      "artifacts",
      "branches",
      "events",
      "identities",
      "inbox",
      "memory_cards",
      "proposals",
      "receipts",
      "schema_meta",
      "surfaces",
      "tool_invocations",
    ]);

    const fkErrors = db.prepare("PRAGMA foreign_key_check").all();
    assert.equal(fkErrors.length, 0);
    db.close();
  });

  it("rejects a newer schema before migrations inspect or change incompatible tables", () => {
    const dir = mkdtempSync(join(tmpdir(), "ithaca-schema-"));
    try {
      const path = join(dir, "future.sqlite");
      const db = new DatabaseSync(path);
      db.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT);
        INSERT INTO schema_meta VALUES ('version', '${SCHEMA_VERSION + 1}');
        CREATE TABLE branches (future_column TEXT);
      `);
      db.close();
      assert.throws(() => openSqliteStore(path), { code: "SCHEMA_VERSION" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("generates monotonic prefixed IDs and deterministic canonical fingerprints", () => {
    const a = newId("ev");
    const b = newId("ev");
    assert.ok(a.startsWith("ev_"));
    assert.ok(b.startsWith("ev_"));
    assert.notEqual(a, b);
    assert.equal(
      sha256Hex(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] })),
      sha256Hex(canonicalJson({ a: [2, { c: 3, d: 4 }], b: 1 })),
    );
  });
});
