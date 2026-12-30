import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allowDeskRequest, chromeColors, chromeInsets, chromeMode, classifyUrl, deskAudience, parseDesktopArgs,
  parseNotifyPayload, privateMuted, shouldNotify, trayEntries, type WindowPresence,
} from "../src/policy.ts";
import { trayBitmap } from "../src/icon.ts";

const app = "http://127.0.0.1:4280";

describe("navigation security policy", () => {
  it("limits Desk resources to the exact daemon origin, local images/fonts and DevTools", () => {
    for (const resource of ["image", "script", "font", "xhr", "webSocket", "mainFrame", "subFrame"]) {
      assert.ok(allowDeskRequest(app + "/asset", resource, app));
      for (const url of ["http://127.0.0.1:4281/", "http://localhost:4280/", "https://example.com", "file:///a", "bad"]) {
        assert.equal(allowDeskRequest(url, resource, app), false, url);
      }
    }
    assert.ok(allowDeskRequest("data:image/png;base64,AA==", "image", app));
    assert.ok(allowDeskRequest("data:font/woff2;base64,AA==", "font", app));
    assert.ok(allowDeskRequest("devtools://devtools/bundled/inspector.html", "other", app));
    assert.equal(allowDeskRequest("data:text/html,hello", "subFrame", app), false);
    assert.equal(allowDeskRequest(app, "xhr", ""), false);
  });

  it("routes same-origin /desk/<id> to a native Desk window", () => {
    assert.deepEqual(classifyUrl(app + "/desk/private%3Adesk_a", app), { kind: "desk", deskId: "private:desk_a" });
    assert.deepEqual(classifyUrl(app + "/desk/group%3Alab/", app), { kind: "desk", deskId: "group:lab" });
  });

  it("keeps other same-origin pages inside the app", () => {
    assert.deepEqual(classifyUrl(app + "/", app), { kind: "app" });
    assert.deepEqual(classifyUrl(app + "/auth/bootstrap?next=/", app), { kind: "app" });
    assert.deepEqual(classifyUrl(app + "/desk/a/b", app), { kind: "app" });
  });

  it("sends only plain http(s) URLs to the OS browser", () => {
    assert.deepEqual(classifyUrl("https://example.com/a?b=1", app), { kind: "external", url: "https://example.com/a?b=1" });
    assert.deepEqual(classifyUrl("http://127.0.0.1:9999/desk/x", app), { kind: "external", url: "http://127.0.0.1:9999/desk/x" });
    for (const url of [
      "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "vscode://open", "smb://host/share",
      "ftp://example.com", "https://user:pass@example.com/", "not a url", "",
    ]) assert.deepEqual(classifyUrl(url, app), { kind: "deny" }, url);
  });

  it("refuses malformed or path-smuggling desk ids", () => {
    assert.deepEqual(classifyUrl(app + "/desk/%E0%A4%A", app), { kind: "deny" });
    assert.deepEqual(classifyUrl(app + "/desk/a%2Fb", app), { kind: "deny" });
    assert.deepEqual(classifyUrl(app + "/desk/%00", app), { kind: "deny" });
  });

  it("never treats a foreign origin as the app before the daemon is known", () => {
    assert.deepEqual(classifyUrl("http://127.0.0.1:4280/desk/x", ""), { kind: "external", url: "http://127.0.0.1:4280/desk/x" });
  });
});

describe("notification privacy", () => {
  const win = (audienceKind: WindowPresence["audienceKind"], visible: boolean, focused = false, deskId = "d" + audienceKind): WindowPresence =>
    ({ deskId, audienceKind, visible, focused });
  const privateNote = { title: "回信", body: "私事", deskId: "private:desk_a", isPrivate: true };

  it("mutes audience Desks from their first visible frame, before renderer IPC", () => {
    for (const id of ["group:lab", "shared_screen", "shared_screen:talk"]) {
      assert.ok(privateMuted([win(deskAudience(id), true)]));
    }
    assert.equal(deskAudience("private:desk_a"), "private");
  });

  it("links to the most recent visible letter even beyond six recent Desks", () => {
    const desks = Array.from({ length: 8 }, (_, i) => ({
      id: String(i), title: "desk", audienceKind: "group" as const, updatedAt: i, openProposalCount: i < 2 ? 1 : 0,
    }));
    const menu = trayEntries(desks, true);
    assert.deepEqual(menu.recent.map(d => d.id), ["7", "6", "5", "4", "3", "2"]);
    assert.equal(menu.letterDesk, "1");
    assert.equal(menu.letters, 2);
  });

  it("suppresses private notifications while any group or shared_screen Desk is on screen", () => {
    assert.equal(shouldNotify(privateNote, [win("private", true), win("group", true)]), false);
    assert.equal(shouldNotify(privateNote, [win("shared_screen", false, true)]), false);
    assert.equal(privateMuted([win("group", true)]), true);
  });

  it("allows private notifications when audience Desks are hidden or minimised", () => {
    assert.equal(shouldNotify(privateNote, [win("private", true), win("group", false)]), true);
    assert.equal(shouldNotify(privateNote, []), true);
  });

  it("lets non-private notifications through and skips the Desk already in focus", () => {
    assert.equal(shouldNotify({ ...privateNote, isPrivate: false }, [win("group", true)]), true);
    assert.equal(shouldNotify(privateNote, [win("private", true, true, "private:desk_a")]), false);
  });

  it("treats payloads as private unless explicitly public and rejects junk", () => {
    assert.equal(parseNotifyPayload({ title: "a", body: "b", deskId: "d" })?.isPrivate, true);
    assert.equal(parseNotifyPayload({ title: "a", body: "b", deskId: "d", isPrivate: false })?.isPrivate, false);
    assert.equal(parseNotifyPayload({ title: 1, body: "b", deskId: "d" }), null);
    assert.equal(parseNotifyPayload({ title: "a", body: "b", deskId: "" }), null);
    assert.equal(parseNotifyPayload(null), null);
    assert.equal(parseNotifyPayload({ title: "x".repeat(500), body: "b", deskId: "d" })?.title.length, 200);
  });

  it("withholds private Desk titles from the tray while muted", () => {
    const desks = [
      { id: "p", title: "日记", audienceKind: "private" as const, updatedAt: 3, openProposalCount: 2 },
      { id: "g", title: "lab", audienceKind: "group" as const, updatedAt: 2, openProposalCount: 1 },
      { id: "s", title: "投屏", audienceKind: "shared_screen" as const, updatedAt: 1 },
    ];
    const open = trayEntries(desks, false);
    assert.deepEqual(open.recent.map(d => d.id), ["p", "g", "s"]);
    assert.equal(open.letters, 3);
    assert.equal(open.letterDesk, "p");
    const muted = trayEntries(desks, true);
    assert.deepEqual(muted.recent.map(d => d.id), ["g", "s"]);
    assert.equal(muted.letters, 1);
    assert.equal(muted.letterDesk, "g");
  });
});

