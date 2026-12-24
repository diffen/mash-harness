"use strict";
// Keep tickets and conversation data in memory. Never render agent HTML.
const $ = (s) => document.querySelector(s),
  main = $("#main"),
  bottom = $("#bottom"),
  title = $("#title"),
  dialog = $("dialog"),
  sheet = $("#sheet"),
  statusLine = $("#status");
// DOM insertion converts missing values and nested arrays to visible text.
const content = (items) => items.flat(Infinity).filter((item) => item != null && item !== false);
function el(tag, ...children) {
  const [name, cls] = tag.split(".");
  const node = document.createElement(name);
  if (cls) node.className = cls;
  node.append(...content(children));
  return node;
}
const row = (...args) => el("div.row", ...args),
  p = (t) => el("p", t),
  small = (t) => el("small", t);
const markdown = (text) => window.mashMarkdown?.render(text, document);
function button(text, fn, cls = "") {
  const b = el("button", text);
  b.className = cls;
  b.onclick = async () => {
    b.disabled = true;
    try {
      await fn();
    } catch (e) {
      notice(e);
    } finally {
      b.disabled = false;
    }
  };
  return b;
}
const modeTitles = { chat: "Chat", task: "Task", brainstorm: "Brainstorm" };
// Only these fixed paths can become icons. Reply text always goes through text nodes.
const paths = {
  back: "M15 5l-7 7 7 7",
  right: "M9 5l7 7-7 7",
  down: "M5 9l7 7 7-7",
  up: "M5 15l7-7 7 7",
  more: "M5 12h.1M12 12h.1M19 12h.1",
  close: "M6 6l12 12M18 6L6 18",
  plus: "M5 12h14M12 5v14",
  minus: "M5 12h14",
  check: "M4 12l5 5L20 6",
  folder: "M3 5h7l2 2h9v13H3z",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  gauge: "M3 18a10 10 0 1 1 18 0H3M12 14l5-6",
  bell: "M4 17h16l-2-4V9a6 6 0 0 0-12 0v4zM10 20q2 2 4 0",
  // Match the desktop ModeIcon paths.
  task: "M21 11v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11M7.5 11.8c1.4.5 2.8 2 3.6 4.2C13.8 10.7 18 6 22 3.5",
  brainstorm: "M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" +
    "M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1",
  chat: "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z",
  shield: "M12 2q4 3 9 4v5q0 7-9 11-9-4-9-11V6q5-1 9-4M8 12l3 3 5-6",
  question: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 5 2l-2 2v1M12 17v.3",
  terminal: "M3 3h18v18H3zM7 8l4 4-4 4M13 16h4",
  reply: "M10 5l-7 7 7 7M3 12h12q6 0 6 7",
  send: "M12 20V4m-7 7 7-7 7 7",
  latest: "M12 4v16m-7-7 7 7 7-7",
  add: "M3 20a7 7 0 0 1 14 0M14 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 10h6m-3-3v6",
  remove: "M3 20a7 7 0 0 1 14 0M14 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 10h6",
  paperclip: "M21 11L11 21A6 6 0 0 1 3 12L13 2A4 4 0 0 1 19 8L9 18A2 2 0 0 1 6 15L16 5",
  file: "M5 2h9l5 5v15H5zM14 2v6h5M9 12h6M9 16h6",
  share: "M12 15V2m-4 4 4-4 4 4M8 9H4v12h16V9h-4",
  install: "M3 3h18v18H3zM7 12h10M12 7v10",
  phone: "M6 2h12v20H6zM11 19h2",
  laptop: "M4 5h16v12H4zM2 20h20",
};
function icon(name, size = 20) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS(svg.namespaceURI, "path");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", size);
  svg.setAttribute("height", size);
  if (Object.hasOwn(modeTitles, name)) svg.setAttribute("class", "modeIcon");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}
function control(name, text, fn, cls = "icon", visible = false) {
  const b = button("", fn, cls);
  b.setAttribute("aria-label", text);
  b.append(icon(name), ...(visible ? [text] : []));
  return b;
}
const tile = (name, cls = "") => el("span.tile " + cls, icon(name));
const providerNames = new Map([
  ["antigravity", "Antigravity"],
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["grok", "Grok"],
  ["muse", "Muse"],
  ["opencode", "OpenCode"],
]);
const providerName = (name) => providerNames.get(name) ?? name;
function avatar(name) {
  if (!providerNames.has(name)) return tile("terminal", "agent");
  const mark = el("span.tile providerIcon " + name);
  mark.setAttribute("aria-hidden", "true");
  return mark;
}
function input(value = "", type = "text") {
  const field = el(type === "textarea" ? "textarea" : "input");
  if (type !== "textarea") field.type = type;
  if (type === "checkbox") field.checked = !!value;
  else field.value = value ?? "";
  return field;
}
function select(items, value, fn) {
  const field = el("select");
  for (const item of items) {
    const [id, text] = Array.isArray(item) ? item : [item, item];
    field.add(new Option(text, id, false, id === value));
  }
  field.onchange = () => Promise.resolve(fn?.(field.value)).catch(notice);
  return field;
}
const label = (name, field) => (field.type === "checkbox" ? el("label", field, name) : el("label", name, field));
function notice(e) {
  const n = $("#notice");
  if (popup?.open || dialog.open) {
    const msg = el("p.notice", String(e));
    msg.role = "alert";
    (popup?.firstChild || sheet).prepend(msg);
    if (popup) popup.scrollTop = 0;
    dialog.scrollTop = 0;
    return;
  }
  n.hidden = false;
  n.textContent = String(e);
  n.onclick = () => (n.hidden = true);
}
function showSheet(name, nodes, showDone) {
  sheet.removal = null;
  dialog.oncancel = null;
  const heading = el("strong", name);
  heading.id = "sheet-title";
  sheet.className = "sheet";
  sheet.replaceChildren(row(heading, showDone && button("Done", () => dialog.close(), "text")), ...content(nodes));
  dialog.showModal();
  dialog.scrollTop = 0;
}
function modal(name, ...nodes) {
  showSheet(name, nodes, true);
}
function confirmSheet(title, message, action, submit) {
  showSheet(
    title,
    [
      p(message),
      el(
        "div.split",
        button("Cancel", () => dialog.close(), "secondary"),
        button(action, submit, "primary"),
      ),
    ],
    false,
  );
}
const enc = (buf) =>
  btoa(Array.from(new Uint8Array(buf), (v) => String.fromCharCode(v)).join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const dec = (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

const newKey = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
async function installation(create) {
  if (!window.indexedDB) return null;
  const db = await new Promise((resolve, reject) => {
    const r = window.indexedDB.open("mash", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("keys");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  async function store(value) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("keys", value ? "readwrite" : "readonly");
      const table = tx.objectStore("keys"),
        r = value ? table.put(value, "device") : table.get("device");
      tx.oncomplete = () => resolve(r.result);
      tx.onabort = () => reject(tx.error);
    });
  }
  try {
    if (create && !(await store())) await store(await newKey());
    const key = await store();
    return key?.privateKey?.extractable === false && key.publicKey ? key : null;
  } finally {
    db.close();
  }
}
let pair,
  pageKey,
  enrolling = false,
  pairInBrowser = false,
  requestedCookie = false;
const appleMobile = () => typeof navigator.standalone === "boolean" || /iPhone|iPad|iPod/.test(navigator.userAgent);
const homeScreen = () => navigator.standalone || window.matchMedia?.("(display-mode: standalone)")?.matches;

function offerHomeScreen() {
  // Leave the pairing window and connection slots free for the Home Screen app.
  disconnected = true;
  ws.close();
  document.body.classList.remove("locked");
  statusLine.textContent = "Phone setup";
  const browser = /CriOS|FxiOS|EdgiOS/.test(navigator.userAgent) ? "this browser" : "Safari";
  main.className = "setup";
  main.replaceChildren(
    brand("iPhone setup"),
    el(
      "section.intro",
      logo(),
      el("h1", "Add mash to your Home Screen"),
      p("Open mash from its icon to get alerts on this iPhone."),
      el(
        "ol.install",
        el(
          "li",
          tile("share"),
          el("span", "In Safari, tap ", el("strong", "Share"), ". If necessary, tap More first."),
        ),
        el("li", tile("install"), el("span", "Select ", el("strong", "Add to Home Screen"), ".")),
        el(
          "li",
          tile("check"),
          el("span", "Turn on ", el("strong", "Open as Web App"), " if shown. Tap ", el("strong", "Add"), "."),
        ),
        el(
          "li",
          tile("phone"),
          el("span", "Open ", el("strong", "mash"), " from your Home Screen to pair this phone."),
        ),
      ),
    ),
    button("Continue in " + browser + " without notifications", () => {
      // Keep this choice through the cookie handshake, only for this page.
      pairInBrowser = true;
      disconnected = false;
      statusLine.textContent = "Connecting…";
      main.replaceChildren(p("Keep the QR code open on your computer. If it expired, restart phone setup."));
      connect();
    }),
    small("If the QR code expires, restart phone setup on your computer."),
  );
}
function logo() {
  const image = el("img.logo");
  image.src = "/icon.png";
  image.alt = "";
  return image;
}
function brand(label) {
  return el("div.brand", logo(), el("strong", "mash"), small(label));
}
function cannotConnect(message) {
  clearPrivate();
  document.body.classList.remove("locked");
  statusLine.textContent = "Connection paused";
  main.replaceChildren(
    el("h1", "Connect this phone"),
    p(message),
    button("Try again", () => location.reload()),
  );
}
async function prepare(m) {
  const connection = ws;
  const paired = !!m.paired;
  enrolling = !paired && !!m.pairing;
  if (!paired && ticket) clearPrivate();
  if (!paired && !m.pairing) return waitForComputer();
  if (!ticket) {
    statusLine.textContent = "Connecting…";
    main.replaceChildren();
  }
  if (!window.crypto?.subtle)
    return cannotConnect("Open the HTTPS link from your computer in a browser that supports secure connections.");
  if (m.missing) return cannotConnect(originalBrowser);
  if (!paired && !pairInBrowser && appleMobile() && !homeScreen()) return offerHomeScreen();
  // A saved approval must keep its original browser proof. Only a new
  // registration can use a cookie when the browser cannot store a CryptoKey.
  const stored = m.browser ? null : await installation(!paired).catch(() => null);
  if (connection !== ws) return;
  if (!stored && paired && !m.browser) return cannotConnect(originalBrowser);
  if (!stored && !paired && !requestedCookie) {
    // WebKit sends Origin: null on this POST under the page's no-referrer
    // policy. Send only the site root to the same origin. Never follow a redirect.
    const response = await fetch("/phone/browser", {
      method: "POST",
      mode: "same-origin",
      referrer: "/",
      referrerPolicy: "same-origin",
      redirect: "error",
      cache: "no-store",
    });
    if (connection !== ws) return;
    if (response.status === 403)
      return cannotConnect(
        "Mash could not pair this phone. On your computer, open Phone access. If you see a code that is missing here, select Deny and start again. Otherwise, keep the QR code open and try again.",
      );
    if (!response.ok) return cannotConnect("Mash could not connect to your computer. Wait a moment and try again.");
    requestedCookie = true;
    // Verify that the browser returns the HttpOnly cookie on a new socket
    // before asking the computer for approval. Never read it in JavaScript.
    connection.close();
    connect();
    return;
  }
  if (!stored && !m.cookie)
    return cannotConnect(
      "Mash could not save this connection. Use a regular browser tab that allows cookies for this site. You can keep Lockdown Mode on.",
    );
  const key = stored || (pageKey ??= await newKey());
  if (connection !== ws) return;
  pair = key;
  send({ type: "begin", ticket: paired ? ticket : undefined });
}
async function prove(msg) {
  const connection = ws;
  const signing = pair;
  const message = msg.confirm ? `${msg.nonce}:${msg.confirm}` : msg.nonce;
  const signature = enc(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing.privateKey, new TextEncoder().encode(message)),
  );
  const key = enc(await crypto.subtle.exportKey("raw", signing.publicKey));
  if (connection === ws)
    send({
      type: "proof",
      signature,
      key,
      ...(msg.confirm ? { confirm: msg.confirm } : { browser: signing === pageKey }),
    });
}
let ws,
  ticket,
  session,
  project,
  home,
  current,
  openId,
  last = 0,
  backoff = 1,
  retry,
  serial = 0,
  signed = false,
  activeAt = 0,
  page = 0;
const pending = new Map(),
  uncertain = new Map(),
  usageCache = new Map(),
  previews = new WeakMap(),
  drafts = new Map(),
  files = new Map();
let historyRanges = [],
  partial = "",
  partialTimer,
  requestKey,
  uploading = false;
const send = (v) => ws.send(JSON.stringify(v));
const maxUploadFiles = 12,
  maxUploadMiB = 100;
function call(op, fields = {}, change = false) {
  if (!signed) return Promise.reject(Error("Offline. Wait for mash to reconnect."));
  const id = ++serial;
  const request = { op, project, ...fields };
  if (change) request.operation = crypto.randomUUID();
  const data = JSON.stringify({ id, request });
  return new Promise((resolve, reject) => {
    const prompt = op === "answer" && current?.request?.id === request.request ? current.request : null;
    // Confirmation needs a snapshot of the file names, without a second copy of the bytes.
    const summary = fields.attachments?.length
      ? { ...request, attachments: fields.attachments.map(({ name }) => ({ name })) }
      : request;
    pending.set(id, { resolve, reject, request: change ? JSON.parse(JSON.stringify(summary)) : summary, prompt });
    try {
      if (data.length <= 65536 && new TextEncoder().encode(data).length <= 65536) ws.send(data);
      else if (fields.attachments?.length) {
        if (uploading) throw Error("Wait for the upload.");
        uploading = true;
        const connection = ws;
        (async () => {
          // Leave room for heartbeats and refresh calls under the 300 frames/s limit.
          for (let i = 0, count = 0; i < data.length; ) {
            while (signed && connection === ws && connection.bufferedAmount > 512 * 1024)
              await new Promise((r) => setTimeout(r, 25));
            if (!signed || connection !== ws) throw Error("Upload cancelled.");
            // Base64 needs one byte per character. Leave room for UTF-8 and JSON escapes elsewhere.
            let end = Math.min(data.length, i + 60000);
            if (/[^A-Za-z0-9+/=]/.test(data.slice(i, end))) end = Math.min(end, i + 15000);
            // Keep both halves of a Unicode character in the same JSON frame.
            if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
            send({ type: "chunk", data: data.slice(i, end), end: end === data.length });
            i = end;
            if (i < data.length && ++count % 75 === 0)
              await new Promise((r) => setTimeout(r, 400));
          }
        })()
          .catch(() => connection.close())
          .finally(() => (uploading = false));
      } else throw Error("Message is too large. Send a shorter message.");
    } catch (e) {
      pending.delete(id);
      reject(e);
    }
  });
}
async function change(op, fields = {}) {
  // An earlier send must not close a Stop confirmation opened while it was pending.
  const source = dialog.open ? sheet.firstChild : null;
  const result = await call(op, fields, true);
  if (result.unknown || result.pending) throw Error("Result unknown. Check the history before trying again.");
  if (result.disposition === "not_sent") throw Error("This turn ended before delivery. Check history.");
  if (source && sheet.firstChild === source) dialog.close();
  schedule(["answer", "command", "panel", "steer", "stop"].includes(op) ? fields.id : undefined);
  return result;
}
function resetPartial() {
  clearTimeout(partialTimer);
  partialTimer = undefined;
  partial = "";
}
function partialBody() {
  return markdown(partial) || p(partial);
}
function showPartial() {
  const live = $("#partial");
  if (!live) return;
  const atEnd = nearEnd();
  live.replaceChildren(partialBody());
  if (atEnd) main.scrollTop = main.scrollHeight;
}
function clearPrivate() {
  cancelRefresh();
  activeAt = 0;
  signed = false;
  ticket = session = home = current = openId = project = undefined;
  alertOffer.hidden = true;
  alertOffer.replaceChildren();
  alertSettings.replaceChildren();
  drafts.clear();
  usageCache.clear();
  files.clear();
  uncertain.clear();
  historyRanges = [];
  resetPartial();
  requestKey = null;
  page++;
  waitingRemoval = null;
  sheet.removal = null;
  dialog.oncancel = null;
  dialog.close();
  sheet.replaceChildren();
  closePopup();
  main.className = "setup";
  listProject = null;
  showHidden = false;
  listPosition = 0;
  jump.hidden = true;
  document.body.classList.remove("ready");
  title.replaceChildren();
  bottom.replaceChildren();
  main.replaceChildren();
  $("#notice").hidden = true;
}
let disconnected = false,
  confirmation;
function waitForComputer(phrase) {
  clearPrivate();
  document.body.classList.remove("locked");
  statusLine.textContent = "Waiting";
  main.replaceChildren(
    brand(appleMobile() ? "Pair iPhone" : "Pair phone"),
    el(
      "section.intro",
      tile("laptop", "art"),
      el("h1", phrase ? "Do the codes match?" : "Start pairing on your computer"),
      ...(phrase
        ? [
            p("Compare this code with the one on your Mac."),
            el("div.pairCode", phrase),
            p("If they match, select Allow access on your computer. If they differ, select Deny."),
          ]
        : [p("In mash, open Preferences → Phone access. Select Add phone or Enable phone access.")]),
    ),
    small("Waiting for your Mac. Keep this page open."),
  );
}
function confirmAction({ request: req, prompt }) {
  const target = home.work.find((c) => c.id === req.id);
  const where = projectInfo(req.project)?.name || req.project;
  const scope = prompt?.scopes?.[req.value?.index];
  const choice = prompt?.choices?.[req.value?.index];
  const decision = prompt?.kind === "choose" ? prompt.actions?.[req.value?.index] : undefined;
  const action = req.control?.action || decision || req.name || req.op;
  const [name, effect] =
    {
      delete: [
        "Delete conversation",
        "This permanently deletes the conversation, logs and unshared attachment copies.",
      ],
      remove: ["Remove "+req.control?.member, "This permanently removes the member. The discussion history stays."],
      reset_session: ["Reset " + req.args?.role + " session", "The next turn will start a new provider session."],
      set_role: ["Change " + req.args?.role, "This replaces the current selection and can start a new session."],
      preferences: ["Save defaults", "New conversations can run tools without asking for permission."],
      yolo: ["Enable YOLO", "Tools can run without permission prompts in this conversation."],
      abort: ["Abort task", "This permanently stops the task."],
      accept_blockers: ["Accept with blockers", "This completes the task with unresolved blockers."],
      answer: req.value?.yolo
        ? ["Approve and enable YOLO", "Approve this tool action and allow future tools without prompts."]
        : scope === "session"
          ? ["Allow for this session", "This permission lasts until the provider session ends."]
          : scope === "persistent"
            ? ["Save permission", "This permission can apply to future sessions."]
            : ["Send decision", "Your answer goes to the running agent."],
    }[action] || [];
  if (!name) throw Error("Review this change on your computer.");
  const detail = req.control || req.args || req.settings || req.value;
  const card = el(
    "dialog.confirmation",
    el("h2", name + "?"),
    p(effect),
    small([where, target?.name, target?.task, req.id].filter(Boolean).join(" · ")),
    prompt && p(prompt.prompt || prompt.message || ""),
    ...(prompt?.lines || []).map(p),
    choice && p(choice),
    req.text && p(req.text),
    req.args?.text && p(req.args.text),
    req.args?.choice &&
      p([req.args.choice.provider, req.args.choice.model, req.args.choice.effort].filter(Boolean).join(" · ")),
    detail &&
      !choice &&
      !["reset_session", "yolo"].includes(action) &&
      el("details", el("summary", "Review details"), el("pre", JSON.stringify(detail, null, 2))),
    ...(req.attachments || []).map((f) => p(f.name)),
    small("Confirm within 30 seconds."),
    row(
      button("Cancel", () => card.close()),
      button(name, () => card.close("allow"), "danger"),
    ),
  );
  card.setAttribute("aria-label", name);
  confirmation = card;
  document.body.append(card);
  return new Promise((resolve) => {
    const timer = setTimeout(() => card.close("expired"), 30000);
    card.onclose = () => {
      clearTimeout(timer);
      card.remove();
      if (confirmation === card) confirmation = null;
      resolve(card.returnValue);
    };
    card.showModal();
  });
}
const originalBrowser =
  "Open mash in the browser or Home Screen icon you used to connect. If it still cannot open mash, remove this phone on your computer and add it again.";
async function incoming(m) {
  if (m.ping) {
    send({ type: "pong" });
    return;
  }
  if (m.ready) {
    const connection = ws;
    await prepare(m).catch(() => {
      if (connection === ws)
        cannotConnect("Mash could not prepare this browser. Check your Tailscale connection and try again.");
    });
  } else if (m.missing) cannotConnect(originalBrowser);
  else if (m.wait || m.phrase) waitForComputer(m.phrase);
  else if (m.nonce) {
    const connection = ws;
    if (!m.confirm && ticket && !m.resume) clearPrivate();
    try {
      if (m.confirm) {
        const action = pending.get(m.confirm);
        if (!action || !signed || confirmation) return;
        const result = await confirmAction(action);
        if (connection !== ws || !signed || !pending.has(m.confirm)) return;
        if (result !== "allow") {
          send({ type: "cancel", confirm: m.confirm });
          pending.delete(m.confirm);
          action.reject(Error(result === "expired" ? "Confirmation expired. Try again." : "Cancelled."));
          return;
        }
      }
      await prove(m);
    } catch {
      if (connection !== ws) return;
      if (m.confirm) {
        pending
          .get(m.confirm)
          ?.reject(Error("Mash could not confirm this action. Check the result before you try again."));
        pending.delete(m.confirm);
      } else cannotConnect("Mash could not check this browser. Reload the page and try again.");
    }
  } else if (m.ticket) {
    if (m.version !== 1) throw Error("Update the app on the Mac.");
    if (!ticket) activeAt = Date.now();
    ticket = m.ticket;
    session = m;
    usageCache.clear();
    session.firstSetup = enrolling;
    enrolling = false;
    signed = true;
    backoff = 1;
    document.body.classList.remove("locked");
    statusLine.textContent = "Connected";
    prepareAlerts(m);
    await refresh();
    for (const [operation, scope] of uncertain) {
      const r = await call("result", { operation, project: scope });
      notice(
        r.unknown || r.pending
          ? "Result unknown. Check history before sending again."
          : "The Mac processed your last action. Check the history.",
      );
      if (!r.pending) uncertain.delete(operation);
    }
  } else if (m.changed) {
    if (m.final && m.id === openId) {
      // The final notification has no text. Keep the preview until the next read.
      if (partialTimer) showPartial();
      resetPartial();
    }
    schedule(m.id, m.waiting);
  } else if (m.partial && m.id === openId) {
    const first = !partial;
    partial = (partial + m.partial).slice(-64000);
    if (first) showPartial();
    else if (!partialTimer)
      partialTimer = setTimeout(() => {
        partialTimer = undefined;
        showPartial();
      }, 75);
  } else if (m.id && pending.has(m.id)) {
    const req = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) {
      req.reject(Error(m.error));
      if (req.request.operation) schedule();
    } else req.resolve(m.result);
  }
}
function connect() {
  if (disconnected) return;
  clearTimeout(retry);
  const socket = (ws = new WebSocket("wss://" + location.host + "/phone/v1"));
  last = Date.now();
  socket.onmessage = (e) => {
    if (ws === socket) {
      last = Date.now();
      incoming(JSON.parse(e.data)).catch(notice);
    }
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    cancelRefresh();
    signed = false;
    confirmation?.close();
    page++;
    for (const { request, reject } of pending.values()) {
      if (request.operation && request.op !== "result") uncertain.set(request.operation, request.project);
      reject(Error("Connection lost. Check the result before sending again."));
    }
    pending.clear();
    if (disconnected) return;
    if (ticket && Date.now() - activeAt > 1800000) clearPrivate();
    if (ticket) document.body.classList.add("locked");
    statusLine.textContent = "Offline · " + new Date(last).toLocaleTimeString();
    document.body.classList.add("offline");
    retry = setTimeout(connect, 1000 * backoff + Math.random() * 500);
    backoff = Math.min(30, backoff * 2);
  };
  socket.onopen = () => {
    if (socket === ws) document.body.classList.remove("offline");
  };
}
setInterval(() => {
  if (ticket && Date.now() - activeAt > 1800000) {
    clearPrivate();
    ws.close();
  }
  if (Date.now() - last > 33000 && ws.readyState <= 1) ws.close();
}, 5000);
for (const type of ["pointerdown", "input", "keydown"])
  addEventListener(type, (e) => {
    if (e.isTrusted && signed && Date.now() - activeAt > 1500) {
      activeAt = Date.now();
      send({ type: "activity" });
    }
  });
