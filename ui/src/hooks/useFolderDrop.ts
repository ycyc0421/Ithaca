import { useEffect, useRef, useState } from "react";
import { desktop } from "../platform/desktop.ts";

/**
 * Desktop only: dragging a local folder onto the Study resolves its real path
 * through the DesktopBridge and hands it to `onFolder`. Returns whether a drag
 * carrying files is currently over the window (for the paper drop cue).
 */
export function useFolderDrop(enabled: boolean, onFolder: (path: string) => void, onInvalid?: () => void): boolean {
  const [dropping, setDropping] = useState(false);
  const handlers = useRef({ onFolder, onInvalid });
  handlers.current = { onFolder, onInvalid };

  useEffect(() => {
    if (!enabled) return;
    let depth = 0;
    const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const enter = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth += 1;
      setDropping(true);
    };
    const over = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const leave = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setDropping(false);
    };
    const reset = () => {
      depth = 0;
      setDropping(false);
    };
    const drop = (e: DragEvent) => {
      reset();
      if (!carriesFiles(e) || !e.dataTransfer) return;
      e.preventDefault();
      const { files, items } = e.dataTransfer;
      const file = files[0];
      // Chromium exposes directories as Files. Other runtimes defer validation to the daemon.
      if (files.length !== 1 || !file || items?.[0]?.webkitGetAsEntry?.()?.isFile) {
        handlers.current.onInvalid?.();
        return;
      }
      const path = desktop.getPathForFile(file);
      if (path) handlers.current.onFolder(path);
      else handlers.current.onInvalid?.();
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
    };
  }, [enabled]);

  return dropping;
}
