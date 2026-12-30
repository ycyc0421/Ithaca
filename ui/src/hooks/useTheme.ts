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
