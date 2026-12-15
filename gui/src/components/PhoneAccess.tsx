import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CircleCheck, Clock, Laptop, LoaderCircle, ShieldCheck, Smartphone } from "lucide-react";
import { onMenu, openExternalUrl } from "../lib/backend";
import { guidance, type Status } from "../lib/phoneSetup";
import { Button, Modal } from "./ui";

export function openPhone() {
  window.dispatchEvent(new Event("mash-phone"));
}
const control = (action: string, owner: string, options: Record<string, string> = {}) =>
  invoke<Status>("phone_control", { action, options: { owner, ...options } });

const setupStyle =
  "mx-auto flex max-w-[410px] flex-col gap-4 pb-2 text-center leading-snug " +
  "[&_button]:min-h-10 [&_button]:rounded-xl [&_button]:px-4 [&_button]:text-[15px] " +
  "[&_h2]:text-[24px] [&_h2]:font-bold [&_h2]:tracking-tight [&>p]:text-muted";

function Setup({ close }: { close: () => void }) {
  const [owner] = useState(() => crypto.randomUUID());
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState("");
  const [retryAction, setRetryAction] = useState("start");
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const serial = useRef(0);
  const failure = error || status?.failure || "";
  const guide = guidance(failure);
  // The desktop owns startup retries. Opening Preferences must not start a second loop.
  const retrySetup = !!guide && !guide.manual && !status?.restoring && !status?.running && retryAction === "start";

  async function act(action: string, options: Record<string, string> = {}, silent = false) {
    const request = ++serial.current;
    if (!silent) setBusy(true);
    try {
      const result = await control(action, owner, options);
      if (!mounted.current) {
        if (result.pairing) await control("cancel", owner);
        return;
      }
      if (request !== serial.current) return;
      if (result.failure === "closing") return close();
      setStatus(result);
      if (action === "status" && status?.running && !result.running && !result.restoring) {
        setRetryAction("start");
        setError(status.pairing && status.ready ? "expired" : "disconnected");
      } else if (action === "forget" && failure === "binding" && result.devices.length) {
        setError("binding");
      } else setError("");
    } catch (e) {
      if (!mounted.current || request !== serial.current) return;
      if (String(e) === "closing") return close();
      setRetryAction(action === "start" ? "start" : "status");
      setError(String(e) || "failed");
    } finally {
      if (mounted.current && request === serial.current) setBusy(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void act("status");
    return () => {
      mounted.current = false;
      ++serial.current;
      void control("cancel", owner).catch(() => undefined);
    };
  }, [owner]);

  useEffect(() => {
    if (busy || error === "saveOff" || (!retrySetup && !status?.running && !status?.restoring)) return;
    let checking = false;
    const timer = setInterval(
      async () => {
        if (checking) return;
        checking = true;
        try {
          await act(retrySetup ? "start" : "status", {}, true);
        } finally {
          checking = false;
        }
      },
      retrySetup ? 3500 : 1100,
    );
    return () => clearInterval(timer);
  }, [busy, error, retrySetup, status?.restoring, status?.running, status?.ready, status?.pairing]);

  const access = (
    <div className="flex gap-2 rounded-xl bg-base p-4 text-left text-[14px] leading-snug text-muted">
      <ShieldCheck className="shrink-0" size={19} />
      <p>
        An approved phone can access all current and future projects, including hidden conversations. Agents can read
        files and run tools with your Mac account.
      </p>
    </div>
  );
  const seconds = status?.pairingSeconds;
  const expiry = seconds != null && (
    <span className="flex items-center justify-center gap-1.5 text-sm text-wait">
      <Clock size={15} /> Expires in{" "}
      <b>
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </b>
    </span>
  );
  const devices = status?.devices ?? [];
  const manage = devices.length > 0 && (
    <details className="text-left" open={failure === "binding" || undefined}>
      <summary className="cursor-pointer">Approved phones ({devices.length})</summary>
      {devices.map((d) => (
        <div className="mt-2 flex items-center justify-between gap-2" key={d.id}>
          <span className="break-all">
            {d.name || "Phone"}
            {devices.some((other) => other.id !== d.id && other.name === d.name) && " · " + d.id}
          </span>
          <Button disabled={busy} onClick={() => void act("forget", { id: d.id })}>
            Remove
          </Button>
        </div>
      ))}
    </details>
  );
  const turnOff = (
    <Button disabled={busy} onClick={() => void act("off")}>
      Turn off
    </Button>
  );
  if (error === "saveOff")
    return (
      <div className={setupStyle}>
        <p role="alert">
          Access stopped, but mash could not save your choice. Check disk space and folder permissions, then select Turn
          off again before you quit.
        </p>
        {turnOff}
      </div>
    );
  if (guide || status?.restoring)
    return (
      <div className={setupStyle}>
        {status?.restoring ? (
          <strong role="status">Reconnecting…</strong>
        ) : (
          <Laptop className="mx-auto rounded-2xl bg-impl-soft p-4 text-impl" size={66} />
        )}
        {guide && (
          <>
            <h2>{guide.title}</h2>
            <p>{guide.text}</p>
          </>
        )}
        {guide?.url && (
          <Button variant="primary" onClick={() => openExternalUrl(guide.url!)}>
            {guide.label}
          </Button>
        )}
        {status?.restoring ? (
          <>
            <small>Phone access is offline. Mash will try again automatically.</small>
            {turnOff}
          </>
        ) : guide?.manual ? (
          <Button disabled={busy} variant="primary" onClick={() => void act(retryAction)}>
            Try again
          </Button>
        ) : (
          <small>Mash will continue automatically when this step is complete.</small>
        )}
        {manage}
      </div>
    );
  return (
    <div className={setupStyle}>
      {!status?.running ? (
        <>
          <div className="mx-auto flex items-center justify-center gap-2 rounded-2xl bg-impl-soft p-4 text-impl">
            <Laptop size={36} />
            <Smartphone size={28} />
          </div>
          <h2>Use mash on your phone</h2>
          <p>Continue chats and tasks, answer questions and approve requests from your phone.</p>
          <p>Connect Tailscale on both devices with the same account. Keep this Mac awake with mash open.</p>
          {access}
          <Button
            className="self-center bg-[#5148dc]! text-white!"
            disabled={busy}
            variant="primary"
            onClick={() => void act("start")}
          >
            {busy ? "Checking…" : "Enable phone access"}
          </Button>
          {manage}
        </>
      ) : !status.ready ? (
        <>
          <LoaderCircle className="mx-auto animate-spin text-impl" size={32} />
          <p role="status">Starting the private connection…</p>
          {devices.length > 0 && turnOff}
        </>
      ) : status.phrase ? (
        <>
          <Smartphone className="mx-auto rounded-2xl bg-impl-soft p-4 text-impl" size={66} />
          <h2 className="wrap-anywhere">Allow access for {status.phone || "this phone"}?</h2>
          <p>Select Allow access only if you started pairing and both screens show the same code.</p>
          <div className="mx-auto w-full max-w-[330px] rounded-2xl bg-impl-soft p-3 font-mono text-3xl font-bold tracking-wider text-impl">
            {status.phrase}
          </div>
          {expiry}
          {access}
          <p>Anyone with this phone unlocked can use mash.</p>
          <div className="flex justify-center gap-3">
            <Button disabled={busy} onClick={() => void act("deny")}>
              Deny
            </Button>
            <Button
              className="bg-[#5148dc]! text-white!"
              disabled={busy || seconds === 0}
              variant="primary"
              onClick={() => void act("approve", { phrase: status.phrase! })}
            >
              Allow access
            </Button>
          </div>
        </>
      ) : status.pairing ? (
        <>
          <h2>Scan with your phone camera</h2>
          <img className="self-center bg-white" width={196} height={196} src={status.qr} alt="Private mash address" />
          {expiry}
          <p>Open the link. For iPhone alerts, add mash to your Home Screen and open it from the new icon.</p>
          <p>Keep this window open to compare codes.</p>
          <details>
            <summary className="cursor-pointer">Can’t connect?</summary>
            <p className="select-text break-all">{status.origin}</p>
            <p>
              Connect Tailscale on both devices with the same account. If the page still does not open, ask your network
              administrator if the phone can reach this computer on TCP port 8443.
            </p>
          </details>
        </>
      ) : (
        <>
          <CircleCheck className="mx-auto rounded-2xl bg-pass-soft p-4 text-pass" size={66} />
          <h2>Phone access is on</h2>
          <p>Keep mash open and this computer awake. Access resumes when mash starts unless you turn it off.</p>
          <details>
            <summary className="cursor-pointer">Show QR code and address</summary>
            <img className="mx-auto bg-white" width={196} height={196} src={status.qr} alt="Private mash address" />
            <p className="select-text break-all">{status.origin}</p>
          </details>
          {manage}
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => void act("pair")}>
              Add phone
            </Button>
            {turnOff}
            <Button variant="primary" className="ml-auto" onClick={close}>
              Done
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
export function PhoneAccess() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = () => setOpen(true);
    const listener = onMenu("phone", show);
    window.addEventListener("mash-phone", show);
    return () => {
      window.removeEventListener("mash-phone", show);
      listener.then((f) => f());
    };
  }, []);
  return (
    <Modal open={open} onOpenChange={setOpen} title="Phone access" wide>
      {open && <Setup close={() => setOpen(false)} />}
    </Modal>
  );
}
