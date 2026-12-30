import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  boundsFor, debounce, DEFAULT_SIZE, loadWindowState, MIN_SIZE, recordBounds, sanitizeState, saveWindowState,
} from "../src/window-state.ts";

const dir = mkdtempSync(join(tmpdir(), "ithaca-desktop-state-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const screen = { x: 0, y: 0, width: 1920, height: 1080 };

describe("window-state", () => {
  it("round-trips per-Desk bounds through an owner-only JSON file", () => {
    const file = join(dir, "nested", "desktop-windows.json");
    const state = recordBounds({}, "private:desk_a", { x: 10.4, y: 20, width: 900, height: 700 });
    saveWindowState(file, state);
    assert.deepEqual(loadWindowState(file), { "private:desk_a": { x: 10, y: 20, width: 900, height: 700 } });
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  it("treats missing or corrupt files as empty and drops malformed entries", () => {
    assert.deepEqual(loadWindowState(join(dir, "missing.json")), {});
    const corrupt = join(dir, "corrupt.json");
    writeFileSync(corrupt, "{not json");
    assert.deepEqual(loadWindowState(corrupt), {});
    assert.deepEqual(sanitizeState({
      a: { x: 1, y: 2, width: 800, height: 600 },
      b: { width: "800", height: 600 },
      c: { width: 20, height: 20 },
      d: { x: 5, width: 800, height: 600 },
      e: null,
    }), { a: { x: 1, y: 2, width: 800, height: 600 }, d: { width: 800, height: 600 } });
    assert.deepEqual(sanitizeState([1, 2]), {});
  });

  it("restores remembered placement only while it is still on a connected display", () => {
    const state = recordBounds({}, "d", { x: 100, y: 80, width: 1000, height: 700 });
    assert.deepEqual(boundsFor(state, "d", [screen]), { x: 100, y: 80, width: 1000, height: 700 });
    // The external monitor it lived on is gone: keep the size, let Electron centre it.
    const offscreen = recordBounds({}, "d", { x: 4000, y: 80, width: 1000, height: 700 });
    assert.deepEqual(boundsFor(offscreen, "d", [screen]), { width: 1000, height: 700 });
  });

  it("enforces minimum sizes and fits new windows to the work area", () => {
    const tiny = { d: { x: 0, y: 0, width: 120, height: 110 } };
    const restored = boundsFor(tiny, "d", [screen]);
    assert.equal(restored.width, MIN_SIZE.width);
    assert.equal(restored.height, MIN_SIZE.height);
    assert.deepEqual(boundsFor({}, "new", [screen]), DEFAULT_SIZE);
    assert.deepEqual(boundsFor({}, "new", [{ x: 0, y: 0, width: 800, height: 600 }]), { width: 800, height: 600 });
  });

  it("cascades additional new windows instead of stacking them exactly", () => {
    const first = boundsFor({}, "a", [screen], 1);
    const second = boundsFor({}, "b", [screen], 2);
    assert.ok(first.x !== undefined && second.x !== undefined);
    assert.equal(second.x! - first.x!, 28);
    assert.equal(second.y! - first.y!, 28);
  });

  it("keeps the most recently moved Desk last and caps the file at 200 Desks", () => {
    let state = {};
    for (let i = 0; i < 205; i++) state = recordBounds(state, "desk" + i, { x: i, y: i, width: 800, height: 600 });
    state = recordBounds(state, "desk10", { x: 1, y: 1, width: 800, height: 600 });
    const keys = Object.keys(state);
    assert.equal(keys.length, 200);
    assert.equal(keys.at(-1), "desk10");
    assert.ok(!keys.includes("desk0"));
  });

  it("debounces saves and flushes the pending one on close", async () => {
    let calls = 0;
    const saver = debounce(() => calls++, 20);
    saver.call();
    saver.call();
    saver.call();
    assert.equal(calls, 0);
    saver.flush();
    assert.equal(calls, 1);
    saver.flush();
    assert.equal(calls, 1);
    saver.call();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(calls, 2);
    saver.call();
    saver.cancel();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(calls, 2);
  });
});
