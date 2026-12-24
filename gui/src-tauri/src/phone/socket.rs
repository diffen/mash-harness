use super::*;
use axum::extract::ws::{Message, WebSocket};
use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};
use std::net::IpAddr;
use web_push::{
    ContentEncoding, HyperWebPushClient, SubscriptionInfo, VapidSignatureBuilder, WebPushClient,
    WebPushMessageBuilder,
};

// Allow for base64 expansion of 100 MiB, padding, file names and message text.
const MAX_UPLOAD_ENVELOPE: usize = 135 * 1024 * 1024;
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(300);

fn subscription(v: &Value) -> Result<SubscriptionInfo, String> {
    let sub: SubscriptionInfo = serde_json::from_value(v.clone()).map_err(err)?;
    let url = Url::parse(&sub.endpoint).map_err(err)?;
    ensure(
        url.scheme() == "https"
            && url.host_str() == Some("web.push.apple.com")
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && url.as_str() == sub.endpoint,
        "Unsupported push server.",
    )?;
    Ok(sub)
}

fn alerts_off(device: &Value) -> bool {
    // A new pairing has no push field. Older clients saved null on Disable.
    device.get("push").is_some_and(Value::is_null)
}

fn save_alerts(s: &Service, id: &str, message: &Value) -> Result<Option<SubscriptionInfo>, String> {
    let state = s.app.state::<Phone>();
    let _guard = state.setup.lock().unwrap();
    ensure(!s.off(), "Phone access is off.")?;
    let mut saved = s.paired.lock().unwrap();
    update_alerts(&s.dir.join("devices.json"), &mut saved, id, message)
}

fn update_alerts(
    record: &Path,
    saved: &mut Value,
    id: &str,
    message: &Value,
) -> Result<Option<SubscriptionInfo>, String> {
    let push = message.get("subscription").ok_or("Missing subscription.")?;
    let device = &saved["devices"][id];
    ensure(!device.is_null(), "Phone removed.")?;
    if message["automatic"] == true {
        ensure(!alerts_off(device), "Alerts are off.")?;
    }
    if device.get("push") == Some(push) {
        return Ok(None);
    }
    let sub = if push.is_null() { None } else { Some(subscription(push)?) };
    // Only the transition to enabled warrants a test. A reconnect can also
    // refresh the subscription keys of a phone with alerts already on.
    let test = sub.filter(|_| device["push"].is_null());
    let mut next = saved.clone();
    next["devices"][id]["push"] = push.clone();
    save(record, &next)?;
    *saved = next;
    Ok(test)
}

const TEST_TITLE: &str = "Alerts are working!";
const TEST_BODY: &str = "You'll get an alert when mash needs your input or finishes work.";

fn alert_payload(origin: &str, text: &str) -> String {
    // WebKit can display this without running a service worker.
    let mut notification = json!({"title":text, "navigate":format!("{origin}/"), "tag":"mash"});
    if text == TEST_TITLE {
        notification["body"] = json!(TEST_BODY);
        notification["tag"] = json!("mash-test");
    }
    json!({"web_push":8030,"notification":notification}).to_string()
}

async fn alert(s: Arc<Service>, sub: SubscriptionInfo, text: &str) -> Result<(), String> {
    let mut signature = VapidSignatureBuilder::from_base64(&s.vapid, &sub).map_err(err)?;
    signature.add_claim("sub", s.origin());
    let mut message = WebPushMessageBuilder::new(&sub);
    message.set_ttl(90);
    let payload = alert_payload(&s.origin(), text);
    message.set_payload(ContentEncoding::Aes128Gcm, payload.as_bytes());
    message.set_vapid_signature(signature.build().map_err(err)?);
    ensure(!s.off(), "Phone access is off.")?;
    HyperWebPushClient::new()
        .send(message.build().map_err(err)?)
        .await
        .map_err(err)
}

