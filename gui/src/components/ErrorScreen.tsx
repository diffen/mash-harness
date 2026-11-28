import { Component, type ErrorInfo, type ReactNode } from "react";
import { desktop, logMessage, revealLogs } from "../lib/backend";
import { describeError } from "../lib/logging";
import { Button } from "./ui";

interface State {
  failed: boolean;
  text: string;
  copied: boolean;
}

// Show the error instead of an empty window. The backend and the agent turns
// do not stop when the window has an error.
export class ErrorScreen extends Component<{ children: ReactNode }, State> {
  state: State = { failed: false, text: "", copied: false };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { failed: true, text: describeError(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    const stack = info.componentStack ? `\nComponent stack:${info.componentStack}` : "";
    logMessage("error", `The window stopped because of an error.\n${describeError(error)}${stack}`);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const { text, copied } = this.state;
    return (
      <div className="flex h-full items-center justify-center bg-base px-4 py-8">
        <div role="alert" className="flex w-full max-w-[640px] flex-col gap-4">
          <h1 className="text-[18px] font-bold">The window stopped because of an error</h1>
          <p className="text-muted">
            {desktop ? "Mash wrote the error to the log. " : "The browser console shows the error. "}
            The agents continue to work. Reload the window to continue.
          </p>
          <pre className="max-h-[40vh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-sunk p-3 font-mono text-[11px] leading-normal text-block">
            {text}
          </pre>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" onClick={() => window.location.reload()}>
              Reload the window
            </Button>
            <Button
              onClick={() =>
                navigator.clipboard.writeText(text).then(
                  () => this.setState({ copied: true }),
                  () => undefined,
                )
              }
            >
              {copied ? "Copied" : "Copy the error"}
            </Button>
            {desktop && <Button onClick={() => revealLogs().catch(() => undefined)}>Show the log file</Button>}
          </div>
        </div>
      </div>
    );
  }
}
