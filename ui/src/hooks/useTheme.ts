import { useCallback, useEffect, useState } from "react";

export type ThemeChoice = "auto" | "day" | "night";

const KEY = "ithaca.theme";

function read(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === "day" || v === "night" ? v : "auto";
  } catch {
    return "auto";
  }
}

/** auto → day → night → auto. `auto` follows `prefers-color-scheme`. */
export function useTheme() {
  const [theme, setTheme] = useState<ThemeChoice>(read);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "auto") delete root.dataset.theme;
    else root.dataset.theme = theme;
    try {
      if (theme === "auto") localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, theme);
    } catch {
      /* private mode */
    }
  }, [theme]);

  const cycle = useCallback(() => setTheme((t) => (t === "auto" ? "day" : t === "day" ? "night" : "auto")), []);
  return { theme, cycle };
}

const DARK = "(prefers-color-scheme: dark)";

/** The light actually on the page: an explicit choice, or the system scheme while on `auto`. */
export function useReadingMode(theme: ThemeChoice): "day" | "night" {
  const query = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(DARK).matches;
  const [systemDark, setSystemDark] = useState<boolean>(query);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(DARK);
    const sync = () => setSystemDark(media.matches);
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);
  return theme === "auto" ? (systemDark ? "night" : "day") : theme;
}