pub(super) fn notify(s: &Arc<Service>, msg: &Value) {
    if !s.enabled.load(Ordering::Acquire) {
        return;
    }
    let p = &msg["params"];
    let mut change = json!({"changed":true});
    let mut push = None;
    match msg["method"].as_str() {
        // Only a successful home read can authorize live text for an ID.
        Some("conversation") => {}
        Some("event" | "worker") => {
            let Some(id)=p["conversation"].as_str() else{return};
            if !s.known.lock().unwrap().contains(id) {
                return;
            }
            change["id"] = json!(id);
            let ev = &p["event"];
            if ev["type"] == "stream" {
                if ev["kind"] != "Agent" {
                    return;
                }
                if ev["final"] == true {
                    let _ = s.events.send(json!({"changed":true,"id":id,"final":true}));
                    return;
                }
                if ev["text"].as_str().is_some_and(|t| t.len() <= 32768) {
                    change = json!({"id":id,"partial":ev["text"],"seq":ev["seq"]});
                }
            } else if ev["type"] == "request" {
                change["waiting"] = json!(true);
                push = Some("Mash needs input")
            } else if ev["type"] == "error" {
                push = Some("Check mash")
            } else if p["busy"] == false && p["alive"] == true {
                push = Some("Mash finished")
            } else if ev["type"] == "debug" {
                return;
            }
        }
        // A name change leaves the approved project scope intact.
        Some("shared") if p["kind"] == "renamed" => {}
        Some("shared" | "phone.refresh") => {
            s.known.lock().unwrap().clear();
        }
        _ => return,
    }
    let _ = s.events.send(change);
    if let Some(text) = push {
        let saved = s.paired.lock().unwrap();
        for device in saved["devices"]
            .as_object()
            .into_iter()
            .flat_map(|d| d.values())
        {
            let Ok(sub)=subscription(&device["push"]) else {continue};
            let service = s.clone();
            tauri::async_runtime::spawn(async move {
                if alert(service, sub, text).await.is_err() {
                    crate::log::write("phone", "Alert failed.")
                }
            });
        }
    }
}

async fn send(ws: &mut WebSocket, value: Value) -> Result<(), String> {
    tokio::time::timeout(
        Duration::from_secs(5),
        ws.send(Message::Text(value.to_string().into())),
    )
    .await
    .map_err(err)?
    .map_err(err)
}
enum Proof {
    Enroll(String),
    Login,
    Resume(String),
    Confirm(Value),
}
struct Challenge {
    proof: Proof,
    nonce: String,
    expires: Instant,
}

fn signature(key: &str, challenge: &str, proof: &str) -> Result<(), String> {
    let vk = VerifyingKey::from_sec1_bytes(&B64.decode(key).map_err(err)?).map_err(err)?;
    let sig = Signature::from_slice(&B64.decode(proof).map_err(err)?).map_err(err)?;
    vk.verify(challenge.as_bytes(), &sig).map_err(err)
}

// A saved device cannot switch between its approved key and a cookie.
fn matches_installation(saved: &str, browser: Option<&str>, key: &str) -> bool {
    if saved.starts_with("browser:") {
        Some(saved) == browser
    } else {
        saved == key
    }
}

fn ready(device: &Value, pairing: bool, browser: Option<&str>) -> Value {
    let saved = device["key"].as_str().unwrap_or_default();
    let uses_browser = saved.starts_with("browser:");
    json!({"ready":true, "paired":!device.is_null(), "pairing":pairing,
           "browser":uses_browser, "cookie":browser.is_some(),
           "missing":uses_browser && Some(saved) != browser})
}

impl Challenge {
    // The caller takes the challenge out of this socket before checking it.
    // Only the stored request can become a verified call.
    fn check(self, v: &Value) -> Result<Proof, String> {
        ensure(Instant::now() < self.expires, "Expired.")?;
        let message = match &self.proof {
            Proof::Confirm(request) => {
                ensure(
                    v["confirm"].is_u64()
                        && v["confirm"] == request["id"]
                        && v.as_object().is_some_and(|m| {
                            m.keys().all(|k| {
                                matches!(k.as_str(), "type" | "key" | "signature" | "confirm")
                            })
                        }),
                    "Confirmation changed.",
                )?;
                format!("{}:{}", self.nonce, request["id"])
            }
            _ => {
                ensure(v.get("confirm").is_none(), "Unexpected confirmation.")?;
                self.nonce
            }
        };
        signature(string(&v["key"])?, &message, string(&v["signature"])?)?;
        Ok(self.proof)
    }
}

