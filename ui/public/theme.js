// Set the reading theme before first paint, even when the app bundle is still loading.
try {
  const theme = localStorage.getItem("ithaca.theme");
  if (theme === "day" || theme === "night") document.documentElement.dataset.theme = theme;
} catch {
  // Storage may be unavailable in private browsing.
}