document.addEventListener("visibilitychange", () => {
  document.body.classList.toggle("cover", document.hidden);
  if (!document.hidden) {
    if (ticket && Date.now() - activeAt > 1800000) {
      clearPrivate();
      ws.close();
      return;
    }
    if (disconnected) return;
    if (ws.readyState > 1) connect();
    else if (Date.now() - last > 30000) ws.close();
    else {
      schedule();
      if (signed && session.alertState === "denied") prepareAlerts(session);
    }
  }
});
navigator.serviceWorker?.addEventListener("message", () => schedule());
let refreshTimer,
  refreshDue,
  refreshScope,
  lastHome = 0,
  refreshing = false;
function cancelRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = refreshScope = undefined;
}
function schedule(id, waiting = false) {
  if (!signed || document.hidden) return;
  // The list refreshes on return. Other conversations cannot change this thread.
  if (id && openId && id !== openId) return;
  const now = Date.now();
  const due = id && !openId && !waiting ? Math.max(now + 280, lastHome + 2000) : now + 280;
  // A shared change takes priority over a pending single-conversation read.
  if (!refreshTimer || !id) refreshScope = id;
  if (refreshTimer && refreshDue <= due) return;
  clearTimeout(refreshTimer);
  refreshDue = due;
  refreshTimer = setTimeout(async () => {
    const scope = refreshScope;
    refreshTimer = refreshScope = undefined;
    if (document.hidden) return;
    if (refreshing) return schedule(scope, waiting);
    refreshing = true;
    try {
      await refresh(scope);
    } catch (error) {
      notice(error);
    } finally {
      refreshing = false;
    }
  }, due - now);
}
setInterval(() => {
  if (!document.hidden && signed) schedule();
}, 20000);
let listProject = null,
  listPosition = 0,
  showHidden = false,
  popup;
