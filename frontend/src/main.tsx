import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./app/App";
import { APP_HOST } from "./lib/api";
import "./index.css";

if (location.hostname !== APP_HOST) {
  // Old bookmarks: passkeys only work on the host name they were created for.
  const url = new URL(location.href);
  url.hostname = APP_HOST;
  location.replace(url);
} else {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
