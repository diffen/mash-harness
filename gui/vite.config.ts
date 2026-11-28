import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type Client = { send(event: string, payload?: unknown): void };

// Browser development only: start `mash serve` from this repository and relay its
// JSON lines over the Vite dev-server socket. In the desktop app, Tauri does this.
//
// Each browser tab numbers its requests from 1. The bridge gives each request a
// new ID for the backend, and sends the response only to the tab that sent the
// request, with the original ID. Notifications go to all tabs.
//
// When a new backend replaces an earlier one, the bridge sends `mash:started` to
// all tabs. A tab then forgets the worker statuses of the earlier backend.
function mashBridge(): Plugin {
  return {
    name: "mash-backend-bridge",
    apply: "serve",
    configureServer(server) {
      const python = process.env.MASH_PYTHON || "python3";
      let child: ChildProcess | null = null;
      // Set while a restart waits for the earlier backend to stop. Lines that
      // arrive in that time wait in `queued` and go to the new backend.
      let stopping: Promise<void> | null = null;
      let queued: string[] = [];
      let generation = 0;
      let nextId = 1;
      const requests = new Map<number, { client: Client; id: unknown }>();

      // The bridge writes this error itself. The backend did not reply, so
      // `data.no_reply` tells the client that the result is unknown.
      const reply = (origin: { client: Client; id: unknown }, message: string) =>
        origin.client.send("mash:message", {
          line: JSON.stringify({ jsonrpc: "2.0", id: origin.id, error: { code: -32000, message, data: { no_reply: true } } }),
        });

      // Requests to a backend that stopped get no response. Give each one an error.
      const failRequests = (message: string) => {
        for (const origin of requests.values()) reply(origin, message);
        requests.clear();
      };

      const stopped = (proc: ChildProcess, code: number | null, stderr: string[]) => {
        if (child !== proc) return;
        child = null;
        failRequests("The mash backend stopped.");
        server.ws.send("mash:exit", { code, stderr });
      };

      const start = () => {
        const proc = spawn(python, ["-m", "mash", "serve"], {
          cwd: repoRoot,
          // The offline test provider is available during development.
          env: { ...process.env, PYTHONPATH: repoRoot, MASH_GUI_TEST_PROVIDER: "1" },
          stdio: ["pipe", "pipe", "inherit"],
        });
        child = proc;
        generation += 1;
        if (generation > 1) server.ws.send("mash:started", { generation });
        // A missing interpreter causes `error` and possibly no `exit`. Without
        // these handlers, the error stops the development server.
        proc.on("error", (e) => stopped(proc, null, [`Cannot start mash serve with ${python}: ${e.message}`]));
        proc.stdin!.on("error", (e) => {
          stopped(proc, null, [`Cannot send to mash serve: ${e.message}`]);
          proc.kill();
        });
        createInterface({ input: proc.stdout! }).on("line", (line) => {
          // Output of a replaced backend (for example its last worker status) is stale.
          if (child !== proc) return;
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            return;
          }
          const origin = msg && msg.id != null ? requests.get(msg.id) : undefined;
          if (origin) {
            requests.delete(msg.id);
            origin.client.send("mash:message", { line: JSON.stringify({ ...msg, id: origin.id }) });
          } else if (msg && msg.method) {
            server.ws.send("mash:message", { line });
          }
        });
        proc.on("exit", (code) => stopped(proc, code, []));
      };

      server.ws.on("mash:send", (data: { line: string }, client: Client) => {
        let msg: any;
        try {
          msg = JSON.parse(data.line);
        } catch {
          return;
        }
        let origin: { client: Client; id: unknown } | null = null;
        if (msg && msg.id != null) {
          const id = nextId++;
          origin = { client, id: msg.id };
          requests.set(id, origin);
          msg = { ...msg, id };
        }
        if (stopping) {
          queued.push(JSON.stringify(msg));
          return;
        }
        if (!child) start();
        const stdin = child?.stdin;
        if (stdin && stdin.writable) {
          stdin.write(JSON.stringify(msg) + "\n");
        } else if (origin) {
          requests.delete(msg.id);
          reply(origin, "The mash backend is not running.");
        }
      });

      // Close the stdin of a backend, so that it stops its workers and saves the
      // conversations, as the desktop app does. Kill it after 15 seconds.
      const stop = (proc: ChildProcess) =>
        new Promise<void>((resolve) => {
          if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return resolve();
          const timer = setTimeout(() => proc.kill("SIGKILL"), 15000);
          proc.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          proc.stdin?.end();
        });

      server.ws.on("mash:restart", async () => {
        if (stopping) return;
        const old = child;
        child = null;
        failRequests("The mash backend restarted.");
        if (old) {
          stopping = stop(old);
          await stopping;
          stopping = null;
        }
        if (!child) start();
        const lines = queued;
        queued = [];
        // start() sets `child`. TypeScript cannot see that.
        const current = child as ChildProcess | null;
        for (const line of lines) current?.stdin?.write(line + "\n");
      });
      server.httpServer?.on("close", () => child?.kill());
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), mashBridge()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, host: "127.0.0.1" },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: { target: "safari16", outDir: "dist", emptyOutDir: true },
});