fn begin(s: &Service, id: &str, v: &Value) -> Result<Proof, String> {
    if s.paired.lock().unwrap()["devices"][id].is_null() {
        let mut pending = s.enrollment.lock().unwrap();
        let pair = pending.as_mut().ok_or("Pair on Mac.")?;
        ensure(
            s.paired.lock().unwrap()["devices"][id].is_null()
                && pair.pending.is_none()
                && pair.until > Instant::now()
                && pair.attempts < 5,
            "Pair again.",
        )?;
        pair.attempts += 1;
        return Ok(Proof::Enroll(pair.id.clone()));
    }
    let tickets = s.tickets.lock().unwrap();
    Ok(connection_proof(&tickets, id, v["ticket"].as_str()))
}

fn connection_proof(tickets: &HashMap<String, Ticket>, id: &str, token: Option<&str>) -> Proof {
    if let Some(token) = token {
        if tickets
            .get(token)
            .is_some_and(|t| t.node == id && t.last.elapsed() < Duration::from_secs(1800))
        {
            return Proof::Resume(token.into());
        }
    }
    Proof::Login
}

fn finish(
    s: &Service,
    phone: &Value,
    browser: Option<&str>,
    ticket: &str,
    c: Challenge,
    v: &Value,
) -> Result<(Value, Option<Value>), String> {
    let id = string(&phone["id"])?;
    let key = string(&v["key"])?;
    let nonce = c.nonce.clone();
    let proof = c.check(v)?;
    if let Proof::Enroll(window) = proof {
        let binding = if v["browser"] == true {
            browser.ok_or("Browser required.")?
        } else {
            key
        };
        let mut enrollment = s.enrollment.lock().unwrap();
        let pair = enrollment.as_mut().ok_or("Expired.")?;
        ensure(
            pair.id == window && pair.until > Instant::now() && pair.pending.is_none(),
            "Expired.",
        )?;
        let phrase = format!(
            "{:04} {:04}",
            OsRng.next_u32() % 10000,
            OsRng.next_u32() % 10000
        );
        pair.pending =
            Some(json!({"proof":nonce,"phrase":phrase,"key":binding,"id":id,"name":phone["name"]}));
        return Ok((json!({ "phrase": phrase }), None));
    }
    ensure(
        s.enabled.load(Ordering::Acquire) && !s.off(),
        "Access disabled.",
    )?;
    let saved = s.paired.lock().unwrap();
    if !matches_installation(string(&saved["devices"][id]["key"])?, browser, key) {
        return Ok((json!({"missing":true}), None));
    }
    drop(saved);
    let mut last = Instant::now();
    match proof {
        Proof::Login => {}
        Proof::Confirm(request) => {
            ensure(
                s.tickets
                    .lock()
                    .unwrap()
                    .get(ticket)
                    .is_some_and(|t| t.valid(id, key)),
                "Session ended.",
            )?;
            return Ok((Value::Null, Some(request)));
        }
        Proof::Resume(ticket) => {
            let prior = s
                .tickets
                .lock()
                .unwrap()
                .remove(&ticket)
                .ok_or("Sign in.")?;
            ensure(prior.valid(id, key), "Expired.")?;
            last = prior.last;
        }
        _ => return Err(err(())),
    }
    Ok((issue(s, id, last, browser, key)?, None))
}

impl Ticket {
    fn valid(&self, id: &str, key: &str) -> bool {
        self.node == id && self.key == key && self.last.elapsed() < Duration::from_secs(1800)
    }
}