const jump = control(
  "latest",
  "Jump to latest",
  () => {
    main.scrollTop = main.scrollHeight;
    jump.hidden = true;
  },
  "jump icon",
);
jump.hidden = true;
document.body.append(jump);
main.onscroll = () => {
  jump.hidden = !openId || nearEnd();
};
function closePopup() {
  popup?.close();
  popup?.remove();
  popup = null;
}
function popupSheet(name, ...items) {
  closePopup();
  const box = el(
    "dialog.popup",
    el("div.sheet", row(el("strong", name), control("close", "Close", closePopup)), items),
  );
  box.setAttribute("aria-label", name);
  box.onclose = () => {
    box.remove();
    if (popup === box) popup = null;
  };
  popup = box;
  document.body.append(box);
  box.showModal();
}
function projectInfo(id = project) {
  return home.projects.find((p) => p.id === id);
}
function applyHome(result) {
  const previous = home;
  home = result;
  if (dialog.open && previous) {
    const revisions = new Map(previous.work.map((c) => [c.id, c.name_revision]));
    if (home.work.some((c) => c.name_revision !== revisions.get(c.id))) {
      sheet.querySelector("[data-name-search]")?.onclick();
      const heading = sheet.querySelector("[data-name-id]");
      const updated = heading && home.work.find((c) => c.id === heading.dataset.nameId);
      if (updated) heading.textContent = workTitle(updated);
    }
  }
  if (!projectInfo()) {
    if (project) {
      closePopup();
      dialog.close();
      sheet.replaceChildren();
      current = undefined;
    }
    project = home.projects[0]?.id;
  }
  if (openId && !home.work.some((c) => c.id === openId)) {
    closePopup();
    current = null;
    historyRanges = [];
    sheet.replaceChildren();
    drafts.delete(openId);
    files.delete(openId);
    openId = null;
    resetPartial();
    dialog.close();
    bottom.replaceChildren();
  }
}
async function refresh(id) {
  if (!signed) return;
  const version = ++page;
  const detailOnly = id && id === openId && current?.id === id;
  if (!detailOnly) {
    lastHome = Date.now();
    const result = await call("home");
    if (version !== page || !signed) return;
    applyHome(result);
  }
  if (openId) {
    let detail;
    try {
      detail = await call("get", { id: openId });
    } catch (error) {
      // The Mac may have removed this conversation. Check the list once.
      if (detailOnly && version === page) schedule();
      throw error;
    }
    if (version !== page || !signed) return;
    current = detail;
  }
  if (!activeAt) activeAt = Date.now();
  statusLine.textContent = "Connected";
  document.body.classList.add("ready");
  render();
}
function navigate(id, proj = project) {
  if (id) cancelRefresh();
  if (id && !openId) listPosition = main.scrollTop;
  closePopup();
  dialog.close();
  sheet.replaceChildren();
  requestKey = null;
  jump.hidden = true;
  page++;
  project = proj;
  openId = id;
  current = null;
  historyRanges = [];
  resetPartial();
  main.replaceChildren();
  bottom.replaceChildren();
  title.replaceChildren();
  if (id) return refresh();
  render();
  main.scrollTop = listPosition;
  schedule();
}
function openWork(c) {
  return navigate(c.id, c.project);
}
const hidden = (c) => projectInfo(c.project).hidden?.includes(c.id);
const favorite = (c) => projectInfo(c.project).favorites?.includes(c.id);
function stateName(c) {
  if (c.mode === "brainstorm" && !c.worker.waiting) {
    const panel = c.panel_status || c.panel;
    if (panel?.phase === "paused" && panel.working?.length) return "Pausing…";
    return panel?.reason || (c.worker.busy ? "Discussing" : "Brainstorm");
  }
  if (c.worker.waiting)
    return (
      {
        permission: "Needs approval",
        questions: "Needs an answer",
        ask: "Needs an answer",
        choose: "Needs a decision",
      }[c.worker.request_kind] || "Needs input"
    );
  if (c.worker.busy) return "Running";
  if (c.chat) return "Chat";
  return (
    { completed: "Complete", aborted: "Aborted", in_progress: "Ready", interrupted: "Interrupted" }[c.status] ||
    c.status
  );
}
function describe(c) {
  const state = stateName(c);
  const context = projectInfo(c.project).name + " · " + modeTitles[conversationMode(c)];
  return state === "Chat" ? [context] : [context, state];
}
function yoloBadge(c) {
  return c.yolo && el("b.amber", "YOLO", el("span.sr", " · automatic approval"));
}
function age(date) {
  const m = Math.floor((Date.now() - date) / 60000);
  if (m < 1) return "Now";
  if (m < 60) return m + "m";
  if (m < 1440) return Math.floor(m / 60) + "h";
  if (m < 10080) return Math.floor(m / 1440) + "d";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
// Collapse the staging path in user messages. Keep the exact reference available.
const stagedFile = /@"\.mash\/attachments\/\d{8}T\d{6}-[0-9a-f]{6}\/(?:[^"\\]|\\.)+"/g;
function fileName(ref) {
  try {
    return JSON.parse(ref.slice(1)).split("/").at(-1);
  } catch {
    return ref;
  }
}
function messageText(text) {
  const parts = [];
  let from = 0;
  for (const { 0: ref, index } of text.matchAll(stagedFile)) {
    parts.push(
      text.slice(from, index),
      el("details.sentFile", el("summary", icon("paperclip", 16), fileName(ref)), small(ref)),
    );
    from = index + ref.length;
  }
  parts.push(text.slice(from));
  return parts;
}
function renameWork(c) {
  const field = input(c.name || "");
  field.placeholder = c.task.slice(0, 120);
  field.onpaste = (event) => {
    if (/[\r\n]/.test(event.clipboardData?.getData("text") || "")) {
      event.preventDefault();
      notice("Use one line for the conversation name.");
    }
  };
  let saving = false;
  async function save(name) {
    if (saving) return;
    if (name && /[\p{Bidi_Control}\u200b\u2060\ufeff]/u.test(name))
      throw Error("Remove invisible controls from the conversation name.");
    name = name?.trim() || null;
    if (name && (Array.from(name).length > 200 || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)))
      throw Error("Use one line of up to 200 characters without control characters.");
    saving = true;
    const editor = popup;
    try {
      const result = await call("rename", { project: c.project, id: c.id, name }, true);
      if (result.unknown || result.pending) throw Error("Check the saved name before trying again.");
      if (popup === editor) closePopup();
      schedule();
    } finally {
      saving = false;
    }
  }
  field.onkeydown = (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    save(field.value).catch(notice);
  };
  popupSheet(
    "Rename conversation",
    label("Name", field),
    small("Use up to 200 characters. Leave blank to show the original title."),
    c.name && button("Use original title", () => save(null)),
    row(button("Cancel", closePopup), button("Save", () => save(field.value), "primary")),
  );
  field.focus();
}
function workTitle(c) {
  if (c.name) return c.name;
  return c.task.trim().split("\n")[0].replace(stagedFile, fileName) || "Untitled conversation";
}
function conversationMode(c) {
  return c.mode ?? (c.chat ? "chat" : "task");
}
function card(c) {
  const w = c.worker;
  const b = button("", () => openWork(c), "item");
  const mode = conversationMode(c);
  const name = w.waiting ? (w.request_kind === "permission" ? "shield" : "question") : mode;
  const status = w.waiting || w.busy || mode === "brainstorm" || c.status === "aborted" ? stateName(c) : mode === "chat" ? "Chat" : "Task";
  b.append(
    tile(name, w.waiting ? "wait" : name),
    el(
      "span.stack grow",
      el(
        "span.line",
        el(c.name ? "span.grow" : "span.grow taskPreview", (favorite(c) ? "★ " : "") + workTitle(c)),
        el("time", age(new Date(c.updated_at))),
      ),
      el(
        "small.line",
        el("span.clip", projectInfo(c.project).name),
        "·",
        el("span." + (w.waiting ? "amber" : w.busy ? "active" : ""), status),
        yoloBadge(c),
      ),
    ),
  );
  if (!home.conversation_names) return b;
  return el("div.row workRow", b, control("more", "Rename conversation", () => renameWork(c)));
}
function projects() {
  function choose(id) {
    listPosition = 0;
    listProject = id;
    showHidden = false;
    return navigate(null, id || project);
  }
  function option(id, name, count) {
    const b = button("", () => choose(id), "field");
    b.append(icon("folder"), el("span.grow", name), small(String(count)));
    if (listProject === id) b.append(icon("check"));
    return b;
  }
  modal(
    "Projects",
    option(null, "All projects", home.work.length),
    home.projects.map((pr) => option(pr.id, pr.name, home.work.filter((c) => c.project === pr.id).length)),
    button("Manage projects", manageProjects, "text"),
    button("Shared preferences", () => newWork(true), "text"),
    button("Disconnect", disconnect, "danger"),
  );
}
function manageProjects() {
  modal(
    "Manage projects",
    home.projects.map((pr) =>
      el(
        "section.card",
        el("strong", pr.name),
        row(
          button(pr.pinned ? "Unpin" : "Pin", () => manage("pin", pr.id, !pr.pinned)),
          button("Move up", () => move(pr)),
          button(
            "Remove",
            () =>
              confirmSheet(
                "Remove " + pr.name + "?",
                "This removes the project from all devices. The files and conversations stay on your computer.",
                "Remove",
                () => manage("remove", pr.id),
              ),
            "danger",
          ),
        ),
      ),
    ),
  );
}
function render() {
  if (listProject && !projectInfo(listProject)) listProject = null;
  if (openId && current) return conversation(current);
  title.replaceChildren();
  bottom.replaceChildren();
  jump.hidden = true;
  main.className = "library";
  const filter = button("", projects, "project");
  filter.append(icon("folder"), el("span.clip", projectInfo(listProject)?.name || "All projects"), icon("down", 16));
  const tools = el(
    "div.tools",
    filter,
    el("span.grow"),
    control("gauge", "Usage", usageView, "usage", true),
    control("bell", "Alerts", openAlerts),
    control("search", "Search conversations", search),
  );
  const rows = home.work
    .filter((c) => !listProject || c.project === listProject)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const waiting = rows.filter((c) => c.worker.waiting),
    saved = rows.filter((c) => !c.worker.waiting);
  const groups = new Map();
  const midnight = new Date().setHours(0, 0, 0, 0);
  const yesterday = new Date(midnight);
  yesterday.setDate(yesterday.getDate() - 1);
  for (const c of saved) {
    const date = new Date(c.updated_at);
    const group = hidden(c)
      ? "Hidden"
      : listProject && favorite(c)
        ? "Favorites"
        : date >= midnight
          ? "Today"
          : date >= yesterday
            ? "Yesterday"
            : "Earlier";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(c);
  }
  const sections = ["Favorites", "Today", "Yesterday", "Earlier", "Hidden"].flatMap((name) => {
    const group = groups.get(name);
    if (!group) return [];
    if (name === "Hidden") {
      const details = el("details", el("summary", "Hidden (" + group.length + ")"), group.map(card));
      details.open = showHidden;
      details.ontoggle = () => {
        if (details.isConnected) showHidden = details.open;
      };
      return [details];
    }
    return [el("h2.group", name), ...group.map(card)];
  });
  const start = control("plus", "New", () => newWork(), "primary new", true);
  start.disabled = !home.projects.length;
  if (!home.projects.length) {
    main.replaceChildren(
      brand("Connected"),
      el("h1", "No projects yet"),
      p("Add a project in mash on your computer. It will appear here automatically."),
      alertOffer,
      alertSettings,
      button("Disconnect", disconnect),
    );
    return;
  }
  main.replaceChildren(
    tools,
    el("div.heading", el("h1", "Conversations"), start),
    alertOffer,
    ...(waiting.length ? [el("section.attention", waiting.map(card))] : []),
    ...sections,
    ...(rows.length ? [] : [p("Tap New to start a conversation.")]),
  );
}
const manage = (name, project, enabled, id) => change("project", { name, project, enabled, id });
function move(pr) {
  const group = home.projects.filter((p) => p.added && !!p.pinned === !!pr.pinned),
    i = group.indexOf(pr);
  if (i < 1) return;
  const order = home.projects.filter((p) => p.added).map((p) => p.id),
    j = order.indexOf(pr.id);
  [order[j - 1], order[j]] = [order[j], order[j - 1]];
  return change("project", { name: "reorder", order });
}

// Usage belongs to the provider account. Share pending checks between both
// role pickers and keep a successful result for one minute.
function pickerUsage(project, provider) {
  const cached = usageCache.get(provider);
  if (cached && Date.now() < cached.expires) return cached.result;
  const entry = { expires: Infinity };
  entry.result = call("usage", { project, provider })
    .then((items) => {
      entry.expires = Date.now() + 60000;
      return items.find((item) => item.provider === provider);
    })
    .catch((error) => {
      if (usageCache.get(provider) === entry) usageCache.delete(provider);
      throw error;
    });
  usageCache.set(provider, entry);
  return entry.result;
}
function picker(chosen, proj) {
  const container = el("div"),
    controls = el("div");
  let model,
    effort,
    seq = 0,
    loading = false;
  const providers = home.providers.map((p) => [p, providerName(p)]);
  const provider = select(providers, chosen?.provider || home.providers[0], load);
  const usage = el("div");
  container.className = "picker";
  container.append(label("Provider", provider), controls, usage);
  function failed(id, box, message, retry) {
    if (id !== seq) return;
    loading = false;
    box.replaceChildren(row(small(message), button("Try again", retry, "text")));
  }
  async function load() {
    const n = ++seq;
    model = effort = null;
    const project = proj();
    const selected = provider.value;
    usage.replaceChildren(small("Checking usage…"));
    pickerUsage(project, selected)
      .then((item) => {
        if (provider.value === selected) usage.replaceChildren(...content([quota(item)]));
      })
      .catch(() => {
        if (provider.value === selected) usage.replaceChildren(small("Usage is unavailable."));
      });
    loading = true;
    controls.replaceChildren(small("Checking models…"));
    let catalog;
    try {
      catalog = await call("models", { provider: selected, project });
    } catch {
      return failed(n, controls, "Could not load models.", load);
    }
    if (n !== seq) return;
    model = select(
      [["", "Default model"], ...catalog.choices.map((m) => [m.value, m.label])],
      provider.value === chosen?.provider ? chosen.model : "",
      levels,
    );
    const box = el("div");
    controls.replaceChildren(label("Model", model), box);
    async function levels() {
      const id = ++seq;
      loading = true;
      effort = null;
      box.replaceChildren(small("Checking effort…"));
      let data;
      try {
        data = await call("efforts", { provider: selected, project, model: model.value || null });
      } catch {
        return failed(id, box, "Could not load effort levels.", levels);
      }
      if (id !== seq) return;
      effort = select(
        [["", "Default effort"], ...(data.levels || [])],
        provider.value === chosen?.provider && (chosen.model || "") === model.value ? chosen.effort : "",
      );
      box.replaceChildren(label("Effort", effort));
      loading = false;
    }
    await levels();
  }
  load().catch(notice);
  return {
    container,
    value: () => {
      if (loading) throw Error("Wait for model and effort choices.");
      if (!model || !effort) throw Error("Retry the failed selection before continuing.");
      return { provider: provider.value, model: model.value || null, effort: effort.value || null };
    },
  };
}
const projectField = (fn) =>
  select(
    home.projects.map((pr) => [pr.id, pr.name]),
    project,
    fn,
  );
