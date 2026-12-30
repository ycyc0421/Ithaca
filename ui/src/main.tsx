import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/literata";
import "@fontsource-variable/literata/wght-italic.css";
import "@fontsource-variable/inter";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/page.css";
import "./styles/overlays.css";
import { App } from "./App.tsx";
import { applyDesktopChrome } from "./platform/desktop.ts";

applyDesktopChrome();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
