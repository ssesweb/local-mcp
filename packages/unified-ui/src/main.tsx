import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/main.css";
import { I18nProvider } from "./lib/i18n";
import { EngineSpriteHost } from "./lib/assets-bridge";
import { AppProvider } from "./state/store";
import { AppShell } from "./components/shell/AppShell";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <I18nProvider>
        <EngineSpriteHost />
        <AppProvider>
          <AppShell />
        </AppProvider>
      </I18nProvider>
    </React.StrictMode>
  );
}