function sources() {
  const fields = home.sources.map((s) => [s, input(home.defaults.search_sources.includes(s), "checkbox")]);
  const include = input(home.defaults.search_include_hidden, "checkbox");
  return {
    node: el(
      "details",
      el("summary", "Search settings"),
      fields.map(([s, f]) => label(s === "task" ? "Name and original request" : s.replaceAll("_", " "), f)),
      label("Include hidden conversations", include),
    ),
    values: () => ({ sources: fields.filter(([, f]) => f.checked).map(([s]) => s), include_hidden: include.checked }),
  };
}
function searchExcerpt({ label, text, highlights }) {
  const points = Array.from(text);
  const excerpt = el("span", label + "\n");
  let cursor = 0;
  for (const [start, end] of highlights || []) {
    excerpt.append(points.slice(cursor, start).join(""), el("mark", points.slice(start, end).join("")));
    cursor = end;
  }
  excerpt.append(points.slice(cursor).join(""));
  return excerpt;
}
function search() {
  const proj = projectField(),
    query = input(),
    options = sources(),
    results = el("div");
  let sequence = 0;
  const submit = button(
    "Search",
    async () => {
      const request = ++sequence;
      const id = proj.value;
      const items = await call("search", { project: id, query: query.value, ...options.values() });
      if (!results.isConnected || request !== sequence) return;
      results.replaceChildren(
        ...items
          .filter((item) => home.work.some((c) => c.id === item.id))
          .map((item) => {
            const c = home.work.find((c) => c.id === item.id);
            return el(
              "section.card",
              el("strong.line", icon(conversationMode(c), 18), c.name || c.task.slice(0, 70)),
              home.conversation_names && button("Rename", () => renameWork(c)),
              item.matches.map((m) =>
                button(
                  searchExcerpt(m),
                  async () => {
                    await openWork(c);
                    if (m.source === "task" && m.label === "Conversation name") return;
                    if (m.source.endsWith("_logs"))
                      return full(m.label, "log", { number: m.turn_number, role: m.source.split("_")[0] });
                    const chat = /^chat-turn-(\d+)$/.exec(m.anchor || "");
                    if (chat && ["agent_responses", "follow_ups"].includes(m.source))
                      return full(m.label, "chat", {
                        number: Number(chat[1]),
                        role: m.source === "agent_responses" ? "reply" : "message",
                      });
                    const target = [...main.querySelectorAll("article")].find((a) =>
                      a.textContent.toLowerCase().includes(query.value.toLowerCase()),
                    );
                    if (target) {
                      const group = target.closest("details");
                      if (group) group.open = true;
                      target.scrollIntoView();
                    } else modal(m.label, p(m.text), button("Read saved history", historyView));
                  },
                  "card",
                ),
              ),
            );
          }),
      );
      if (!items.length) results.append(p("No matches."));
    },
    "primary full",
  );
  submit.dataset.nameSearch = "";
  modal("Search saved work", label("Project", proj), label("Words", query), options.node, submit, results);
}
// FileReader is unavailable in some browsers. A file from the native picker
// or clipboard can still provide its bytes without a global File constructor.
async function fileData(file) {
  try {
    const data =
      typeof file.arrayBuffer === "function" ? await file.arrayBuffer() : await new Response(file).arrayBuffer();
    if (data.byteLength !== file.size) throw Error();
    const bytes = new Uint8Array(data);
    // Use small multiples of three so only the final part needs base64 padding.
    let result = "";
    for (let i = 0; i < bytes.length; i += 12288) result += btoa(String.fromCharCode(...bytes.subarray(i, i + 12288)));
    return { name: file.name, data: result };
  } catch {
    throw Error(
      "Mash could not read " +
        file.name +
        ". Nothing was sent. Remove this file to send the rest, or attach it in mash on your computer.",
    );
  }
}
// The page permits data images. Hold a preview only as long as its File lives.
function imagePreview(file) {
  if (!previews.has(file)) {
    const preview = fileData(file)
      .then(({ data }) => "data:" + file.type + ";base64," + data)
      .catch((error) => {
        previews.delete(file);
        throw error;
      });
    previews.set(file, preview);
  }
  return previews.get(file);
}
function pickedFiles(picker) {
  // Use the native form when the file list is unavailable.
  try {
    if (picker.files?.length) return Array.from(picker.files);
  } catch {
    // The browser can restrict access to the files property.
  }
  return new FormData(picker.form).getAll(picker.name).filter((f) => typeof f !== "string" && f.name);
}
function pastedFiles(data) {
  if (data?.files?.length) return Array.from(data.files);
  return Array.from(data?.items || [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter(Boolean);
}
function sizeText(size) {
  return size >= 1048576
    ? (size / 1048576).toFixed(1) + " MiB"
    : size >= 1024
      ? Math.ceil(size / 1024) + " KiB"
      : size + " B";
}
function compose(key, proj, submit, action, optional = false, agents = null) {
  const text = input(drafts.get(key) || "", "textarea");
  text.rows = 1;
  text.placeholder = "Write a message…";
  text.setAttribute("aria-label", "Message");
  const warning = small("Reloading this page clears the draft.");
  warning.className = "draftHint";
  const list = el("div.files"),
    form = el("form");
  form.hidden = true;
  form.onsubmit = () => false;
  const enabled = projectInfo(proj()).files;
  // Leave the file type unrestricted so the phone offers all native sources.
  const picker = el("input");
  picker.type = "file";
  picker.name = "attachment";
  picker.multiple = true;
  picker.onchange = () => {
    try {
      const items = pickedFiles(picker);
      if (items.length) add(items);
      else notice("The browser did not share a file. Try pasting the screenshot or attach it from the computer.");
    } catch {
      notice("Mash could not open this selection. Try pasting the screenshot or attach it from the computer.");
    } finally {
      picker.value = "";
    }
  };
  form.append(picker);
  const clip = enabled && control("paperclip", "Attach", () => picker.click(), "attach", true);
  let sending = false;
  const sendButton = button(
    "",
    async () => {
      if (sending) return;
      if (!signed) throw Error("Wait for mash to reconnect before sending.");
      const value = text.value;
      const selection = files.get(key);
      if (!value.trim() && !selection?.length && !optional) throw Error("Enter a message.");
      const target = proj(),
        attachments = [];
      sending = true;
      try {
        for (const file of selection || []) attachments.push(await fileData(file));
        if (target !== proj() || value !== text.value || selection !== files.get(key) || !text.isConnected)
          throw Error("The draft changed. Check it again.");
        await submit(value, attachments);
        if (drafts.get(key) === value && files.get(key) === selection) {
          drafts.delete(key);
          files.delete(key);
          text.value = "";
          list.replaceChildren();
        }
      } finally {
        sending = false;
      }
    },
    "primary send",
  );
  sendButton.setAttribute("aria-label", action);
  sendButton.append(el("span", action), icon("send"));
  const controls = row(clip, sendButton);
  const box = el("div.draft", text, warning, list, form, controls);
  const following = () => box.parentNode === bottom && nearEnd();
  function update(follow = following()) {
    drafts.set(key, text.value);
    const all = files.get(key) || [];
    warning.hidden = !text.value && !all.length;
    if (text.style) {
      text.style.height = "auto";
      text.style.height = text.scrollHeight + "px";
    }
    sendButton.disabled = sending || (!optional && !all.length && !text.value.trim());
    if (follow) main.scrollTop = main.scrollHeight;
  }
  function showFiles() {
    const follow = following();
    const all = files.get(key) || [];
    list.replaceChildren(
      ...all.map((file) => {
        function remove() {
          const current = files.get(key);
          const index = current?.indexOf(file) ?? -1;
          if (index < 0) return;
          files.set(
            key,
            current.filter((_, i) => i !== index),
          );
          showFiles();
        }
        const item = el("div.file");
        const view = button(
          "",
          () => {
            const image = item.querySelector("img");
            popupSheet(
              "Attachment",
              image?.cloneNode(),
              p(file.name + " · " + sizeText(file.size)),
              button(
                "Remove attachment",
                () => {
                  closePopup();
                  remove();
                },
                "danger",
              ),
            );
          },
          "fileOpen",
        );
        view.setAttribute("aria-label", "View " + file.name);
        view.append(icon("file"), el("span.stack", el("span.clip", file.name), small(sizeText(file.size))));
        const x = control("close", "Remove " + file.name, remove, "icon removeFile");
        x.append(el("span.sr", "Remove " + file.name));
        item.append(view, x);
        if (/^image\/(png|jpeg|gif|webp|avif|heic)$/i.test(file.type)) {
          // The phone accepts local data images. Keep the generic file card if decoding fails.
          imagePreview(file)
            .then((src) => {
              const image = el("img");
              image.alt = file.name;
              image.onload = () => {
                item.className = "file photo";
                view.replaceChildren(image);
              };
              image.src = src;
            })
            .catch(() => {});
        }
        return item;
      }),
    );
    list.scrollLeft = list.scrollWidth;
    update(follow);
  }
  function add(items) {
    const all = [...(files.get(key) || []), ...items];
    if (all.length > maxUploadFiles || all.reduce((n, f) => n + f.size, 0) > maxUploadMiB * 1024 * 1024)
      return notice(`Choose up to ${maxUploadFiles} files and ${maxUploadMiB} MiB total.`);
    files.set(key, all);
    showFiles();
  }
  text.oninput = (event) => {
    update();
    const caret = text.selectionStart ?? text.value.length;
    if (agents) {
      if ((!event || event.data === "@") && /(?:^|[\s([{])@$/.test(text.value.slice(0, caret)))
        browse(proj(), text, "", 0, agents, caret);
    } else if (text.value.endsWith("@") && enabled) browse(proj(), text);
  };
  text.onpaste = (e) => {
    if (!enabled) return;
    try {
      const items = pastedFiles(e.clipboardData);
      if (!items.length) return;
      e.preventDefault();
      add(items);
    } catch {
      notice("Mash could not paste this file. Use Attach to select it from Photos or Files.");
    }
  };
  showFiles();
  box.editor = text;
  box.sendButton = sendButton;
  box.update = update;
  return box;
}
function showTextFile(name, text, line, done) {
  const isMarkdown = /\.(md|markdown)$/i.test(name);
  const preview = isMarkdown && markdown(text);
  const back = button("Back to draft", done);
  const body = el("div");
  let source = !preview || line > 0;
  const toggle = button("", () => {
    source = !source;
    show();
  });
  function show() {
    dialog.scrollTop = 0;
    toggle.textContent = source ? "Preview" : "Source";
    if (!source) {
      body.replaceChildren(preview);
      return;
    }
    const lines = text.split("\n").map((t, i) => i + 1 + "  " + t);
    const code = el("pre");
    body.replaceChildren(code);
    if (line > 0 && line <= lines.length) {
      const target = el("mark", "→ " + lines[line - 1]);
      code.append(
        lines.slice(0, line - 1).join("\n"),
        line > 1 ? "\n" : "",
        target,
        "\n",
        lines.slice(line).join("\n"),
      );
      target.scrollIntoView({ block: "center" });
    } else code.textContent = lines.join("\n");
  }
  modal(
    name,
    row(back, preview && toggle),
    isMarkdown && text && !preview && small("Preview unavailable. Showing the source."),
    body,
  );
  show();
}
function browse(project, text, initial = "", line = 0, agents = null, caret = text?.value.length) {
  const previous = dialog.open ? [...sheet.childNodes] : null;
  const layout = sheet.className,
    scroll = dialog.scrollTop;
  function done() {
    if (previous) {
      sheet.className = layout;
      sheet.replaceChildren(...previous);
      dialog.scrollTop = scroll;
    } else dialog.close();
  }
  const query = input(initial),
    results = el("div");
  function insert(reference) {
    const suffix = text.value.slice(caret);
    const prefix = text.value.slice(0, caret - 1) + reference + (/^\s/.test(suffix) ? "" : " ");
    text.value = prefix + suffix;
    done();
    text.focus({ preventScroll: true });
    text.setSelectionRange(prefix.length, prefix.length);
    text.oninput();
  }
  async function find() {
    const items = await call("files", { project, query: query.value });
    if (!results.isConnected) return;
    results.replaceChildren(
      ...items.map((file) =>
        el(
          "div.card",
          p(file.name),
          row(
            text &&
              button("Insert", () => insert("@" + JSON.stringify(file.name))),
            button("Preview", async () => {
              const data = await call("preview", { project, ref: file.ref });
              if (!results.isConnected) return;
              if (data.image) {
                const image = el("img");
                image.src = data.image;
                image.alt = file.name;
                modal(file.name, button("Back to draft", done), image);
              } else showTextFile(file.name, data.text, line, done);
            }),
          ),
        ),
      ),
    );
    if (!items.length) results.append(p("No permitted files. Check the name, file type and size."));
  }
  const allowFiles = !agents || projectInfo(project).files;
  modal(
    agents ? (allowFiles ? "Agents and project files" : "Agents") : "Project files",
    agents && agents.map(({ name, choice }) =>
      button(
        row(choice.provider && avatar(choice.provider), ["@" + name, providerName(choice.provider), choice.model].filter(Boolean).join(" · ")),
        () => insert("@" + name),
      ),
    ),
    agents && allowFiles && el("h2.group", "Project files"),
    allowFiles && [label("File name", query), button("Find", find), results],
  );
  sheet.querySelector("button").onclick = done;
  if (initial) find().catch(notice);
}
function counter(title, initial, minimum = 1) {
  const count = input(initial, "number");
  count.min = String(minimum);
  count.setAttribute("aria-label", title);
  const less = control("minus", "Fewer reviews", () => step(-1));
  function step(by) {
    count.value = Math.max(minimum, (Number(count.value) || minimum) + by);
  }
  const node = el(
    "div.field counter",
    el("span.grow", title),
    less,
    count,
    control("plus", "More reviews", () => step(1)),
  );
  return {
    node,
    value: () => {
      if (!Number.isSafeInteger(+count.value) || +count.value < minimum)
        throw Error("Enter a whole number of " + minimum + " or more.");
      return +count.value;
    },
  };
}
function newWork(prefs = false) {
  const d = home.defaults,
    revision = home.revision;
  const initialMode = d.default_mode ?? (d.roles.reviewer ? "task" : "chat");
  let panel = initialMode === "brainstorm";
  const config = d.brainstorm
    ? JSON.parse(JSON.stringify(d.brainstorm))
    : {
        members: [{}, {}],
        rounds: 1,
        independent: true,
        length: "normal",
      };
  const panelYolo = input(d.brainstorm_yolo, "checkbox");
  let changedPanel = false;
  function panelRows() {
    const rows = [];
    for (const [i, m] of config.members.entries()) {
      const name = "Agent" + (i + 1);
      rows.push(
        el(
          "div.panelMember",
          agentRow(name, m, (choice) => {
            config.members[i] = choice;
            changedPanel = true;
          }),
          i > 0 && control("up", "Move " + name + " up", () => {
            config.members.splice(i - 1, 0, ...config.members.splice(i, 1));
            changedPanel = true;
            show();
          }),
          config.members.length > 2 && removeAgentButton(name, () => {
            config.members.splice(i, 1);
            changedPanel = true;
            show();
          }),
        ),
      );
    }
    const rounds = input(config.rounds, "number"),
      independent = input(config.independent ?? true, "checkbox");
    const safety = input(config.limit ?? 10, "number");
    const cap = label("Round limit", safety);
    rounds.min = 0;
    safety.min = 1;
    rounds.max = safety.max = 10000;
    safety.onchange = () => {
      changedPanel = true;
      config.limit = Number(safety.value);
      updateCount();
    };
    const count = small("");
    const updateCount = () => {
      cap.hidden = config.rounds !== 0;
      count.textContent =
        "Up to " + (config.rounds || config.limit || 10) * config.members.length + " turns before your next message.";
    };
    updateCount();
    rounds.onchange = () => {
      changedPanel = true;
      config.rounds = Number(rounds.value);
      updateCount();
    };
    independent.onchange = () => {
      changedPanel = true;
      config.independent = independent.checked;
    };
    return [
      ...rows,
      button("Add agent", () => {
        config.members.push({});
        changedPanel = true;
        show();
      }),
      el("div.panelSetting",
        label("Independent initial response", independent),
        small("When enabled, agents give their first opinions simultaneously, without seeing each other’s answers. This helps prevent groupthink. Subsequent rounds proceed normally (turn-by-turn)."),
      ),
      el("div.panelSetting",
        label("Discussion rounds", rounds),
        small("Each agent gets one turn per round to reply or pass. Enter 0 to continue until everyone passes or the round limit is reached."),
        cap,
        count,
      ),
      el("fieldset.panelSetting lengths",
        el("legend", "Agent response length per turn"),
        [
          ["brief", "Brief", "50–100 words"],
          ["normal", "Normal", "100–250 words"],
          ["detailed", "Detailed", "As much detail as needed"],
        ].map(([length, title, hint]) => {
          const radio = input(length, "radio");
          radio.name = "panel-length";
          radio.checked = (config.length ?? "normal") === length;
          radio.onchange = () => {
            changedPanel = true;
            config.length = length;
          };
          return el("label", radio, el("span", title, small(hint)));
        }),
      ),
    ];
  }
  let task = initialMode === "task",
    selected = project;
  const roles = { ...d.roles, chat: d.chat_agent ?? d.roles.implementer };
  const defaultModes = prefs && Object.keys(modeTitles).map((value) => {
    const radio = input(value, "radio");
    radio.name = "default-mode";
    radio.checked = value === initialMode;
    return radio;
  });
  const defaultModeGroup = prefs && el(
    "fieldset.defaultMode",
    el("legend", "Default conversation mode"),
    defaultModes.map((radio) => el("label", radio, icon(radio.value, 17), modeTitles[radio.value])),
  );
  const limit = counter("Review limit", d.max_reviews),
    taskYolo = input(d.yolo, "checkbox"),
    chatYolo = input(d.chat_yolo ?? d.yolo, "checkbox");
  const mode = select(["focused", "compact", "verbose"], d.task_output_mode),
    options = sources();
  const proj = projectField(() => {
    selected = proj.value;
    show();
  });
  proj.setAttribute("aria-label", "Project");
  function settings() {
    if (panel) return {mode:"brainstorm", brainstorm:config, yolo:panelYolo.checked};
    const implementer = task ? roles.implementer : roles.chat;
    if (!implementer.provider) throw Error("Select a provider for the agent.");
    if (task && !roles.reviewer?.provider) throw Error("Select a provider for the reviewer.");
    return {
      roles: { implementer, reviewer: task ? roles.reviewer : null },
      max_reviews: task ? limit.value() : d.max_reviews,
      yolo: task ? taskYolo.checked : chatYolo.checked,
    };
  }
  function preferences() {
    const values = options.values();
    const settings = {
      default_mode: defaultModes.find((radio) => radio.checked).value,
      chat_yolo: chatYolo.checked,
      yolo: taskYolo.checked,
      max_reviews: limit.value(),
      task_output_mode: mode.value,
      search_sources: values.sources,
      search_include_hidden: values.include_hidden,
    };
    if (changedPanel) settings.brainstorm=config;
    if (panelYolo.checked!==!!d.brainstorm_yolo) settings.brainstorm_yolo=panelYolo.checked;
    if (roles.implementer !== d.roles.implementer || roles.reviewer !== d.roles.reviewer) {
      if (!roles.implementer.provider || !roles.reviewer?.provider) throw Error("Select both task providers.");
      settings.roles = { implementer: roles.implementer, reviewer: roles.reviewer };
    }
    if (roles.chat !== d.chat_agent || (settings.roles && roles.chat.provider)) settings.chat_agent = roles.chat;
    return settings;
  }
  function roleRow(role) {
    const name = role === "reviewer" ? "Reviewer" : task ? "Implementer" : "Agent";
    return agentRow(name, roles[role] ?? {}, (choice) => { roles[role] = choice; });
  }
  function agentRow(name, agent, save) {
    const choose = button(
      "",
      () => {
        const choice = picker(agent, () => selected);
        popupSheet(
          panel ? name : "Choose " + name.toLowerCase(),
          choice.container,
          button(
            "Done",
            () => {
              save(choice.value());
              closePopup();
              show();
            },
            "primary full",
          ),
        );
      },
      "field agentRow",
    );
    choose.append(
      avatar(agent.provider),
      el("span.stack grow", small(name), el("b", providerName(agent.provider) || "Choose provider")),
      el("small.model", agent.model || "Default model"),
      icon("right", 17),
    );
    return choose;
  }
  function tab(mode) {
    const description = mode === "brainstorm" ? config.members.length + " agents"
      : mode === "task" ? ["1 implementer/", el("br"), "1 reviewer"] : "with 1 agent";
    const b = button(el("span.stack", icon(mode, 19), modeTitles[mode], small(description)), () => {
      panel = mode === "brainstorm";
      task = mode === "task";
      show();
    });
    b.setAttribute("aria-pressed", String(mode === (panel ? "brainstorm" : task ? "task" : "chat")));
    return b;
  }
  function show() {
    const form =
      !prefs &&
      compose(
        "new-" + selected,
        () => selected,
        async (text, attachments) => {
          const result = await change("start", { project: selected, text, settings: settings(), attachments });
          await navigate(result.id, selected);
        },
        panel ? "Start brainstorm" : task ? "Start task" : "Start chat",
        false,
        panel ? config.members.map((choice, i) => ({ name: "Agent" + (i + 1), choice })) : null,
      );
    if (form) {
      form.editor.placeholder = panel ? "Topic for everyone. Type @ for agents or files." : task ? "Describe your task…" : "Write a message…";
      form.sendButton.className = "primary full start";
      form.sendButton.replaceChildren(panel ? "Start brainstorm" : task ? "Start task" : "Start chat", icon("right"));
    }
    modal(
      prefs ? "Shared preferences" : "New conversation",
      defaultModeGroup,
      prefs && el("h2.group", "Edit defaults"),
      el("div.segment", Object.keys(modeTitles).map(tab)),
      !prefs && el("div.field projectField", icon("folder"), proj),
      form,
      el("h2.group", task || panel ? "Agents" : "Agent"),
      ...(panel ? panelRows() : [roleRow(task ? "implementer" : "chat")]),
      ...(task ? [roleRow("reviewer"), limit.node] : []),
      el(
        "details",
        el("summary", "Options"),
        label("YOLO · skip tool permission prompts", panel ? panelYolo : task ? taskYolo : chatYolo),
        prefs && label("Desktop task output", mode),
      ),
      prefs
        ? [
            options.node,
            button(
              "Save defaults",
              () => change("preferences", { revision, settings: preferences() }),
              "primary full",
            ),
          ]
        : form.sendButton,
    );
    if (!prefs) {
      sheet.className = "sheet create";
      sheet.querySelector("button").replaceChildren(icon("close", 22));
      sheet.querySelector("button").setAttribute("aria-label", "Close");
      form.update();
    }
  }
  show();
}
function disconnect() {
  disconnected = true;
  send({ type: "logout" });
  clearPrivate();
  ws.close();
  statusLine.textContent = "Disconnected";
  main.replaceChildren(
    p("This phone is still approved. Remove it on your computer to stop access."),
    button("Reconnect", () => location.reload()),
  );
}
const alertOffer = el("section.alertOffer"),
  alertSettings = el("div"),
  alertInfo = "Apple delivers alerts when mash needs you or finishes work. They contain no conversation text.",
  alertHelp = {
    tab: "For alerts, tap Share → Add to Home Screen in Safari. Turn on Open as Web App if shown. Tap Add, then open mash from its icon.",
    unavailable:
      "This browser cannot receive alerts. Open mash from the Home Screen on an iPhone or iPad with version 16.4 or later. You can still check Conversations.",
    denied: "In Settings → Notifications → mash, turn on Allow Notifications. Then reopen mash.",
    checking: "Checking alerts…",
    saving: "Updating alerts…",
    on: "Alerts are on.",
    off: "Alerts are off.",
  };
alertOffer.hidden = true;
alertSettings.role = "status";

function showAlerts(s, state, error = "", test = "") {
  if (session !== s) return;
  s.alertState = state;
  const offer = state === "prompt" && !s.alertsOff;
  const report =
    test === "accepted"
      ? "Test alert sent. Check Notification Center on this phone."
      : test === "failed"
        ? "Mash could not confirm the test alert. Check your computer’s internet connection, then turn alerts off and on to try again."
        : "";
  const enable = () => button("Enable alerts", () => setAlerts(s, true), "primary full");
  const guide = s.firstSetup && homeScreen() && !openId && !dialog.open;
  alertOffer.className = guide ? "alertOffer onboarding" : "alertOffer";
  alertOffer.hidden = !offer && !report && !guide;
  alertOffer.replaceChildren();
  if (guide) {
    const done = button(
      "Open conversations",
      () => {
        s.firstSetup = false;
        alertOffer.hidden = true;
        main.scrollTop = 0;
      },
      "primary full",
    );
    const title = offer
      ? "Get alerts on your iPhone"
      : state === "on"
        ? "You’re all set"
        : state === "denied"
          ? "Notifications are off"
          : state === "unavailable"
            ? "Alerts are unavailable"
            : alertHelp[state];
    alertOffer.append(
      brand("Connected"),
      el(
        "section.intro",
        tile(state === "on" ? "check" : "bell", "art"),
        el("h1", title),
        p(error || report || (offer ? alertInfo : alertHelp[state])),
        offer && el("div.notification", logo(), el("strong", "Mash needs input"), small("Example")),
      ),
      el(
        "div",
        offer
          ? [enable(), button("No thanks", () => setAlerts(s, false), "text")]
          : !["checking", "saving"].includes(state) && done,
        small("Use the bell in Conversations to change alerts."),
      ),
    );
  } else if (report) {
    const status = p(report);
    status.role = "status";
    alertOffer.append(status);
    if (test === "accepted") {
      setTimeout(() => {
        if (alertOffer.firstChild === status) alertOffer.hidden = true;
      }, 12000);
    } else {
      alertOffer.append(button("Dismiss", () => (alertOffer.hidden = true)));
    }
  } else if (offer) {
    alertOffer.append(small(alertInfo));
    if (error) alertOffer.append(p(error));
    alertOffer.append(
      row(
        enable(),
        button("No thanks", () => setAlerts(s, false)),
      ),
    );
  }
  const busy = state === "saving" || state === "checking";
  alertSettings.replaceChildren(
    ...content([
      alertHelp[state] && p(alertHelp[state]),
      report ? p(report) : null,
      error ? p(error) : null,
      ["prompt", "off", "on"].includes(state) && small(alertInfo),
      (state === "prompt" || state === "off") && enable(),
      !busy && s.alerts && button("Disable alerts", () => setAlerts(s, false)),
    ]),
  );
}

function alertOptions(s) {
  return { userVisibleOnly: true, applicationServerKey: dec(s.vapid) };
}
async function alertPermission(s) {
  return window.Notification?.permission ?? (await s.manager.permissionState?.(alertOptions(s))) ?? "prompt";
}
async function workerPush() {
  await navigator.serviceWorker.register("/sw.js");
  return (await navigator.serviceWorker.ready).pushManager;
}
async function prepareAlerts(s) {
  if (s.alertState === "saving" || s.alertState === "checking") return;
  showAlerts(s, "checking");
  let timer;
  try {
    if (!appleMobile()) return showAlerts(s, "unavailable");
    if (!homeScreen()) return showAlerts(s, "tab");
    // Prepare the older WebKit path before the user taps Enable. New WebKit
    // can receive declarative push even when service workers are unavailable.
    s.manager =
      window.pushManager ??
      (navigator.serviceWorker &&
        (await Promise.race([workerPush(), new Promise((resolve) => (timer = setTimeout(resolve, 10000)))])));
    if (!s.manager?.subscribe) return showAlerts(s, "unavailable");
    const permission = await alertPermission(s);
    if (session !== s || !signed) return;
    if (permission === "denied") return showAlerts(s, "denied");
    if (s.alertsOff) return showAlerts(s, "off");
    if (permission === "granted") return await setAlerts(s, true, true);
    showAlerts(s, "prompt");
  } catch {
    showAlerts(s, "unavailable");
  } finally {
    clearTimeout(timer);
  }
}
async function setAlerts(s, enable, automatic = false) {
  if (session !== s || !signed || s.alertState === "saving") return;
  const previous = s.alertState;
  showAlerts(s, "saving");
  let sub = null;
  try {
    if (enable) {
      // A first subscription must start directly in the tap handler.
      if (automatic) {
        sub = await s.manager.getSubscription();
        // Removing the last approved phone can rotate the Mac's push key.
        const key = sub?.options?.applicationServerKey;
        if (key && enc(key) !== s.vapid) {
          if (session !== s || !signed) return;
          await sub.unsubscribe();
          sub = null;
        }
      }
      if (session !== s || !signed) return;
      sub ??= await s.manager.subscribe(alertOptions(s));
      if (new URL(sub.endpoint).origin !== "https://web.push.apple.com") return showAlerts(s, "unavailable");
    }
    if (session !== s || !signed) return;
    const id = ++serial;
    const result = await new Promise((resolve, reject) => {
      pending.set(id, { request: {}, resolve, reject });
      try {
        send({ type: "alerts", id, subscription: sub, automatic });
      } catch (e) {
        pending.delete(id);
        reject(e);
      }
    });
    if (session !== s) return;
    s.alerts = enable;
    s.alertsOff = !enable;
    if (!enable && s.manager) {
      // The Mac has already stopped delivery, even if iOS removed the subscription.
      try {
        await (await s.manager.getSubscription())?.unsubscribe();
      } catch {}
    }
    const disabled = ["denied", "unavailable", "tab"].includes(previous) ? previous : "off";
    showAlerts(s, enable ? "on" : disabled, "", result?.test);
  } catch {
    if (enable && (await alertPermission(s).catch(() => null)) === "denied") return showAlerts(s, "denied");
    showAlerts(s, automatic ? "prompt" : previous, "Could not update alerts. Check your connection and try again.");
  }
}
function quota(item) {
  if (!item?.windows?.length) return small("Usage is unavailable.");
  return item.windows.map((w) => {
    const meter = el("progress");
    meter.max = 100;
    meter.value = w.used_percent;
    meter.setAttribute("aria-label", w.label);
    return el(
      "div.quota",
      el("div.line", el("b.grow", w.label), small(Math.round(w.used_percent) + "% used")),
      meter,
      small(
        w.resets_at
          ? "Resets " +
              new Date(w.resets_at * 1000).toLocaleString(undefined, {
                weekday: "short",
                hour: "numeric",
                minute: "2-digit",
              })
          : w.resets_text || "",
      ),
    );
  });
}
async function usageView() {
  const body = el("div", small("Checking providers…"));
  modal("Provider usage", body);
  const [availability, usage] = await Promise.all([call("probe"), call("usage")]);
  body.replaceChildren(
    ...availability.map((a) => {
      const item = usage.find((u) => u.provider === a.provider);
      return el(
        "section.provider",
        row(avatar(a.provider), el("strong.grow", providerName(a.provider)), small(item?.plan || "")),
        !a.available && p("Check sign-in on the Mac."),
        quota(item),
      );
    }),
  );
}
function openAlerts() {
  modal("Alerts", alertSettings);
}
function cmd(c, name, args = {}, attachments = []) {
  return change("command", { id: c.id, name, args, revision: c.revision, attachments });
}
function roleForm(c, name, role) {
  const choice = picker(c.roles[role] || c.suspended_reviewer || home.defaults.roles[role], () => c.project);
  if (name === "set_role") {
    modal(
      "Change " + role,
      choice.container,
      button("Apply", () => cmd(c, name, { choice: choice.value(), role }), "primary full"),
    );
    return;
  }
  const resume = name === "reinstate_review",
    title = resume ? "Resume reviews" : "Add reviewer";
  const reviews = counter(resume ? "Additional reviews" : "Review limit", home.defaults.max_reviews);
  const last = c.transitions?.at(-1);
  const required = resume && last?.previous_status === "completed" && last.after_chat_turn === c.chat_turn_count;
  const form = compose(
    "review-" + c.id,
    () => c.project,
    (text, attachments) => cmd(c, name, { choice: choice.value(), reviews: reviews.value(), text }, attachments),
    title,
    !required,
  );
  form.editor.placeholder = required ? "What should change?" : "What needs review?";
  form.sendButton.className = "primary full";
  form.sendButton.textContent = title;
  modal(
    title,
    p("This chat will become a task. The implementer will prepare the work for review."),
    choice.container,
    reviews.node,
    el("h2.group", required ? "Instructions" : "Instructions (optional)"),
    form,
    form.sendButton,
  );
  form.update();
}
function reviewerAction(c) {
  if (c.worker.busy || c.in_use || c.status === "aborted") return null;
  if (c.chat)
    return control(
      "add",
      c.has_task_to_chat ? "Resume reviews" : "Add reviewer",
      () => roleForm(c, c.has_task_to_chat ? "reinstate_review" : "add_reviewer", "reviewer"),
      "reviewAction",
      true,
    );
  return control(
    "remove",
    "Remove reviewer",
    () =>
      confirmSheet(
        "Remove reviewer?",
        "Mash will pause reviews and keep this conversation. You can chat with the implementer and resume reviews later.",
        "Remove",
        () => cmd(c, "enter_chat", { text: "" }),
      ),
    "reviewAction",
    true,
  );
}
// Display numbers span both modes. Requests and filenames use the saved IDs.
function turnPosition(c, number, chat = false) {
  return c?.turn_numbers?.[chat ? "chat" : "task"]?.[number] ?? number;
}
function turnLabel(c, number, chat = false) {
  return (chat ? "Chat " : "Turn ") + turnPosition(c, number, chat);
}
function actions(c) {
  if (c.panel) return panelMenu(c);
  // A mode change by itself does not start a new turn.
  const lastChat = turnPosition(c, c.chat_turn_count, true) > turnPosition(c, c.turn_number);
  const latest = lastChat ? turnLabel(c, c.chat_turn_count, true) : turnLabel(c, c.turn_number);
  const pr = projectInfo(),
    idle = !c.worker.busy && c.incomplete;
  const controls = [];
  if (idle) {
    for (const role of c.chat ? ["implementer"] : ["implementer", "reviewer"]) {
      controls.push(button("Change " + role, () => roleForm(c, "set_role", role)));
      if (c.has_saved_session[role]) controls.push(button("Reset " + role, () => cmd(c, "reset_session", { role })));
    }
    if (!c.chat)
      controls.push(
        button("Review limit", () => {
          const minimum = c.max_reviews + 1;
          const limit = counter("New limit", minimum, minimum);
          modal(
            "Increase review limit",
            small("Current limit · " + c.max_reviews),
            limit.node,
            button("Apply", () => cmd(c, "max_reviews", { value: limit.value() }), "primary full"),
          );
        }),
        button("Note to both roles", () => {
          const form = compose(
            "note-" + c.id,
            () => c.project,
            (text, attachments) => cmd(c, "clarify", { text }, attachments),
            "Send note",
          );
          form.sendButton.className = "primary full";
          form.sendButton.textContent = "Send note";
          modal("Note to both roles", form, form.sendButton);
          form.update();
          form.editor.focus();
        }),
      );
    controls.push(button(c.yolo ? "Turn off YOLO" : "Enable YOLO", () => cmd(c, "yolo", { enabled: !c.yolo })));
    if (!c.chat) controls.push(button("Abort task", () => cmd(c, "abort"), "danger"));
  }
  const roles = c.chat ? ["implementer"] : ["implementer", "reviewer"];
  const heading = el("h2", workTitle(c));
  heading.dataset.nameId = c.id;
  modal(
    "Conversation details",
    heading,
    home.conversation_names && button("Rename", () => renameWork(current?.id === c.id ? current : c)),
    small(describe(c).join(" · ") + " · Focused"),
    small(c.chat ? latest : latest + " · Reviews " + c.review_count + "/" + c.max_reviews),
    c.yolo && p("YOLO · automatic approval"),
    roles.map((role) => {
      const a = c.roles[role];
      return el(
        "div.field",
        avatar(a.provider),
        el("span.stack grow", small(c.chat ? "Agent" : role), el("strong", providerName(a.provider))),
        small(a.model || "Default model"),
      );
    }),
    reviewerAction(c),
    control("gauge", "Provider usage", usageView, "field", true),
    button(
      "First loaded message",
      () => {
        dialog.close();
        main.scrollTop = 0;
      },
      "field",
    ),
    button(
      "Latest message",
      () => {
        dialog.close();
        main.scrollTop = main.scrollHeight;
      },
      "field",
    ),
    button("Saved history", historyView),
    pr.files && button("Files", () => browse(project)),
    pr.added && button(hidden(c) ? "Show" : "Hide", () => manage("hide", project, !hidden(c), c.id)),
    pr.added && button(favorite(c) ? "Unfavorite" : "Favorite", () => manage("favorite", project, !favorite(c), c.id)),
    ...controls,
    !c.worker.busy &&
      button("Delete conversation", () => change("delete", { id: c.id, revision: c.revision }), "danger"),
  );
}
async function full(name, op, args, { findings = false, agent = false } = {}) {
  const id = openId;
  let offset = 0,
    text = "";
  do {
    const data = await call(op, { id, ...args, offset });
    if (openId !== id) return;
    text += data.text;
    offset = data.next;
  } while (offset != null);
  if (findings) text = text.split(/^## Closed findings/m)[0];
  const formatted = (op === "log" || (op === "chat" && args.role === "reply") || agent) && markdown(text);
  modal(name, button("History", historyView), formatted || p(text || "Empty record."));
}
function historyView() {
  const c = current;
  const turns = [];
  for (const { turn_number: number, role } of c.accepted_turns) {
    const name = turnLabel(c, number) + " · " + role;
    const fields = { number, role };
    turns.push({
      position: turnPosition(c, number),
      node: row(
        button(name, () => full(name, "log", fields)),
        role === "reviewer" && button("Findings", () => full(name, "log", fields, { findings: true })),
      ),
    });
  }
  for (let number = 1; number <= c.chat_turn_count; number++) {
    const name = turnLabel(c, number, true);
    turns.push({
      position: turnPosition(c, number, true),
      node: row(...["message", "reply"].map((role) =>
        button(name + " · " + role, () => full(name, "chat", { number, role })),
      )),
    });
  }
  modal(
    "Saved history",
    p(c.task),
    ...turns.sort((a, b) => b.position - a.position).map((turn) => turn.node),
    ...c.reopenings.map((r) => p("Follow-up · " + r.text)),
    ...c.transitions.map((t) => p(t.kind + " " + (t.text || ""))),
    ...c.notes.map((t) => p(t.role + " · " + t.text)),
    ...c.questions.map((t) => p(t.questions.map((q) => q.text || q.question).join("\n") + "\n" + t.answers.join("\n"))),
  );
}

function requestForm(c, r) {
  if (r.mac) return p("Review this large request on the Mac.");
  const permission = r.kind === "permission";
  const provider = c.panel ? panelName(c.panel, r.role) : providerName(r.provider || c.roles[c.current_role]?.provider) || "Mash";
  const heading = permission
    ? "Allow this action?"
    : r.kind === "choose"
      ? "Choose an option"
      : provider + " has a question";
  const wrap = el(
    "section.request",
    el("h2.line", icon(permission ? "shield" : "question"), heading),
    (r.prompt || r.message) && p(r.prompt || r.message),
  );
  let submitted = false;
  async function answer(value) {
    if (submitted) return;
    submitted = true;
    try {
      await change("answer", { id: c.id, token: c.worker.command_token, request: r.id, value });
      if (wrap.isConnected) wrap.replaceChildren(small("Answer sent. Waiting for the Mac…"));
    } catch (error) {
      submitted = false;
      throw error;
    }
  }
  if (r.kind === "ask") {
    const field = input("", "textarea");
    wrap.append(
      label("Answer", field),
      button("Send answer", () => answer({ text: field.value }), "primary"),
    );
  }
  if (r.kind === "questions") {
    const get = r.items.map((item) => {
      const raw = item.value || "";
      const [head, other] = raw.split(/,\s*\/other /);
      const numeric =
        item.options.length &&
        /^\d+(,\d+)*$/.test(head) &&
        head.split(",").every((x) => +x > 0 && +x <= item.options.length);
      const choices = item.options.map((opt, i) => {
        const field = input("", item.multi ? "checkbox" : "radio");
        field.checked = !!numeric && head.split(",").includes(String(i + 1));
        return field;
      });
      const name = crypto.randomUUID();
      choices.forEach((f) => (f.name = name));
      const text = input(numeric ? other || "" : raw.replace(/^\/other /, ""), "textarea");
      choices.forEach(
        (f) =>
          (f.onchange = () => {
            if (!item.multi || !item.other_adds) text.value = "";
          }),
      );
      text.oninput = () => {
        if ((!item.multi || !item.other_adds) && text.value) choices.forEach((f) => (f.checked = false));
      };
      text.rows = 1;
      text.placeholder = choices.length ? "Other…" : "Your answer…";
      text.setAttribute("aria-label", item.header || item.text);
      const box = el(
        "fieldset",
        el("legend", item.header || item.text),
        item.header && p(item.text),
        item.error && el("p.notice", item.error),
        choices.length > 0 && small(item.multi ? "Select all that apply." : "Select one answer."),
        choices.map((f, i) => el("label.choice", f, el("span", item.options[i]))),
        (!choices.length || item.other || !r.form) && text,
      );
      wrap.append(box);
      return () => {
        const selected = choices
          .map((f, i) => (f.checked ? i + 1 : null))
          .filter(Boolean)
          .join(",");
        const value = text.value.trim();
        if (!value) return selected;
        if (r.form && item.other && choices.length)
          return (item.multi && item.other_adds && selected ? selected + ", " : "") + "/other " + value;
        return value;
      };
    });
    wrap.append(
      button(
        r.items.length === 1 ? "Send answer" : "Send answers",
        () => answer({ answers: get.map((fn) => fn()) }),
        "primary full",
      ),
    );
    if (r.form)
      wrap.append(
        row(
          ...["decline", "cancel"].map((action) =>
            button(action === "decline" ? "Decline" : "Cancel", () => answer({ action }), "quiet"),
          ),
        ),
      );
  }
  if (r.kind === "choose" || permission) {
    if (r.lines?.length) wrap.append(el("pre", r.lines.join("\n")));
    const primary = [],
      extra = [];
    r.choices.forEach((choice, index) => {
      const scope = r.scopes?.[index];
      if (!permission) {
        wrap.append(button(choice, () => answer({ index }), "choice"));
      } else if (scope === "deny" || scope === "once") {
        const b = button(choice, () => answer({ index }), scope === "once" ? "primary" : "secondary");
        if (scope === "deny") primary.unshift(b);
        else primary.push(b);
      } else if (scope === "session" || scope === "persistent")
        extra.push(button(choice + " · " + scope, () => answer({ index }), "secondary"));
      else extra.push(p(choice + " · Review on Mac"));
    });
    if (permission && r.scopes?.includes("once"))
      extra.push(button("Approve and enable YOLO", () => answer({ yolo: true }), "danger"));
    if (primary.length) wrap.append(el("div.split", primary));
    if (extra.length) wrap.append(el("details", el("summary", "More options"), extra));
    if (r.cancel) wrap.append(button("Cancel", () => answer({ index: null })));
  }
  return wrap;
}
// Allow for fractional scroll positions without moving a reader back to the end.
const nearEnd = () => main.scrollHeight - main.scrollTop - main.clientHeight < 2;
// Use journal markers for placement. A terminal run or a worker exit after
// acceptance can leave a saved log without a marker. Insert it at the next
// task boundary. Leave earlier pages out until the user opens them.
function withTurnLogs(events, accepted = [], hasEarlier, completedTurn = Infinity) {
  const result = [];
  // Completion can precede the log marker. The final turn ends on this page
  // even if its start is on an earlier page.
  let first = hasEarlier ? completedTurn : 0;
  let index = 0;
  function includeThrough(number) {
    while (index < accepted.length && accepted[index].turn_number <= number) {
      const turn = accepted[index++];
      if (turn.turn_number >= first) result.push({ type: "log", number: turn.turn_number, role: turn.role });
    }
  }
  for (const event of events) {
    if (event.type === "log" || (event.type === "turn" && !event.chat)) {
      first = Math.min(first, event.number);
      includeThrough(event.type === "log" ? event.number : event.number - 1);
    } else if (event.after_turn_number != null) includeThrough(event.after_turn_number);
    if (event.type !== "log") result.push(event);
  }
  includeThrough(Infinity);
  return result;
}
// A provider can finish several text blocks in one turn. Keep the latest
// block for each role visible. A new turn always starts a separate reply.
function timelineGroups(events) {
  const latest = new Set();
  const progress = new Set();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (["turn", "log", "message", "reopen", "mode_change", "instructions", "history_gap"].includes(e.type)) latest.clear();
    if (e.type !== "stream" || e.kind !== "Agent") continue;
    if (latest.has(e.role)) progress.add(e);
    latest.add(e.role);
  }
  const groups = [];
  for (const [i, e] of events.entries()) {
    // Adding a reviewer to a chat saves the user's instructions as a note.
    const userText = events[i - 1]?.type === "note" && events[i - 1].text === "Review instructions:";
    const fold =
      progress.has(e) ||
      ["turn", "activity", "request_closed"].includes(e.type) ||
      (e.type === "stream" && e.kind === "Tool output") ||
      (e.type === "note" &&
        !userText &&
        // Match the desktop's isPlumbingNote rule for the routine YOLO reminder.
        (/^\s*Warning: (?:YOLO|Yolo) approves/.test(e.text) ||
          !/^\s*(warning|error|failed|cannot|large entry)\b/i.test(e.text)));
    if (!fold) groups.push({ event: e });
    else if (groups.at(-1)?.activity) groups.at(-1).activity.push(e);
    else groups.push({ activity: [e] });
  }
  return groups;
}
const steerLabels = {
  queued: "Queued",
  applied: "Delivered mid-turn",
  not_sent: "Not delivered",
  unknown: "Delivery unknown",
};

// Earlier pages can still contain a queued message when the live page
// receives its confirmation or the message moves to the next chat turn.
function withDelivery(events) {
  const messages = new Map();
  const bySeq = new Map(events.map((e) => [e.seq, e]));
  for (const e of bySeq.values()) {
    const message = messages.get(e.steer_id);
    if (e.type === "steer_status") {
      if (message && message.number === e.number) {
        if (e.status === "promoted") bySeq.delete(message.seq);
        else bySeq.set(message.seq, { ...message, status: e.status });
      } else if (e.status === "unknown" || e.status === "not_sent") {
        continue; // Keep an error visible if the message is on an unopened page.
      }
      bySeq.delete(e.seq);
    } else if (e.steer_id && (e.type === "steer" || e.type === "message")) {
      if (message) bySeq.delete(message.seq);
      messages.set(e.steer_id, e);
    }
  }
  return Array.from(bySeq.values());
}
function timeline(events) {
  // Reuse the current page's formatted replies on frequent worker updates.
  // Navigation and session cleanup discard these nodes with the rest of main.
  const rendered = new Map([...main.querySelectorAll(".markdown")].map((node) => [node.sourceText, node]));
  let turn;
  const renderEntry = (event) => {
    if (event.type === "turn") turn = event;
    return entry(event, rendered, turn);
  };
  // When a page is prepended, a group can gain a new first event.
  const expanded = new Set(
    [...main.querySelectorAll("details.activity[open]")].flatMap((group) => group.dataset.seqs.split(",")),
  );
  return timelineGroups(events).map(({ event, activity }) => {
    if (event) return renderEntry(event);
    // A turn marker supplies the author for the next reply. It is not a tool action.
    if (activity.length === 1 && activity[0].type === "turn") {
      turn = activity[0];
      return null;
    }
    const group = el(
      "details.activity",
      el("summary", icon("terminal", 16), "Activity (" + activity.length + ")", icon("right", 14)),
      activity.map(renderEntry),
    );
    const seqs = activity.map((e) => String(e.seq));
    group.dataset.seqs = seqs.join(",");
    group.open = seqs.some((seq) => expanded.has(seq));
    return group;
  });
}
function replyHeader(provider, name, role, date) {
  return el(
    "div.by",
    avatar(provider),
    el("b", name),
    role && small(role),
    date && Number.isFinite(date.getTime()) &&
      el("time", date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })),
  );
}
function entry(e, rendered, turn) {
  if (e.type === "history_gap") return historyButton(e.range, true);
  if (e.type === "log") {
    const kind = e.role === "reviewer" ? "review" : "implementation";
    const name = "turn-" + String(e.number).padStart(3, "0") + "-" + kind + "-log.md";
    return button([icon("file", 16), name], () => full(name, "log", { number: e.number, role: e.role }), "turnLog");
  }
  const agent = e.type === "stream" && e.kind === "Agent";
  const mine = ["message", "instructions", "steer", "answered", "reopen"].includes(e.type);
  const name =
    e.type === "turn"
      ? turnLabel(current, e.number, e.chat) + " · " + e.role
      : e.type === "stream"
        ? e.role
        : e.type === "steer_status"
          ? "Message"
          : e.type.replaceAll("_", " ");
  const body = agent && (rendered.get(e.text) || markdown(e.text));
  if (body) {
    rendered.delete(e.text);
    body.sourceText = e.text;
  }
  let label = small(name);
  if (agent) {
    const provider = e.provider || (turn?.role === e.role && turn.provider) || current?.roles?.[e.role]?.provider;
    if (provider)
      label = replyHeader(
        provider,
        providerName(provider),
        !(turn?.chat ?? current?.chat) && e.role,
        e.seq > 1e15 && new Date(e.seq / 1000),
      );
  }
  const node = el(
    mine ? "article.mine" : agent ? "article.reply" : "article.event",
    !mine && label,
    mine && e.text
      ? messageText(e.text)
      : body ||
          e.text ||
          (e.type === "steer_status" && steerLabels[e.status]) ||
          e.status ||
          (e.type === "mode_change" ? (e.kind === "task_to_chat" ? "Reviews paused" : "Reviews resumed") : ""),
  );
  if (e.type === "steer" && steerLabels[e.status]) node.append(small(steerLabels[e.status]));
  if (e.ref) node.append(button("Read full text", () => full(name, "tool", { ref: e.ref }, { agent })));
  if (projectInfo().files)
    for (const match of (e.text || "").matchAll(/(?:^|\s)@?([\w./-]+\.\w+):(\d+)/g)) {
      const [, file, line] = match;
      node.append(button(file + ":" + line, () => browse(project, null, file, +line)));
    }
  return node;
}
function stopButton(c) {
  const panel = c.panel;
  if (panel ? panel.phase === "idle" : !c.worker.busy) return null;
  const token = c.worker.command_token;
  return button(
    "Stop",
    () => panel
      ? confirmSheet("Stop this discussion?", "Stop all agents and cancel the remaining turns. Completed replies stay visible.", "Stop", () =>
          panelSend(c, "stop_discussion"),
        )
      : confirmSheet("Stop this turn?", "This interrupts the current turn. File changes will remain.", "Stop", () =>
          change("stop", { id: c.id, token }),
        ),
    "stop",
  );
}
function editorBar(c, title, minimize) {
  return el(
    "div.line",
    el("b.grow", title),
    stopButton(c),
    control("down", "Minimize reply", minimize),
  );
}
function composeReply(c, tail) {
  const follow = nearEnd();
  const w = c.worker,
    reopen = c.status === "completed";
  const role = select(["implementer", "reviewer"], c.next_role);
  const limit = counter("Additional reviews", home.defaults.max_reviews);
  const action = w.busy ? "Send instructions" : reopen ? "Continue task" : c.chat ? "Reply" : "Run role";
  const form = compose(
    c.id,
    () => c.project,
    async (text, attachments) => {
      if (w.busy) await change("steer", { id: c.id, target: w.steer_target, text, attachments });
      else if (reopen) await cmd(c, "reopen", { reviews: limit.value(), text }, attachments);
      else if (c.chat) await cmd(c, "message", { text }, attachments);
      else await cmd(c, "run", { role: role.value, text }, attachments);
      if (form.isConnected) {
        requestKey = null;
        bottom.replaceChildren();
        tail.hidden = false;
        tail.replaceChildren(el("div.line", small(w.busy ? "Queued" : "Waiting for the Mac…"), stopButton(c)));
      }
    },
    "Send",
    !c.chat && !reopen && !w.busy,
  );
  const minimize = () => {
    const end = nearEnd();
    bottom.replaceChildren();
    tail.replaceChildren(nextAction(c, tail));
    tail.hidden = false;
    if (end) main.scrollTop = main.scrollHeight;
  };
  const agent = providerName(c.roles.implementer.provider);
  form.editor.placeholder = reopen ? "What should change?" : w.busy ? "Send instructions…" : "Message " + agent + "…";
  tail.hidden = true;
  tail.replaceChildren();
  bottom.replaceChildren(editorBar(c, c.chat && !w.busy ? "Reply to " + agent : action, minimize), form);
  if (reopen) bottom.append(limit.node);
  else if (!c.chat && !w.busy) bottom.append(label("Run role", role));
  form.update(follow);
  form.editor.focus({ preventScroll: true });
}
function nextAction(c, tail) {
  const w = c.worker;
  if (c.in_use) return p("In use in Terminal or another app. Close it there before continuing.");
  if (c.status === "aborted") return p("Aborted");
  const section = el("section");
  if (w.busy) {
    const name = providerName(c.request?.provider || c.roles[c.current_role]?.provider) || "Mash";
    const status = el("p.working", name + (c.request ? " is waiting…" : " is working…"));
    section.append(el("div.line turnStatus", status, stopButton(c)));
  }
  if (c.request) section.append(requestForm(c, c.request));
  else if (!w.busy || w.can_steer) {
    const draft = drafts.get(c.id) || files.get(c.id)?.length;
    const label = draft ? "Edit draft" : w.busy ? "Send instructions" : c.chat ? "Reply" : "Continue task";
    const reply = control("reply", label, () => composeReply(c, tail), "follow", true);
    section.append(el("div.followRow", reviewerAction(c), reply));
  }
  return section;
}
function panelSend(c, action, args = {}, attachments = []) {
  return change("panel", {
    id: c.id,
    revision: c.revision,
    attachments,
    control: { action, run: c.panel.run, revision: c.panel.revision, ...args },
  });
}
function panelModel(panel, name, turnModel) {
  const member = panel.members[name];
  return member?.choice.model || turnModel || member?.resolved_model;
}
function panelName(panel, name, turnModel) {
  const choice = panel.members[name]?.choice;
  if (!choice?.provider) return name === "User" ? "You" : name;
  return [name, providerName(choice.provider), panelModel(panel, name, turnModel)].filter(Boolean).join(" · ");
}
function panelAvatar(panel, name) {
  const provider = panel.members[name]?.choice?.provider;
  return provider && avatar(provider);
}
function agentLabel(panel, name, turnModel) {
  return name + " · " + (panelModel(panel, name, turnModel) || "Default");
}
function removeAgentButton(name, onRemove) {
  return control("close", "Remove " + name, onRemove, "icon danger");
}
function panelMenu(c) {
  const panel = c.panel,
    rows = [button("Rename", () => renameWork(c))];
  if (panel.phase === "running") rows.push(button("Pause", () => panelSend(c, "pause")));
  for (const [member, m] of Object.entries(panel.members)) {
    if (m.status === "removed") continue;
    const name = panelName(panel, member);
    rows.push(
      el(
        "div.panelMember",
        el("h2.panelName", panelAvatar(panel, member),
          el("span", agentLabel(panel, member), m.status !== "included" && small(" · Inactive"))),
        !panel.preview && removeAgentButton(name, () => panelSend(c, "preview", { member })),
      ),
    );
    const turn = panel.turns.find(t => t.name === member && ["working", "waiting", "queued"].includes(t.state));
    if (turn) rows.push(button("Stop this turn", () => panelSend(c, "stop", { member, attempt: turn.attempt })));
  }
  if (!c.worker.busy)
    rows.push(button(c.yolo ? "Turn off YOLO" : "Enable YOLO", () => panelSend(c, "yolo", { enabled: !c.yolo })));
  if (!c.worker.busy)
    rows.push(button("Delete conversation", () => change("delete", { id: c.id, revision: c.revision }), "danger"));
  modal("Brainstorm", ...rows);
}
let waitingRemoval;
function panelRemoval(c, actions) {
  const panel = c.panel;
  if (!panel.preview) {
    if (dialog.open && sheet.removal) dialog.close();
    return;
  }
  const { member, id: preview, lost, messages, held } = panel.preview;
  const active = panel.turns.find((t) => t.name === member && ["working", "queued", "waiting"].includes(t.state));
  const last = panel.members[member].status === "included" &&
    Object.values(panel.members).filter((m) => m.status === "included").length === 1;
  const key = JSON.stringify([c.id, c.revision, panel.revision, preview]);
  function show() {
    waitingRemoval = null;
    const cancel = button("Cancel", () => panelSend(c, "cancel", { member, preview }), "secondary");
    showSheet("Remove " + member + "?", [
      el("h2.panelName", panelAvatar(panel, member), panelName(panel, member)),
      p("Removal is permanent for this brainstorm. Earlier replies, questions and answers stay in the discussion."),
      lost > 0 && p("Pending turns to cancel: " + lost),
      messages?.length > 0 && p("Affected messages: " + messages.map((n) => "#" + n).join(", ")),
      held && p("The completed opening reply will stay in the discussion."),
      last && p("This is the last active agent. The discussion will become read-only."),
      active && p("Wait for this turn to finish or stop it before you confirm removal. Stopping the turn pauses the discussion."),
      el("div.split", cancel, active ? [
        button("Wait for turn", () => {
          waitingRemoval = preview;
          dialog.close();
          panelThread(c);
        }),
        button("Stop this turn", () => panelSend(c, "stop", { member, attempt: active.attempt }), "danger"),
      ] : button("Remove " + member, () => panelSend(c, "remove", { member, preview }), "danger")),
    ], false);
    sheet.removal = key;
    dialog.oncancel = (event) => {
      event.preventDefault();
      cancel.click();
    };
  }
  if ((active && waitingRemoval === preview) || (dialog.open && !sheet.removal)) {
    actions.push(button("Review removal of " + member, show));
  } else if (!dialog.open || sheet.removal !== key) show();
}
function continuePanel(c, agents) {
  const panel = c.panel;
  const title = "Continue discussion";
  const rounds = input(panel.rounds, "number");
  rounds.min = "0";
  rounds.max = "10000";
  const box = compose(
    c.id,
    () => c.project,
    (text, files) => {
      const count = Number(rounds.value);
      if (rounds.value === "" || !Number.isInteger(count) || count < 0 || count > 10000)
        throw Error("Enter a whole number from 0 to 10000.");
      return panelSend(c, "discuss", { text, rounds: count }, files);
    },
    title,
    true,
    agents,
  );
  box.editor.placeholder = "Add a message for the panel (optional). Type @ to reference an agent or file.";
  box.sendButton.className = "primary full";
  box.sendButton.textContent = title;
  modal(
    title,
    box,
    label("Discussion rounds", rounds),
    small("0 = until everyone passes (max " + panel.limit + " rounds)"),
    box.sendButton,
  );
  box.update();
}

// Keep the public message editor separate from the answer to a question.
// A refresh can update the status without replacing either input.
function panelMessage(c, agents, status, followRow, draftKey) {
  function buttonForDraft(sent) {
    const draft = !sent && (drafts.get(c.id) || files.get(c.id)?.length);
    return control("reply", draft ? "Edit draft" : "Send message", open, "follow", true);
  }
  function open() {
    const follow = nearEnd();
    const close = (sent) => {
      if (bottom.firstChild !== bar) return;
      const end = nearEnd();
      bottom.replaceChildren();
      status.hidden = followRow.hidden = false;
      followRow.replaceChildren(buttonForDraft(sent));
      if (end) main.scrollTop = main.scrollHeight;
    };
    const bar = editorBar(c, "Send message", () => close(false));
    bar.draftKey = draftKey;
    const box = compose(c.id, () => c.project, async (text, files) => {
      await panelSend(c, "broadcast", { text }, files);
      close(true);
    }, "Send", false, agents);
    box.editor.placeholder = "Message everyone in this discussion…";
    status.hidden = followRow.hidden = true;
    bottom.replaceChildren(bar, box);
    box.update(follow);
    box.editor.focus({ preventScroll: true });
  }
  return buttonForDraft(false);
}
function panelThread(c) {
  const previous = main.querySelector(".messages");
  const panel = c.panel,
    atEnd = !previous || nearEnd(),
    position = main.scrollTop;
  const turns = panel.turns;
  const lastByTurn = new Map(panel.entries.map((e) => [e.turn, e.id]));
  const models = new Map(turns.map((t) => [t.id, t.resolved_model]));
  const members = Object.entries(panel.members)
    .filter(([, m]) => m.status === "included")
    .map(([n]) => n);
  const pendingLabel = panel.phase !== "idle" ? "Queued"
    : members.length ? "Agents get this when you continue." : "No active agents.";
  const rows = [
    ...panel.entries.map((entry) => ({ at: entry.id, entry })),
    ...turns.filter((t) => t.state === "pass").map((t) => ({
      at: t.pass_after ?? lastByTurn.get(t.id) ?? t.id,
      pass: t,
    })),
  ].sort((a, b) => a.at - b.at);
  for (const t of turns) {
    if (t.opening_reply === undefined) continue;
    rows.push(t.opening_reply === null ? { pass: t } : {
      entry: { id: t.id, turn: t.id, name: t.name, kind: "reply", text: t.opening_reply, time: t.finished_at },
    });
  }
  const renderRow = ({ entry: e, pass }) => {
    if (pass)
      return el("small.panelPass", panelAvatar(panel, pass.name), panelName(panel, pass.name, pass.resolved_model) + " · PASS");
    let body = e.text;
    if (e.kind === "membership") body = body.replace(/^Agent\d+\b/, name => panelName(panel, name));
    if (e.kind === "question" || e.kind === "answer") {
      try {
        const values = JSON.parse(body);
        if (Array.isArray(values))
          body = values
            .map((v) =>
              v?.text
                ? v.text + (v.options?.length ? " (" + v.options.join(", ") + ")" : "")
                : typeof v === "string"
                  ? v
                  : JSON.stringify(v),
            )
            .join("\n");
      } catch {
        /* A closed question can have a plain text status. */
      }
    }
    const provider = panel.members[e.name]?.choice.provider;
    const node = el(
      e.name === "User" ? "article.mine" : provider ? "article.reply" : "article.event",
      provider && replyHeader(provider, panelName(panel, e.name, models.get(e.turn)), null, e.time && new Date(e.time)),
      (e.kind === "reply" && markdown(body)) || el("div", messageText(body)),
    );
    if (e.kind === "message") {
      const details = [
        panel.preview?.messages?.includes(e.id) && "#" + e.id,
        e.targets?.length > 0 && "To " + e.targets.map(n => panelName(panel, n)).join(", "),
        e.delivery === "applied" ? "Delivered during turn" : !e.in_turn && e.delivery && e.delivery !== "delivered" && pendingLabel,
        e.cancelled?.length > 0 && "Cancelled for " + e.cancelled.map(n => panelName(panel, n)).join(", "),
      ].filter(Boolean);
      if (details.length) node.append(small(details.join(" · ")));
    }
    node.id = "entry" + e.id;
    return node;
  };

  // The snapshot already contains the public discussion. Keep the first
  // displayed row stable across updates while the user reads older pages.
  // Several passes can follow the same entry, so use the turn ID for a pass.
  const messages = previous || el("div.messages");
  const pageSize = 10;
  const rowKey = ({ entry, pass }) => pass ? "pass" + pass.id
    : entry.kind === "reply" && entry.turn != null ? "reply" + entry.turn : "entry" + entry.id;
  function showFrom(start) {
    const older = start > 0 && button("Earlier messages", () => {
      const h = main.scrollHeight, y = main.scrollTop;
      messages.opened = true;
      showFrom(Math.max(0, start - pageSize));
      revealEarlier(h, y);
    }, "text");
    messages.firstRow = rows[start] && rowKey(rows[start]);
    messages.replaceChildren(...content([older, rows.slice(start).map(renderRow)]));
  }
  const first = messages.opened || !atEnd ? rows.findIndex(r => rowKey(r) === messages.firstRow) : -1;
  showFrom(first >= 0 ? first : Math.max(0, rows.length - pageSize));

  const tail = main.querySelector(".next") || el("div.next", el("section"), el("div"), el("div"), el("div.followRow"));
  const [status, request, controls, followRow] = tail.children;
  const key = JSON.stringify([c.id, panel.run, c.worker.command_token, !!c.request, c.request?.id]);
  const changed = !previous || requestKey !== key;
  if (changed) {
    requestKey = key;
    request.replaceChildren(...(c.request ? [requestForm(c, c.request)] : []));
  }

  const live = panel.phase === "running";
  const agents = members.map((name) => ({ name, choice: panel.members[name].choice }));
  const draftKey = JSON.stringify([c.id, panel.run, agents]);
  const editing = live && !(changed && c.request) && bottom.firstChild?.draftKey === draftKey;
  if (!editing) bottom.replaceChildren();
  const working = turns.filter(t => t.state === "working");
  const speaker = c.request?.role || (working.length === 1 && working[0].name);
  const state = c.request ? (speaker || "Panel") + " is waiting…"
    : panel.phase === "paused" && working.length ? (working.length === 1
      ? speaker + " is finishing before the pause…"
      : working.length + " agents are finishing before the pause…")
    : !live ? panel.reason || "Paused"
    : working.length > 1 ? working.length + " agents are working…"
    : (speaker || "Panel") + " is working…";
  const summary = (panel.phase === "idle" && panel.reason || "Round " + panel.round) + " · " + panel.remaining +
    (panel.remaining === 1 ? " turn left" : " turns left") +
    (panel.opening ? " · New messages wait until the first round ends." : "");
  status.hidden = editing;
  status.replaceChildren(...content([
    panel.phase !== "idle" && el("div.line turnStatus", el("p.working", state), stopButton(c)),
    el("small.panelSummary", summary),
  ]));

  const actions = [];
  for (const t of turns) {
    if (t.notice) actions.push(p(t.notice));
    const activity = c.worker.panel_activity?.[t.attempt];
    if (activity) actions.push(el("div", small(agentLabel(panel, t.name) + " · " + activity)));
    if (t.error && !c.worker.busy && panel.members[t.name].status === "included")
      actions.push(
        p(t.error),
        button("Retry " + panelName(panel, t.name), () => panelSend(c, "retry", { member: t.name }), "text"),
        button("Skip", () => panelSend(c, "skip", { member: t.name }), "text"),
      );
  }
  panelRemoval(c, actions);
  if (!c.worker.busy && panel.opening) actions.push(button("Skip unfinished opening turns", () => panelSend(c, "publish")));
  controls.replaceChildren(...actions);
  const canResume = !c.worker.busy && panel.phase === "paused" && !panel.preview && !turns.some((t) => t.error);
  const canContinue = members.length && panel.phase === "idle" && !panel.preview && !c.worker.busy;
  followRow.hidden = editing || !(live || canContinue || canResume);
  if (live) followRow.replaceChildren(panelMessage(c, agents, status, followRow, draftKey));
  else if (canResume)
    followRow.replaceChildren(control("reply", "Resume", () => panelSend(c, "continue"), "follow", true));
  else if (canContinue)
    followRow.replaceChildren(control("reply", "Continue discussion", () => continuePanel(c, agents), "follow", true));
  else followRow.replaceChildren();

  main.className = "thread";
  if (!previous) main.replaceChildren(messages, tail);
  main.scrollTop = atEnd ? main.scrollHeight : position;
  if (atEnd && changed && c.request && tail.offsetHeight > main.clientHeight)
    tail.scrollIntoView({ block: "start" });
  jump.hidden = nearEnd();
}
// Keep a continuous range once the user opens history. A new live page
// can displace events from the previous one before the next tap.
function appendPage(range, events) {
  const bySeq = new Map(range.events.map((e) => [e.seq, e]));
  for (const event of events) bySeq.set(event.seq, event);
  range.events = Array.from(bySeq.values());
}
function overlaps(left, right) {
  const ids = new Set(right.events.map((e) => e.seq));
  return left.events.some((e) => e.seq != null && ids.has(e.seq));
}
// A raw page can be all tool events, or progress text that folds into
// Activity when the final reply is already on the next page.
function visibleHistoryCount(older, newer) {
  const ids = new Set(older.map((e) => e.seq));
  const groups = timelineGroups(withDelivery([...older, ...newer]));
  const activeRequest = current.request?.id;
  return groups.filter(({ event }) =>
    event && ids.has(event.seq) &&
    !(event.type === "request" && activeRequest != null && event.request_id === activeRequest)
  ).length;
}
function revealEarlier(h, y) {
  // Show the end of the added page with some familiar text below it.
  main.scrollTop = Math.max(0, y + Math.max(0, main.scrollHeight - h - main.clientHeight * 0.65));
  jump.hidden = nearEnd();
}
function historyButton(range, gap = false) {
  const label = gap ? "Load missing messages" : "Earlier messages";
  const b = button(range.loading ? "Loading messages…" : label, async () => {
    if (range.loading) return;
    range.opened = true;
    range.loading = true;
    b.textContent = "Loading messages…";
    let cursor = range.cursor;
    let added = [];
    try {
      for (let page = 0; page < 8 && cursor; page++) {
        const previous = await call("get", { id: openId, cursor });
        const index = historyRanges.indexOf(range);
        if (index < 0) return; // Navigation discarded this view.
        added = [...previous.events, ...added];
        cursor = previous.cursor;
        if (index && overlaps(historyRanges[index - 1], previous)) break;
        if (visibleHistoryCount(added, range.events) >= 4) break;
      }
    } finally {
      range.loading = false;
      if (historyRanges.includes(range)) {
        range.button.disabled = false;
        range.button.textContent = label;
      }
    }
    const index = historyRanges.indexOf(range);
    const h = main.scrollHeight,
      y = main.scrollTop;
    const before = historyRanges[index - 1];
    // A larger history page may extend past this gap into another one.
    // Keep the earlier range's cursor and only merge from the overlap.
    const loaded = new Set(before?.events.map((e) => e.seq));
    const start = added.findIndex((e) => e.seq != null && loaded.has(e.seq));
    if (before && (start >= 0 || !cursor)) {
      appendPage(before, [...added.slice(Math.max(0, start)), ...range.events]);
      historyRanges.splice(index, 1);
    } else {
      range.events = [...added, ...range.events];
      range.cursor = cursor;
    }
    conversation(current);
    revealEarlier(h, y);
  }, "text");
  b.disabled = !!range.loading;
  range.button = b;
  return b;
}
function threadHistory(c) {
  const live = { events: c.events, cursor: c.cursor };
  const last = historyRanges.at(-1);
  if (!last || !historyRanges[0].opened || !live.cursor) {
    historyRanges = [live];
  } else if (overlaps(last, live)) {
    appendPage(last, live.events);
  } else {
    // After a long disconnect, load intervening pages only on request.
    historyRanges.push(live);
  }
  const events = historyRanges.flatMap((range, i) =>
    i ? [{ type: "history_gap", seq: range, range }, ...range.events] : range.events,
  );
  return withDelivery(events);
}
function conversation(c) {
  const w = c.worker;
  const first = !main.querySelector(".messages");
  const atEnd = first || nearEnd(),
    position = main.scrollTop;
  const info = button("", () => actions(c), "threadInfo");
  const [context, state] = describe(c);
  info.append(
    el(c.name ? "strong" : "strong.taskPreview", workTitle(c)),
    el(
      "small.line",
      state ? [el("span.clip context", context), el("span.clip status", state)] : el("span.clip", context),
      yoloBadge(c),
    ),
  );
  title.replaceChildren(
    el(
      "div.threadHead",
      control("back", "Conversations", () => navigate(null, listProject || project)),
      info,
      control("more", "Conversation details", () => actions(c)),
    ),
  );
  if(c.panel) return panelThread(c);
  if (!w.busy) resetPartial();
  const list = threadHistory(c);
  const cursor = historyRanges[0].cursor;
  const older = cursor && historyButton(historyRanges[0]);
  if (first) {
    main.className = "thread";
    main.replaceChildren(el("div.messages"), el("div.next"));
  }
  const live = el("div", partial ? partialBody() : null);
  live.id = "partial";
  const activeRequest = c.request?.id;
  const visible = list.filter(
    (e) => !(e.type === "request" && activeRequest != null && e.request_id === activeRequest),
  );
  const completedTurn = c.status === "completed" ? c.turn_number : undefined;
  const verdict =
    !c.chat &&
    !w.busy &&
    c.blockers != null &&
    el(
      "div.verdict " + (c.blockers ? "amber" : "pass"),
      icon(c.blockers ? "question" : "check", 17),
      c.blockers ? "Blockers remain" : "No blockers",
    );
  main
    .querySelector(".messages")
    .replaceChildren(
      ...content([
        older,
        !cursor && !(c.chat_origin ?? c.chat) && el("article.mine", messageText(c.task)),
        timeline(withTurnLogs(visible, c.accepted_turns, cursor, completedTurn)),
        !list.length && button("Saved history", historyView),
        live,
        verdict,
      ]),
    );
  // Keep the active form mounted across journal refreshes. A changed turn
  // invalidates its target. The draft remains available for the next turn.
  const key = JSON.stringify([
    c.id,
    c.in_use,
    c.request?.id,
    !!c.request,
    w.busy ? w.command_token : c.revision,
    w.busy,
    w.can_steer,
    w.steer_target,
  ]);
  const newRequest = c.request && (first || requestKey !== key);
  if (first || requestKey !== key) {
    requestKey = key;
    bottom.replaceChildren();
    const tail = main.querySelector(".next");
    tail.hidden = false;
    tail.replaceChildren(nextAction(c, tail));
  }
  main.scrollTop = atEnd ? main.scrollHeight : position;
  if (atEnd && newRequest) {
    const tail = main.querySelector(".next");
    if (tail.offsetHeight > main.clientHeight) tail.scrollIntoView({ block: "start" });
  }
  jump.hidden = nearEnd();
}
function trackViewport(view) {
  const style = document.documentElement.style;
  let lastHeight, lastTop;
  const sync = () => {
    const { height, offsetTop, scale } = view;
    if (scale !== 1 || height <= 0) return;
    // iOS can pan the viewport after it has finished resizing for the keyboard.
    // A pan moves the whole app. Only a height change affects the transcript.
    if (offsetTop !== lastTop) {
      style.setProperty("--view-top", offsetTop + "px");
      lastTop = offsetTop;
    }
    if (height === lastHeight) return;
    const follow = openId && nearEnd();
    style.setProperty("--view-height", height + "px");
    lastHeight = height;
    if (follow) main.scrollTop = main.scrollHeight;
  };
  view.addEventListener("resize", sync);
  view.addEventListener("scroll", sync);
  sync();
}
if (window.visualViewport) trackViewport(window.visualViewport);
connect();
