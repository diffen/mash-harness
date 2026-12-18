use super::*;
use axum::http::HeaderMap;
use std::{
    io::Read,
    net::{IpAddr, TcpListener},
    os::fd::OwnedFd,
    process::{Command, Stdio},
    thread,
};

fn cli() -> Result<PathBuf, String> {
    let app = PathBuf::from("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
    if app.is_file() {
        return Ok(app);
    }
    crate::find_on_path("tailscale", crate::cached_login_path().as_deref()).ok_or("install".into())
}

fn tailscale_command(program: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(program);
    // Finder and Dock launches can lack the terminal variables that select CLI mode.
    command
        .env("TAILSCALE_BE_CLI", "1")
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    command
}

fn unavailable(error: std::io::Error) -> String {
    crate::log::write("phone", &format!("Tailscale command failed: {error}"));
    "busy".into()
}

fn run(args: &[&str]) -> Result<String, String> {
    let mut child = tailscale_command(&cli()?, args)
        .stdout(Stdio::piped())
        .spawn()
        .map_err(unavailable)?;
    let mut pipe = child.stdout.take().unwrap();
    let reader = thread::spawn(move || {
        let mut out = String::new();
        pipe.read_to_string(&mut out).map(|_| out)
    });
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(status) = child.try_wait().map_err(unavailable)? {
            if !status.success() {
                crate::log::write("phone", &format!("Tailscale command exited with {status}."));
                return Err("busy".into());
            }
            return reader.join().map_err(|_| "busy")?.map_err(err);
        }
        if Instant::now() >= until {
            let _ = child.kill();
            let _ = child.wait();
            crate::log::write("phone", "Tailscale command timed out.");
            return Err("busy".into());
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn query(args: &[&str]) -> Result<Value, String> {
    serde_json::from_str(&run(args)?).map_err(|_| "busy".into())
}

fn status() -> Result<Value, String> {
    let s = query(&["status", "--json"])?;
    read_status(&s)
}

fn supported_version(version: &str) -> bool {
    let mut parts = version.split('-').next().unwrap_or_default().split('.');
    let mut numbers = [0u32; 3];
    for number in &mut numbers {
        let Some(part) = parts.next() else { return false };
        if !part.bytes().all(|c| c.is_ascii_digit()) {
            return false;
        }
        let Ok(value) = part.parse() else { return false };
        *number = value;
    }
    parts.next().is_none() && numbers >= [1, 106, 4]
}

fn read_status(s: &Value) -> Result<Value, String> {
    ensure(s["BackendState"] == "Running", "connect")?;
    ensure(
        s["Version"].as_str().is_some_and(supported_version),
        "update",
    )?;
    let host = string(&s["Self"]["DNSName"])
        .map_err(|_| "busy")?
        .trim_end_matches('.');
    ensure(
        s["CurrentTailnet"]["MagicDNSEnabled"] == true && host.ends_with(".ts.net"),
        "dns",
    )?;
    ensure(
        s["CertDomains"]
            .as_array()
            .is_some_and(|a| a.iter().any(|x| x == host)),
        "https",
    )?;
    let user = s["Self"]["UserID"]
        .as_u64()
        .filter(|id| *id != 0)
        .ok_or("account")?;
    let login = string(&s["User"][user.to_string()]["LoginName"]).map_err(|_| "account")?;
    let phones: Vec<_> = s["Peer"]
        .as_object()
        .into_iter()
        .flat_map(|m| m.values())
        .filter(|p| {
            matches!(p["OS"].as_str(), Some("iOS" | "android" | "Android"))
                && p["Online"] == true
                && p["UserID"] == user
                && string(&p["ID"]).is_ok()
                && p["ShareeNode"] != true
                && p["Tags"].as_array().is_none_or(Vec::is_empty)
        })
        .map(|p| json!({"name":p["HostName"],"id":p["ID"],"ips":p["TailscaleIPs"]}))
        .collect();
    Ok(
        json!({"phones":phones,"host":host,"login":login,"user":user,
        "network":string(&s["CurrentTailnet"]["StableID"]).map_err(|_|"busy")?,"node":string(&s["Self"]["ID"]).map_err(|_|"busy")?}),
    )
}

fn check_routes(config: &Value, previous: &Value) -> Result<(), String> {
    if config == &json!({}) {
        return Ok(());
    }
    // The supervisor can still be closing our old route on the first retry.
    // Never start a second route, even if the target is ours.
    if let Ok(target) = string(&previous["target"]) {
        let routes = config.to_string();
        if !routes.contains("AllowFunnel") && routes.contains(&json!(target).to_string()) {
            return Err("cleanup".into());
        }
    }
    Err("sharing".into())
}

pub fn inspect(marker: &Path) -> Result<Value, String> {
    let s = status()?;
    let previous = load(marker);
    for kind in ["serve", "funnel"] {
        let config = query(&[kind, "status", "--json"])?;
        check_routes(&config, &previous)?;
    }
    Ok(s)
}

pub fn identity(info: &Value) -> Value {
    json!({"node":info["node"],"host":info["host"],"login":info["login"],"network":info["network"],"user":info["user"]})
}

pub fn headers(h: &HeaderMap, identity: &Value, ws: bool) -> Result<IpAddr, String> {
    let one = |key: &str| -> Result<&str, String> {
        ensure(
            h.get_all(key).iter().count() == 1,
            "Missing or multiple headers.",
        )?;
        h.get(key).unwrap().to_str().map_err(err)
    };
    let host = format!("{}:8443", string(&identity["host"])?);
    ensure(
        one("host")? == host && one("tailscale-user-login")? == identity["login"],
        "Wrong host or user.",
    )?;
    if ws || h.contains_key("origin") {
        ensure(one("origin")? == format!("https://{host}"), "Wrong origin.")?;
    }
    let ip = one("x-forwarded-for")?.parse::<IpAddr>().map_err(err)?;
    ensure(!ip.is_loopback() && !ip.is_unspecified(), "Wrong address.")?;
    Ok(ip)
}

fn peer(expected: &Value, current: &Value, ip: IpAddr, who: &Value) -> Result<Value, String> {
    ensure(identity(current) == *expected, "Tailscale account changed.")?;
    let address = ip.to_string();
    let phone = current["phones"]
        .as_array()
        .and_then(|phones| {
            phones.iter().find(|p| {
                p["ips"]
                    .as_array()
                    .is_some_and(|ips| ips.iter().any(|v| v == &address))
            })
        })
        .ok_or("Unknown phone.")?;
    ensure(
        who["Node"]["StableID"] == phone["id"]
            && who["Node"]["User"] == expected["user"]
            && who["UserProfile"]["LoginName"] == expected["login"],
        "Device verification failed.",
    )?;
    Ok(phone.clone())
}

pub async fn verify(expected: Value, ip: IpAddr) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || {
        peer(
            &expected,
            &status()?,
            ip,
            &query(&["whois", "--json", &ip.to_string()])?,
        )
    })
    .await
    .map_err(err)?
}

// stdout is an inherited duplicate of the listener. Never write to it.
// The supervisor keeps the port reserved even if the desktop process dies.
pub fn supervise(port: u16) {
    use std::os::fd::FromRawFd;
    // Only the parent can supply this already-bound socket.
    let fd = unsafe { libc::dup(libc::STDOUT_FILENO) };
    if fd < 0 {
        return;
    }
    let inherited = unsafe { TcpListener::from_raw_fd(fd) };
    if !inherited
        .local_addr()
        .is_ok_and(|a| a.ip().is_loopback() && a.port() == port)
    {
        return;
    }
    drop(inherited);
    let target = format!("http://127.0.0.1:{port}");
    let Ok(program) = cli() else { return };
    let Ok(mut serve) = tailscale_command(&program, &["serve", "--https=8443", &target])
        .stdout(Stdio::null())
        .spawn()
    else {
        return;
    };
    let (tx, rx) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let _ = std::io::stdin().read(&mut [0]);
        let _ = tx.send(());
    });
    loop {
        if serve.try_wait().ok().flatten().is_some() {
            reserve(&target);
            return;
        }
        if rx.recv_timeout(Duration::from_millis(300)).is_ok() {
            unsafe {
                libc::kill(serve.id() as i32, libc::SIGTERM);
            }
            let _ = serve.wait();
            reserve(&target);
            return;
        }
    }
}

