import { useEffect, useRef, useState } from "react";
import { desktop } from "../platform/desktop.ts";

/**
 * Desktop only: dragging a local folder onto the Study resolves its real path
 * through the DesktopBridge and hands it to `onFolder`. Returns whether a drag
 * carrying files is currently over the window (for the paper drop cue).
 */
export function useFolderDrop(enabled: boolean, onFolder: (path: string) => void): boolean {
  const [dropping, setDropping] = useState(false);
  const onFolderRef = useRef(onFolder);
  onFolderRef.current = onFolder;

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
    const drop = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDropping(false);
      const file = e.dataTransfer?.files[0];
      const path = file ? desktop.getPathForFile(file) : null;
      if (path) onFolderRef.current(path);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, [enabled]);

  return dropping;
}
