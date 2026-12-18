import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import App from "./App";
import { ErrorScreen } from "./components/ErrorScreen";
import { installErrorHandlers, reportError, setFindEnabled } from "./lib/backend";
import { installNotifications } from "./notifications";

installErrorHandlers();
// The native menu survives a webview reload.
setFindEnabled(false);
installNotifications();

createRoot(document.getElementById("root")!, {
  onRecoverableError: (error) => reportError(error, "React recovered from an error."),
}).render(
  <StrictMode>
    <ErrorScreen>
      <App />
    </ErrorScreen>
  </StrictMode>,
);