fn reserve(target: &str) {
    loop {
        if let Ok(info) = query(&["serve", "status", "--json"]) {
            if !info.to_string().contains(target) {
                return;
            }
        }
        thread::sleep(Duration::from_secs(2));
    }
}

pub fn start(s: &Arc<Service>, listener: &TcpListener) -> Result<(), String> {
    let port = listener.local_addr().map_err(setup_error)?.port();
    let target = format!("http://127.0.0.1:{port}");
    let socket: OwnedFd = listener.try_clone().map_err(setup_error)?.into();
    let record = s.dir.join("route.json");
    save(
        &record,
        &json!({"target":target,"identity":s.identity,"pid":std::process::id(),"port":8443}),
    )?;
    let mut child = Command::new(std::env::current_exe().map_err(setup_error)?)
        .args(["--phone-supervisor", &port.to_string()])
        .stdin(Stdio::piped())
        .stdout(Stdio::from(socket))
        .spawn()
        .map_err(setup_error)?;
    let hold = listener.try_clone().map_err(setup_error)?;
    let service = s.clone();
    thread::spawn(move || {
        let mut ready = false;
        let start = Instant::now();
        let reason = loop {
            if service.off() {
                break "disconnected".into();
            }
            if !matches!(child.try_wait(), Ok(None)) {
                break "disconnected".into();
            }
            if !ready || start.elapsed().as_secs() % 10 == 0 {
                let routes = match query(&["serve", "status", "--json"]) {
                    Ok(routes) => routes,
                    Err(reason) => break reason,
                };
                let config = routes.to_string();
                if config.contains("AllowFunnel") {
                    break "sharing".into();
                }
                let current = match status() {
                    Ok(current) => current,
                    Err(reason) => break reason,
                };
                if identity(&current) != service.identity {
                    break "binding".into();
                }
                if config.contains(&target) {
                    if !ready {
                        ready = true;
                        service.connected();
                    }
                } else if ready || start.elapsed().as_secs() > 15 {
                    break "disconnected".into();
                }
            }
            thread::sleep(Duration::from_millis(500));
        };
        service.interrupted(reason);
        drop(child.stdin.take());
        let _ = child.wait();
        reserve(&target);
        if load(&record)["target"] == target {
            let _ = std::fs::remove_file(record);
        }
        drop(hold);
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn force_cli_mode_for_queries_and_serve() {
        for args in [
            &["status", "--json"][..],
            &["serve", "--https=8443", "http://127.0.0.1:4321"],
        ] {
            let command = tailscale_command(Path::new("tailscale"), args);
            assert!(command.get_envs().any(|(key, value)| {
                key == "TAILSCALE_BE_CLI" && value == Some(std::ffi::OsStr::new("1"))
            }));
        }
    }

    #[test]
    fn compare_tailscale_versions_numerically() {
        for v in ["1.106.4", "1.106.4-t123", "1.106.10", "1.110.0", "2.0.0"] {
            assert!(supported_version(v), "{v}");
        }
        for v in [
            "1.106.3",
            "1.99.9",
            "1.106.3-build",
            "",
            "unknown",
            "1.110",
            "1.110.",
            "2.x.0",
            "1.110.1.1",
            "v2.0.0",
            "1.+110.0",
            "4294967296.0.0",
        ] {
            assert!(!supported_version(v), "{v}");
        }
    }
    fn fixture() -> (HeaderMap, Value) {
        let mut h = HeaderMap::new();
        for (key, value) in [
            ("host", "mac.example.ts.net:8443"),
            ("origin", "https://mac.example.ts.net:8443"),
            ("x-forwarded-for", "100.101.10.1"),
            ("tailscale-user-login", "user@example.org"),
        ] {
            h.insert(key, value.parse().unwrap());
        }
        (
            h,
            json!({"host":"mac.example.ts.net","login":"user@example.org","phone":{"ips":["100.101.10.1","fd7a:115c:a1e0::1"]}}),
        )
    }
    #[test]
    fn wait_for_our_route_to_close_without_suggesting_a_settings_change() {
        let ours = json!({"target":"http://127.0.0.1:4321"});
        let mut config = json!({"Web":{"host:8443":{"Handlers":{"/":{"Proxy":ours["target"]}}}}});
        assert_eq!(check_routes(&config, &ours).unwrap_err(), "cleanup");
        assert_eq!(check_routes(&config, &Value::Null).unwrap_err(), "sharing");
        let other = json!({"target":"http://127.0.0.1:432"});
        assert_eq!(check_routes(&config, &other).unwrap_err(), "sharing");
        config["AllowFunnel"] = json!({"host:8443":true});
        assert_eq!(check_routes(&config, &ours).unwrap_err(), "sharing");
        assert!(check_routes(&json!({}), &ours).is_ok());
    }
    #[test]
    fn require_one_phone_address_and_exact_origin() {
        let (mut h, s) = fixture();
        assert!(headers(&h, &s, true).is_ok());
        let mut opaque = h.clone();
        opaque.insert("origin", "null".parse().unwrap());
        assert!(headers(&opaque, &s, true).is_err());
        h.insert("x-forwarded-for", "fd7a:115c:a1e0::1".parse().unwrap());
        assert!(headers(&h, &s, true).is_ok());
        for key in ["host", "origin", "x-forwarded-for", "tailscale-user-login"] {
            let (mut h, s) = fixture();
            let original = h.get(key).unwrap().clone();
            h.append(key, original);
            assert!(headers(&h, &s, true).is_err());
            h.remove(key);
            assert!(headers(&h, &s, true).is_err());
        }
        for value in ["invalid", "100.101.10.1, 100.101.10.1", "127.0.0.1"] {
            h.insert("x-forwarded-for", value.parse().unwrap());
            assert!(headers(&h, &s, true).is_err());
        }
        let (mut h, s) = fixture();
        h.insert("origin", "https://mac.example.ts.net".parse().unwrap());
        assert!(headers(&h, &s, true).is_err());
    }
    #[test]
    fn identify_scanner_without_selecting_a_phone() {
        let raw = json!({"Version":"1.106.4", "BackendState":"Running",
        "Self":{"UserID":1,"DNSName":"desk.example.ts.net.","ID":"desk"},
        "CurrentTailnet":{"StableID":"net","MagicDNSEnabled":true},
        "CertDomains":["desk.example.ts.net"],"User":{"1":{"LoginName":"alice"}},
        "Peer":{
          "a":{"ID":"a","OS":"iOS","Online":true,"UserID":1,"TailscaleIPs":["100.101.10.1"]},
          "b":{"ID":"b","OS":"android","Online":true,"UserID":1,"TailscaleIPs":["100.101.10.2"]},
          "c":{"ID":"c","OS":"iOS","Online":true,"UserID":2},
          "d":{"ID":"d","OS":"iOS","Online":true,"UserID":1,"Tags":["tag:work"]},
          "e":{"ID":"e","OS":"iOS","Online":false,"UserID":1}
        }});
        let current = read_status(&raw).unwrap();
        assert_eq!(current["phones"].as_array().unwrap().len(), 2);
        let account = identity(&current);
        let mut who = json!({"Node":{"StableID":"b","User":1},"UserProfile":{"LoginName":"alice"}});
        let ip = "100.101.10.2".parse().unwrap();
        assert_eq!(peer(&account, &current, ip, &who).unwrap()["id"], "b");
        assert!(peer(&account, &current, "100.101.10.1".parse().unwrap(), &who).is_err());
        who["Node"]["User"] = json!(2);
        assert!(peer(&account, &current, ip, &who).is_err());
        for (field, value, step) in [
            ("BackendState", json!("Stopped"), "connect"),
            ("Version", json!("1.106.3"), "update"),
            ("Version", json!("unavailable"), "update"),
            ("Self", json!({}), "busy"),
            ("CurrentTailnet", json!({"MagicDNSEnabled":true}), "busy"),
            ("CurrentTailnet", json!({}), "dns"),
            ("CertDomains", json!([]), "https"),
        ] {
            let mut missing = raw.clone();
            missing[field] = value;
            assert_eq!(read_status(&missing).unwrap_err(), step);
        }
    }
    #[test]
    #[ignore = "Requires the connected Mac and iPhone. Reads identity only."]
    fn installed_tailscale_identity() {
        let s = status().unwrap();
        let peer = &s["phones"][0];
        let who = identity(&s);
        let rt = tokio::runtime::Runtime::new().unwrap();
        for address in peer["ips"].as_array().unwrap() {
            rt.block_on(verify(
                who.clone(),
                address.as_str().unwrap().parse().unwrap(),
            ))
            .unwrap();
        }
    }
}
