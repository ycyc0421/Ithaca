import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api, ApiError } from "../src/api/client.ts";
import type { DeskSnapshot, DeskSummary } from "../src/api/types.ts";
import { App } from "../src/App.tsx";
import { DeskCreator } from "../src/components/Bookshelf.tsx";
import { applyDesktopChrome, desktop, type DesktopBridgeApi } from "../src/platform/desktop.ts";
import { useFolderDrop } from "../src/hooks/useFolderDrop.ts";

function installBridge(overrides: Partial<DesktopBridgeApi> = {}) {
  const bridge: DesktopBridgeApi = {
    isDesktop: true,
    platform: "darwin",
    insets: { left: 78, right: 0 },
    pickDirectory: vi.fn(async () => "/home/ada/projects/foo"),
    openDeskWindow: vi.fn(async () => undefined),
    getPathForFile: vi.fn(() => "/home/ada/projects/dropped"),
    setTheme: vi.fn(),
    notify: vi.fn(async () => undefined),
    ...overrides,
  };
  window.__ITHACA_DESKTOP__ = bridge;
  return bridge;
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.__ITHACA_DESKTOP__;
  const root = document.documentElement;
  delete root.dataset.desktop;
  root.style.removeProperty("--window-inset-left");
  root.style.removeProperty("--window-inset-right");
});

describe("DesktopBridge browser fallbacks", () => {
  it("reports a plain browser and degrades every call", async () => {
    expect(desktop.isDesktop).toBe(false);
    expect(desktop.platform).toBe("web");
    expect(desktop.insets).toEqual({ left: 0, right: 0 });
    expect(await desktop.pickDirectory("/tmp")).toBeNull();
    expect(desktop.getPathForFile(new File(["x"], "x.txt"))).toBeNull();
    expect(() => desktop.setTheme("night", "group")).not.toThrow();
    applyDesktopChrome();
    expect(document.documentElement.dataset.desktop).toBeUndefined();
  });

  it("opens a new browser tab for a Desk", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    desktop.openDeskWindow("private:desk_a", "/desk/private%3Adesk_a");
    expect(open).toHaveBeenCalledWith("/desk/private%3Adesk_a", "_blank", "noopener");
  });

  it("does not raise web notifications without permission", () => {
    const ctor = vi.fn();
    vi.stubGlobal("Notification", Object.assign(ctor, { permission: "denied" }));
    desktop.notify({ title: "t", body: "b", deskId: "d", isPrivate: true });
    expect(ctor).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("DesktopBridge in Electron", () => {
  it("forwards calls to window.__ITHACA_DESKTOP__", async () => {
    const bridge = installBridge();
    const open = vi.spyOn(window, "open");
    expect(desktop.isDesktop).toBe(true);
    expect(desktop.platform).toBe("darwin");
    expect(await desktop.pickDirectory(null)).toBe("/home/ada/projects/foo");
    expect(bridge.pickDirectory).toHaveBeenCalledWith(undefined);
    desktop.openDeskWindow("group:lab", "/desk/group%3Alab");
    expect(bridge.openDeskWindow).toHaveBeenCalledWith("group:lab");
    expect(open).not.toHaveBeenCalled();
    desktop.setTheme("night", "shared_screen");
    expect(bridge.setTheme).toHaveBeenCalledWith("night", "shared_screen");
    desktop.notify({ title: "回信", body: "到了", deskId: "private:desk_a", isPrivate: true, kind: "letter" });
    expect(bridge.notify).toHaveBeenCalledWith({ title: "回信", body: "到了", deskId: "private:desk_a", isPrivate: true });
    expect(desktop.getPathForFile(new File(["x"], "x"))).toBe("/home/ada/projects/dropped");
  });

  it("exposes window-control insets as CSS variables", () => {
    installBridge({ platform: "linux", insets: { left: 0, right: 138 } });
    applyDesktopChrome();
    const root = document.documentElement;
    expect(root.dataset.desktop).toBe("linux");
    expect(root.style.getPropertyValue("--window-inset-left")).toBe("0px");
    expect(root.style.getPropertyValue("--window-inset-right")).toBe("138px");
  });

  it("offers the native folder picker in the Desk creator, keeping the inline browser", async () => {
    const bridge = installBridge();
    vi.spyOn(api, "browse").mockResolvedValue({ currentPath: "/home/ada", parentPath: "/home", homePath: "/home/ada", entries: [] });
    render(<DeskCreator onCancel={() => undefined} onCreated={() => undefined} />);
    expect(screen.queryByText("选择本地文件夹…")).toBeNull();
    fireEvent.click(screen.getByLabelText("摊开一个文件夹"));
    fireEvent.click(screen.getByText("选择本地文件夹…"));
    await waitFor(() => expect(screen.getByText("已选：/home/ada/projects/foo")).toBeTruthy());
    expect(bridge.pickDirectory).toHaveBeenCalledWith(undefined);
    expect(screen.getByLabelText("文件夹路径")).toBeTruthy();
  });

  it("hides the native picker in a browser", () => {
    vi.spyOn(api, "browse").mockResolvedValue({ currentPath: "/home/ada", parentPath: "/home", homePath: "/home/ada", entries: [] });
    render(<DeskCreator onCancel={() => undefined} onCreated={() => undefined} />);
    fireEvent.click(screen.getByLabelText("摊开一个文件夹"));
    expect(screen.queryByText("选择本地文件夹…")).toBeNull();
    expect(screen.getByLabelText("文件夹路径")).toBeTruthy();
  });
});

function DropProbe({ onFolder }: { onFolder: (path: string) => void }) {
  const dropping = useFolderDrop(desktop.isDesktop, onFolder);
  return <p>{dropping ? "dropping" : "idle"}</p>;
}

function fileDrag(type: string, isFile?: boolean) {
  const file = new File([""], "foo");
  const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
  const items = isFile === undefined ? [] : [{ webkitGetAsEntry: () => ({ isFile }) }];
  Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [file], items, dropEffect: "none" } });
  return event;
}