fn issue(
    s: &Service,
    id: &str,
    last: Instant,
    browser: Option<&str>,
    key: &str,
) -> Result<Value, String> {
    let saved = s.paired.lock().unwrap();
    let device = &saved["devices"][id];
    ensure(
        !s.off() && matches_installation(string(&device["key"])?, browser, key),
        "Phone removed.",
    )?;
    let mut tickets = s.tickets.lock().unwrap();
    tickets.retain(|_, t| t.last.elapsed() < Duration::from_secs(1800));
    if tickets.values().filter(|t| t.node == id).count() >= 3 {
        tickets.retain(|_, t| t.node != id);
    }
    let ticket = nonce();
    tickets.insert(
        ticket.clone(),
        Ticket {
            last,
            node: id.to_owned(),
            key: key.to_owned(),
        },
    );
    let vapid = VapidSignatureBuilder::from_base64_no_sub(&s.vapid)
        .map_err(err)?
        .get_public_key();
    Ok(json!({"ticket":ticket,"version":1,
          "actions":["home","get","log","chat","tool","files","preview","search","models","efforts","usage","probe","result","start","panel","command","steer","answer","stop","delete","rename","project","preferences"],"generation":s.generation(),"vapid":B64.encode(vapid),
        "alerts":!device["push"].is_null(),"alertsOff":alerts_off(device)}))
}

type Reply = (Value, Value);
async fn send_test_alert(s: Arc<Service>, node: &str, sub: SubscriptionInfo) -> &'static str {
    let current = subscription(&s.paired.lock().unwrap()["devices"][node]["push"]);
    if current.as_ref() == Ok(&sub)
        && matches!(
            tokio::time::timeout(Duration::from_secs(10), alert(s, sub, TEST_TITLE)).await,
            Ok(Ok(()))
        )
    {
        "accepted"
    } else {
        crate::log::write("phone", "Test alert failed.");
        "failed"
    }
}

fn dispatch(
    s: Arc<Service>,
    generation: u64,
    ticket: String,
    v: Value,
    verified: bool,
    tx: tokio::sync::mpsc::Sender<Reply>,
) {
    tokio::spawn(async move {
        if s.off() {
            return;
        }
        let Some(client)=s.tickets.lock().unwrap().get(&ticket).map(|t|t.node.clone()) else{return;};
        let request = &v["request"];
        let op = request["op"].as_str().unwrap_or("");
        let result = rpc(
            &s.app,
            generation,
            "phone.call",
            json!({"request":request,"verified":verified,"scope":"desktop","session":s.session,"client":client}),
        )
        .await;
        if matches!(
            op,
            "start"
                | "command"
                | "panel"
                | "steer"
                | "stop"
                | "answer"
                | "project"
                | "delete"
                | "rename"
                | "preferences"
        ) {
            crate::log::write(
                "phone",
                &format!(
                    "{} {}",
                    op,
                    if result.is_err() {
                        "failed"
                    } else {
                        "processed"
                    }
                ),
            );
        }
        let reply = match result {
            Ok(data) => {
                if op == "home" {
                    if let Some(rows) = data["work"].as_array() {
                        *s.known.lock().unwrap() = rows
                            .iter()
                            .filter_map(|p| p["id"].as_str().map(String::from))
                            .collect();
                    }
                }
                json!({"id":v["id"],"result":data})
            }
            Err(_) => {
                json!({"id":v["id"],"error":"Check the current state, project access and provider on the Mac."})
            }
        };
        let _ = tx.send((reply, v)).await;
    });
}