describe("frameless chrome", () => {
  it("uses inset traffic lights on macOS and an overlay on Windows", () => {
    assert.equal(chromeMode("darwin", {}), "mac-inset");
    assert.deepEqual(chromeInsets("mac-inset"), { left: 78, right: 0 });
    assert.equal(chromeMode("win32", {}), "overlay");
    assert.deepEqual(chromeInsets("overlay"), { left: 0, right: 138 });
  });

  it("falls back to a native frame on tiling Linux WMs, overlay elsewhere", () => {
    assert.equal(chromeMode("linux", { XDG_CURRENT_DESKTOP: "GNOME" }), "overlay");
    assert.equal(chromeMode("linux", { XDG_CURRENT_DESKTOP: "Hyprland" }), "native");
    assert.equal(chromeMode("linux", { HYPRLAND_INSTANCE_SIGNATURE: "abc" }), "native");
    assert.equal(chromeMode("linux", { SWAYSOCK: "/run/sway.sock" }), "native");
    assert.equal(chromeMode("linux", { DESKTOP_SESSION: "i3" }), "native");
    assert.equal(chromeMode("linux", { XDG_CURRENT_DESKTOP: "Hyprland", ITHACA_TITLEBAR: "overlay" }), "overlay");
    assert.equal(chromeMode("win32", { ITHACA_TITLEBAR: "native" }), "native");
    assert.deepEqual(chromeInsets("native"), { left: 0, right: 0 });
  });

  it("matches the study's paper for each light and audience", () => {
    assert.deepEqual(chromeColors("day", "private"), { background: "#F7F3EC", symbol: "#2B2723" });
    assert.deepEqual(chromeColors("night", "private"), { background: "#1C1A17", symbol: "#E6DFD3" });
    assert.equal(chromeColors("day", "group").background, "#F2F4F7");
    assert.equal(chromeColors("night", "shared_screen").background, "#181C20");
  });

  it("renders a transparent-cornered monochrome tray glyph", () => {
    const px = trayBitmap(32, [10, 20, 30]);
    assert.equal(px.length, 32 * 32 * 4);
    assert.equal(px[3], 0); // corner transparent
    const centre = (16 * 32 + 16) * 4;
    assert.deepEqual([...px.subarray(centre, centre + 4)], [30, 20, 10, 255]); // BGRA dot
  });
});

describe("desktop argv", () => {
  it("expands tilde before resolving either a home or workspace against the launch directory", () => {
    assert.deepEqual(parseDesktopArgs(["--home=~/.study", "~/project"], "/cwd", [], "/users/ada"), {
      demo: false, homeDir: "/users/ada/.study", workspace: "/users/ada/project",
    });
    assert.equal(parseDesktopArgs(["--workspace", "~"], "/cwd", [], "/users/ada").workspace, "/users/ada");
    assert.equal(parseDesktopArgs(["~other"], "/cwd", [], "/users/ada").workspace, "/cwd/~other");
  });

  it("parses Ithaca flags and one positional folder, ignoring Chromium switches", () => {
    assert.deepEqual(parseDesktopArgs(["--class=ithaca", "--home=/h", "--demo", "--workspace=/w"], "/cwd"), {
      demo: true, homeDir: "/h", workspace: "/w",
    });
    assert.deepEqual(parseDesktopArgs(["--home", "rel/home", "projects/foo", "--enable-features=X"], "/cwd"), {
      demo: false, homeDir: "/cwd/rel/home", workspace: "/cwd/projects/foo",
    });
    assert.deepEqual(parseDesktopArgs([], "/cwd"), { demo: false });
  });

  it("never mistakes the app path for a workspace, even when Chromium moves it after the switches", () => {
    assert.deepEqual(parseDesktopArgs(["--class=ithaca", "--home=/h", "/repo/desktop"], "/cwd", ["/repo/desktop"]), {
      demo: false, homeDir: "/h",
    });
    assert.deepEqual(parseDesktopArgs(["/repo/desktop", "../projects/foo"], "/repo", ["/repo/desktop/"]), {
      demo: false, workspace: "/projects/foo",
    });
  });
});
