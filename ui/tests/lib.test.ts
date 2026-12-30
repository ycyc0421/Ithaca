import { describe, expect, it } from "vitest";
import { decideRoute, deskIdFromPath, deskPath } from "../src/lib/routing.ts";
import { mayNotify, PRESENCE_TTL_MS, type PresenceBeacon } from "../src/lib/presence.ts";
import { dayDividerLabel, tildify } from "../src/lib/format.ts";

describe("routing", () => {
  it("trades ?token for a cookie and returns to the same path", () => {
    expect(decideRoute("/desk/private", "?token=abc")).toEqual({
      kind: "auth",
      href: "/auth/bootstrap?token=abc&next=%2Fdesk%2Fprivate",
    });
  });

  it("resolves desk ids, including encoded ones", () => {
    expect(decideRoute("/desk/group%3Alab", "")).toEqual({ kind: "desk", deskId: "group:lab" });
    expect(deskIdFromPath("/desk/private:desk_1a2b/")).toBe("private:desk_1a2b");
    expect(decideRoute("/", "")).toEqual({ kind: "root" });
    expect(deskPath("group:lab")).toBe("/desk/group%3Alab");
  });
});

describe("notification presence (T10)", () => {
  const now = 100_000;
  const peer = (audienceKind: PresenceBeacon["audienceKind"], extra: Partial<PresenceBeacon> = {}): PresenceBeacon => ({
    windowId: Math.random().toString(36),
    deskId: audienceKind,
    audienceKind,
    visible: true,
    focused: false,
    at: now - 1000,
    ...extra,
  });

  it("audience desks never notify", () => {
    expect(mayNotify({ audienceKind: "group" }, [], now)).toBe(false);
    expect(mayNotify({ audienceKind: "shared_screen" }, [], now)).toBe(false);
  });

  it("private desks hush while a group / shared_screen desk is on screen", () => {
    expect(mayNotify({ audienceKind: "private" }, [peer("private")], now)).toBe(true);
    expect(mayNotify({ audienceKind: "private" }, [peer("shared_screen")], now)).toBe(false);
    expect(mayNotify({ audienceKind: "private" }, [peer("group", { visible: false, focused: false })], now)).toBe(true);
    expect(mayNotify({ audienceKind: "private" }, [peer("group", { at: now - PRESENCE_TTL_MS - 1 })], now)).toBe(true);
  });
});

describe("format", () => {
  it("labels day dividers in Chinese with the part of day", () => {
    const ts = new Date(2026, 11, 30, 15, 0).getTime();
    expect(dayDividerLabel(ts, ts)).toBe("十二月三十日 · 下午");
    expect(dayDividerLabel(new Date(2025, 0, 2, 9).getTime(), ts)).toBe("2025年一月二日 · 上午");
  });

  it("tildifies home paths", () => {
    expect(tildify("/home/ada/projects/Ithaca", "/home/ada")).toBe("~/projects/Ithaca");
    expect(tildify("/srv/data", "/home/ada")).toBe("/srv/data");
  });
});