pub(super) async fn serve(
    s: Arc<Service>,
    ip: IpAddr,
    phone: Value,
    binding: Option<String>,
    mut ws: WebSocket,
) -> Result<(), String> {
    let generation = s.generation();
    ensure(
        s.app
            .state::<crate::Shared>()
            .lock()
            .unwrap()
            .writer
            .is_some(),
        "Backend stopped.",
    )?;
    let hello = rpc(&s.app, generation, "hello", Value::Null).await?;
    ensure(
        hello["protocol"] == 12
            && hello["features"]["phone_projects"] == true
            && hello["state_dir"] == s.binding["state"],
        "Backend changed.",
    )?;
    let mut events = s.events.subscribe();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Reply>(10);
    let mut pending = 0;
    let mut begins = (Instant::now(), 0);
    let mut ticket = String::new();
    let mut challenge: Option<Challenge> = None;
    let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
    heartbeat.tick().await;
    let mut last = Instant::now();
    let mut rate = (Instant::now(), 0);
    let mut buffer = String::new();
    let mut upload = Instant::now();
    let id = string(&phone["id"])?;
    let browser = binding.as_deref();
    let mut awaiting: Option<(String, String)> = None;
    let pairing = s.enrollment.lock().unwrap().is_some();
    let initial = ready(&s.paired.lock().unwrap()["devices"][id], pairing, browser);
    send(&mut ws, initial).await?;
    loop {
        if s.off() || generation != s.generation() {
            break;
        }
        let signed = !ticket.is_empty();

        let mut verified = false;
        enum Input {
            Heartbeat,
            Change(Value),
            Reply(Reply),
            Frame(Option<Result<Message, axum::Error>>),
        }
        let input = tokio::select! {
            _ = heartbeat.tick() => Input::Heartbeat,
            change = events.recv() => Input::Change(change.map_err(err)?),
            reply = rx.recv() => Input::Reply(reply.ok_or("No reply.")?),
            msg = ws.recv() => Input::Frame(msg),
        };
        if s.off() || generation != s.generation() {
            break;
        }
        if signed {
            if !s
                .tickets
                .lock()
                .unwrap()
                .get(&ticket)
                .is_some_and(|t| t.node == id && t.last.elapsed() < Duration::from_secs(1800))
            {
                break;
            }
        }
        let v = match input {
            Input::Heartbeat => {
                if last.elapsed() > Duration::from_secs(45)
                    || (!buffer.is_empty() && upload.elapsed() >= UPLOAD_TIMEOUT)
                {
                    break;
                }
                ensure(
                    network::verify(s.identity.clone(), ip).await?["id"] == id,
                    "Phone changed.",
                )?;
                send(&mut ws, json!({"ping":true})).await?;
                continue;
            }
            Input::Change(change) => {
                if change.is_null() || s.off() {
                    break;
                }
                if let Some(node) = change.get("revoked") {
                    if node == id {
                        break;
                    }
                } else if change["pairingEnded"] == true {
                    if let Some((proof, key)) = awaiting.take() {
                        if change["approved"] == proof {
                            ensure(
                                network::verify(s.identity.clone(), ip).await?["id"] == id,
                                "Phone changed.",
                            )?;
                            let reply = issue(&s, id, Instant::now(), browser, &key)?;
                            ticket = string(&reply["ticket"])?.to_owned();
                            send(&mut ws, reply).await?;
                        } else {
                            send(&mut ws, json!({"wait":true})).await?;
                        }
                    }
                } else if change["pairingStarted"] == true {
                    if !signed && s.paired.lock().unwrap()["devices"][id].is_null() {
                        send(&mut ws, ready(&Value::Null, true, browser)).await?;
                    }
                } else if signed {
                    send(&mut ws, change).await?
                }
                continue;
            }
            Input::Reply((reply, request)) => {
                pending -= 1;
                // Older phone pages sent unnumbered alert controls.
                if reply["id"].is_null() {
                    continue;
                }
                if reply["result"]["verify"] == true {
                    if challenge
                        .as_ref()
                        .is_some_and(|c| c.expires > Instant::now())
                    {
                        send(&mut ws, json!({"id":reply["id"], "error":"Finish the other confirmation first."})).await?;
                        continue;
                    }
                    let nonce = nonce();
                    challenge = Some(Challenge {
                        nonce: nonce.clone(),
                        proof: Proof::Confirm(request),
                        expires: Instant::now() + Duration::from_secs(30),
                    });
                    send(&mut ws, json!({"confirm":reply["id"],"nonce":nonce})).await?;
                } else {
                    send(&mut ws, reply).await?;
                }
                continue;
            }
            Input::Frame(msg) => {
                let Some(Ok(Message::Text(text)))=msg else{break};
                last = Instant::now();
                if rate.0.elapsed() > Duration::from_secs(1) {
                    rate = (last, 0)
                }
                rate.1 += 1;
                ensure(rate.1 <= 300, "Too many requests.")?;
                let mut v: Value = serde_json::from_str(&text).map_err(err)?;
                if v["type"] == "pong" {
                    continue;
                }
                if v["type"] == "begin" && !signed {
                    if begins.0.elapsed() > Duration::from_secs(60) {
                        begins = (last, 0)
                    }
                    begins.1 += 1;
                    ensure(begins.1 <= 8, "Too many attempts.")?;
                    let Ok(proof)=begin(&s,id,&v) else{send(&mut ws,json!({"wait":true})).await?;continue};
                    let nonce = nonce();
                    let enroll = matches!(proof, Proof::Enroll(..));
                    let resume = matches!(proof, Proof::Resume(..));
                    challenge = Some(Challenge {
                        nonce: nonce.clone(),
                        proof,
                        expires: Instant::now() + Duration::from_secs(30),
                    });
                    send(
                        &mut ws,
                        json!({"resume":resume,"enroll":enroll,"nonce":nonce}),
                    )
                    .await?;
                    continue;
                }
                if signed && v["type"] == "cancel" {
                    if matches!(&challenge, Some(Challenge {proof: Proof::Confirm(req), ..}) if req["id"] == v["confirm"])
                    {
                        challenge = None;
                    }
                    continue;
                }
                if v["type"] == "proof" {
                    ensure(
                        network::verify(s.identity.clone(), ip).await?["id"] == id,
                        "Phone changed.",
                    )?;
                    let proof = challenge.take().ok_or("No challenge.")?;
                    let nonce = proof.nonce.clone();
                    let (reply, request) = finish(&s, &phone, browser, &ticket, proof, &v)?;
                    if let Some(request) = request {
                        v = request;
                        verified = true;
                    } else {
                        if reply["phrase"].is_string() {
                            awaiting = Some((nonce, string(&v["key"])?.to_owned()));
                        }
                        if let Some(token) = reply["ticket"].as_str() {
                            ticket = token.into()
                        }
                        send(&mut ws, reply).await?;
                        continue;
                    }
                }
                ensure(signed, "Sign in.")?;
                if v["type"] == "logout" {
                    s.tickets.lock().unwrap().remove(&ticket);
                    break;
                }
                if v["type"] == "activity" {
                    if let Some(t) = s.tickets.lock().unwrap().get_mut(&ticket) {
                        t.last = last
                    }
                    continue;
                }
                if v["type"] == "alerts" {
                    let number = v["id"].as_u64();
                    let result = ensure(pending < 10, "Busy.").and_then(|_| save_alerts(&s, id, &v));
                    if let Ok(Some(sub)) = result {
                        // Keep the socket responsive while Apple processes the push.
                        pending += 1;
                        let service = s.clone();
                        let node = id.to_owned();
                        let tx = tx.clone();
                        tokio::spawn(async move {
                            let status = send_test_alert(service, &node, sub).await;
                            let reply = json!({"id":number,"result":{"test":status}});
                            let _ = tx.send((reply, Value::Null)).await;
                        });
                    } else if let Some(number) = number {
                        let reply = if result.is_ok() {
                            json!({"id":number,"result":true})
                        } else {
                            json!({"id":number,"error":"Mash could not save the alert setting."})
                        };
                        send(&mut ws, reply).await?;
                    }
                    continue;
                }
                if v["type"] == "chunk" {
                    if buffer.is_empty() {
                        upload = last
                    }
                    let chunk = string(&v["data"])?;
                    ensure(
                        upload.elapsed() < UPLOAD_TIMEOUT
                            && buffer.len() + chunk.len() <= MAX_UPLOAD_ENVELOPE,
                        "Upload too large.",
                    )?;
                    buffer.push_str(chunk);
                    if v["end"] != true {
                        continue;
                    }
                    v = serde_json::from_str(&buffer).map_err(err)?;
                    buffer = String::new();
                    ensure(
                        v["request"]["attachments"].is_array(),
                        "Expected attachments.",
                    )?;
                }
                v
            }
        };
        if s.off()
            || generation != s.generation()
            || !s.tickets.lock().unwrap().contains_key(&ticket)
        {
            break;
        }
        ensure(
            v["id"].is_u64() && v["request"].is_object() && pending < 10,
            "Invalid call.",
        )?;
        pending += 1;
        dispatch(
            s.clone(),
            generation,
            ticket.clone(),
            v,
            verified,
            tx.clone(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{signature::Signer, SigningKey};
    #[test]
    fn browser_proof_is_private_and_unambiguous() {
        let response = new_browser();
        let header = response.headers()["set-cookie"].to_str().unwrap();
        assert!(header.starts_with("__Host-mash-browser="));
        assert!(header.ends_with("; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=31536000"));
        assert_eq!(response.headers()["cache-control"], "no-store");
        let mut headers = HeaderMap::new();
        assert!(browser_binding(&headers).is_none());
        headers.insert("cookie", "__Host-mash-browser=bad".parse().unwrap());
        assert!(browser_binding(&headers).is_none());
        let field = header.split(';').next().unwrap();
        headers.insert("cookie", format!("other=x; {field}").parse().unwrap());
        let digest = browser_binding(&headers).unwrap();
        assert!(digest.starts_with("browser:"));
        assert!(!digest.contains(field.split_once('=').unwrap().1));
        headers.append("cookie", field.parse().unwrap());
        assert!(browser_binding(&headers).is_none());
    }
    #[test]
    fn browser_and_device_keys_cannot_replace_each_other() {
        let device = json!({"key":"browser:abc"});
        assert_eq!(ready(&device, false, None)["missing"], true);
        assert_eq!(ready(&device, false, Some("browser:xyz"))["missing"], true);
        assert_eq!(ready(&device, false, Some("browser:abc"))["missing"], false);
        assert!(!matches_installation("browser:abc", None, "browser:abc"));
        assert!(!matches_installation(
            "browser:abc",
            Some("browser:xyz"),
            "key"
        ));
        assert!(matches_installation(
            "browser:abc",
            Some("browser:abc"),
            "new-page"
        ));
        assert!(!matches_installation(
            "stored",
            Some("browser:abc"),
            "other"
        ));
        assert!(matches_installation("stored", None, "stored"));
        let mut ticket = Ticket {
            last: Instant::now(),
            node: "phone".into(),
            key: "page".into(),
        };
        assert!(ticket.valid("phone", "page"));
        assert!(!ticket.valid("other", "page"));
        assert!(!ticket.valid("phone", "new-page"));
        ticket.last -= Duration::from_secs(1800);
        assert!(!ticket.valid("phone", "page"));
    }
    #[test]
    fn require_the_enrolled_key_and_the_current_challenge() {
        let key = SigningKey::random(&mut OsRng);
        let public = B64.encode(key.verifying_key().to_encoded_point(false));
        let challenge = nonce();
        let sig: Signature = key.sign(challenge.as_bytes());
        let proof = B64.encode(sig.to_bytes());
        assert!(signature(&public, &challenge, &proof).is_ok());
        assert!(signature(&public, &nonce(), &proof).is_err());
        assert!(signature(&nonce(), &challenge, &proof).is_err());
    }
    #[test]
    fn expired_tickets_fall_back_to_a_new_browser_challenge() {
        let mut tickets = HashMap::new();
        tickets.insert(
            "ticket".into(),
            Ticket {
                last: Instant::now(),
                node: "phone".into(),
                key: "page".into(),
            },
        );
        assert!(matches!(
            connection_proof(&tickets, "phone", None),
            Proof::Login
        ));
        assert!(matches!(
            connection_proof(&tickets, "phone", Some("ticket")),
            Proof::Resume(_)
        ));
        assert!(matches!(
            connection_proof(&tickets, "other", Some("ticket")),
            Proof::Login
        ));
        tickets.get_mut("ticket").unwrap().last -= Duration::from_secs(1800);
        assert!(matches!(
            connection_proof(&tickets, "phone", Some("ticket")),
            Proof::Login
        ));
    }

    #[test]
    fn confirmation_returns_only_the_held_call_and_rejects_changes() {
        let key = SigningKey::random(&mut OsRng);
        let request =
            json!({"id":17,"request":{"op":"delete","id":"a","revision":"old","operation":"once"}});
        let challenge = |nonce: &str, expires| Challenge {
            proof: Proof::Confirm(request.clone()),
            nonce: nonce.into(),
            expires,
        };
        let sig: Signature = key.sign(b"challenge:17");
        let proof = json!({"type":"proof","confirm":17,"key":B64.encode(key.verifying_key().to_encoded_point(false)),
            "signature":B64.encode(sig.to_bytes())});
        let until = Instant::now() + Duration::from_secs(30);
        let Proof::Confirm(held) = challenge("challenge",until).check(&proof).unwrap() else {panic!()};
        assert_eq!(held, request);
        assert!(challenge("different", until).check(&proof).is_err());
        assert!(challenge("challenge", Instant::now())
            .check(&proof)
            .is_err());
        for (name, value) in [
            ("confirm", json!(18)),
            ("verified", json!(true)),
            ("request", json!({"op":"delete","id":"b"})),
        ] {
            let mut changed = proof.clone();
            changed[name] = value;
            assert!(challenge("challenge", until).check(&changed).is_err());
        }
    }

    #[test]
    fn alerts_default_on_but_respect_disable() {
        assert!(!alerts_off(&json!({"key":"new"})));
        assert!(!alerts_off(&json!({"push":{"endpoint":"saved"}})));
        assert!(alerts_off(&json!({"push":null})));
    }

    #[test]
    fn test_alert_only_for_a_newly_enabled_phone_after_save() {
        let dir = std::env::temp_dir().join(nonce());
        fs::create_dir(&dir).unwrap();
        let record = dir.join("devices.json");
        let mut saved = json!({"devices":{"phone":{"key":"a"},"tablet":{"key":"b"}}});
        let mut enable = json!({"subscription":{
            "endpoint":"https://web.push.apple.com/phone","keys":{"p256dh":"abc","auth":"def"}
        },"automatic":false});
        let disable = json!({"subscription":null});
        let mut invalid = enable.clone();
        invalid["subscription"]["endpoint"] = json!("https://other.test/");
        assert!(update_alerts(&record, &mut saved, "phone", &invalid).is_err());
        assert!(update_alerts(&record, &mut saved, "unknown", &enable).is_err());
        assert!(update_alerts(&dir.join("absent/file"), &mut saved, "phone", &enable).is_err());
        assert_eq!(saved["devices"]["phone"], json!({"key":"a"}));

        let test = update_alerts(&record, &mut saved, "phone", &enable).unwrap().unwrap();
        assert_eq!(test.endpoint, "https://web.push.apple.com/phone");
        assert_eq!(load(&record), saved);
        assert!(update_alerts(&record, &mut saved, "phone", &enable).unwrap().is_none());
        enable["automatic"] = json!(true);
        enable["subscription"]["endpoint"] = json!("https://web.push.apple.com/renewed");
        assert!(update_alerts(&record, &mut saved, "phone", &enable).unwrap().is_none());
        assert!(update_alerts(&record, &mut saved, "phone", &disable).unwrap().is_none());
        assert!(update_alerts(&record, &mut saved, "phone", &enable).is_err());
        enable["automatic"] = json!(false);
        assert!(update_alerts(&record, &mut saved, "phone", &enable).unwrap().is_some());
        assert_eq!(saved["devices"]["tablet"], json!({"key":"b"}));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn declarative_alert_opens_only_the_home_page() {
        let data = alert_payload("https://example.test:8443", "Mash needs input");
        assert_eq!(
            serde_json::from_str::<Value>(&data).unwrap(),
            json!({"web_push":8030,"notification":{
                "title":"Mash needs input","navigate":"https://example.test:8443/","tag":"mash"
            }})
        );
        let test = alert_payload("https://example.test:8443", TEST_TITLE);
        assert_eq!(
            serde_json::from_str::<Value>(&test).unwrap(),
            json!({"web_push":8030,"notification":{
                "title":"Alerts are working!", "body":TEST_BODY,
                "navigate":"https://example.test:8443/", "tag":"mash-test"
            }})
        );
    }

    #[test]
    fn only_apple_push() {
        for (endpoint, accepted) in [
            ("https://web.push.apple.com/x", true),
            ("https://web.push.apple.com.other.test/x", false),
            ("https://web.push.apple.com@127.0.0.1/", false),
            ("http://web.push.apple.com/x", false),
            ("https://web.push.apple.com:8443/", false),
        ] {
            let input = json!({"endpoint":endpoint,"keys":{"p256dh":"abc","auth":"def"}});
            assert_eq!(subscription(&input).is_ok(), accepted);
        }
    }
}
