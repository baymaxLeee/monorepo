import { initObservability, installWebVitals } from "@repo/observability";
import { getDesktopBridge } from "@repo/runtime/desktop";
import { createRoot } from "react-dom/client";

import { App } from "./App";

import "./desktop-selection.css";

declare const process: {
  env: {
    API_BASE_URL?: string;
    TELEMETRY_ENDPOINT?: string;
    APP_RELEASE?: string;
  };
};

const telemetryPath = process.env.TELEMETRY_ENDPOINT ?? "/api/telemetry-server/rum/batch";
const apiBase = process.env.API_BASE_URL ?? "";
const telemetryEndpoint =
  apiBase && telemetryPath.startsWith("/") ? `${apiBase.replace(/\/$/, "")}${telemetryPath}` : telemetryPath;

initObservability({
  app: "platform",
  endpoint: telemetryEndpoint,
  release: process.env.APP_RELEASE ?? "dev",
});
installWebVitals();

document.documentElement.classList.toggle("desktop-host", Boolean(getDesktopBridge()));

const container = document.getElementById("root");
if (!container) {
  throw new Error("#root not found");
}
createRoot(container).render(<App />);
