import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import App from "./App";
import { ErrorScreen } from "./components/ErrorScreen";
import { installErrorHandlers, reportError } from "./lib/backend";
import { installNotifications } from "./notifications";

installErrorHandlers();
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