describe("folder drop", () => {
  it.each(["dragend", "blur"])("clears nested drag depth on %s", (type) => {
    installBridge();
    render(<DropProbe onFolder={vi.fn()} />);
    fireEvent(window, fileDrag("dragenter"));
    fireEvent(window, fileDrag("dragenter"));
    fireEvent(window, new Event(type));
    expect(screen.getByText("idle")).toBeTruthy();
    fireEvent(window, fileDrag("dragenter"));
    fireEvent(window, fileDrag("dragleave"));
    expect(screen.getByText("idle")).toBeTruthy();
  });

  it("resolves the dropped folder's path through the bridge", () => {
    const bridge = installBridge();
    const onFolder = vi.fn();
    render(<DropProbe onFolder={onFolder} />);
    act(() => void window.dispatchEvent(fileDrag("dragenter")));
    expect(screen.getByText("dropping")).toBeTruthy();
    const drop = fileDrag("drop");
    act(() => void window.dispatchEvent(drop));
    expect(drop.defaultPrevented).toBe(true);
    expect(screen.getByText("idle")).toBeTruthy();
    expect(bridge.getPathForFile).toHaveBeenCalled();
    expect(onFolder).toHaveBeenCalledWith("/home/ada/projects/dropped");
  });

  it("ignores drops in a browser", () => {
    const onFolder = vi.fn();
    render(<DropProbe onFolder={onFolder} />);
    act(() => void window.dispatchEvent(fileDrag("dragenter")));
    expect(screen.getByText("idle")).toBeTruthy();
    act(() => void window.dispatchEvent(fileDrag("drop")));
    expect(onFolder).not.toHaveBeenCalled();
  });
});

async function openStudy() {
  installBridge();
  const desk: DeskSummary = {
    id: "private", title: "Study", audienceKind: "private", workspaceRoot: null, foregroundBranchId: "fg",
    foregroundStatus: "idle", isCompacting: true, activeWorkCount: 0, openProposalCount: 0, updatedAt: 1,
  };
  const snapshot: DeskSnapshot = {
    desk, timeline: [], activeToolLabel: null, workJobs: [], openProposals: [], memoryCards: [],
    context: { tokenEstimate: 0, softLimitTokens: 0, hardLimitTokens: 0, cacheHitPct: null },
  };
  const stream = { onopen: vi.fn(), onmessage: vi.fn(), close: vi.fn() };
  vi.stubGlobal("EventSource", class { constructor() { return stream; } });
  vi.spyOn(api, "bootstrap").mockResolvedValue({
    desks: [desk], defaultDeskId: desk.id, availableModels: [],
    identity: {
      id: "self", name: "Ada", defaultModel: { provider: "demo", modelId: "demo" }, forkMode: "manual",
      proposalJoinMode: "manual", policyVersion: 1, revokedScopes: [],
    },
  });
  vi.spyOn(api, "browse").mockResolvedValue({ currentPath: "/home", parentPath: "/", homePath: "/home", entries: [] });
  const list = vi.spyOn(api, "listDesks").mockResolvedValue({ desks: [desk] });
  const snapshots = vi.spyOn(api, "snapshot").mockResolvedValue(snapshot);
  render(<App />);
  await screen.findByText("正在把旧页折好…");
  return { stream, list, snapshots, snapshot };
}

describe("Desk window updates", () => {
  it("refreshes the bookshelf on open, focus and SSE reconnect", async () => {
    const { stream, list } = await openStudy();
    act(() => stream.onopen());
    expect(list).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { ctrlKey: true, key: "k" });
    expect(list).toHaveBeenCalledTimes(1);
    fireEvent.focus(window);
    expect(list).toHaveBeenCalledTimes(2);
    act(() => stream.onopen());
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("clears a discarded foreground compaction immediately and reconciles with the daemon", async () => {
    const { stream, snapshots, snapshot } = await openStudy();
    snapshots.mockResolvedValue({ ...snapshot, desk: { ...snapshot.desk, isCompacting: false } });
    const event = { type: "compaction_discarded", branchId: "fg", reason: "stale" };
    act(() => stream.onmessage({ data: JSON.stringify({ seq: 1, timestamp: 2, deskId: "private", event }) }));
    expect(screen.queryByText("正在把旧页折好…")).toBeNull();
    await waitFor(() => expect(snapshots).toHaveBeenCalledTimes(2));
  });

  it("rejects regular files locally and translates daemon INVALID_PATH failures", async () => {
    const create = vi.spyOn(api, "createDesk").mockRejectedValue(new ApiError(400, "INVALID_PATH", "invalid"));
    await openStudy();
    fireEvent(window, fileDrag("drop", true));
    expect(screen.getByText("只能放上一个文件夹")).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
    fireEvent(window, fileDrag("drop"));
    expect(screen.getByText("正在摊开…")).toBeTruthy();
    await screen.findByText("只能放上一个文件夹");
    expect(create).toHaveBeenCalledTimes(1);
  });
});
