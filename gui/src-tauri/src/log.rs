//! The app log: `~/.mash/logs/mash.log`.
//!
//! The shell writes app starts and quits, backend starts and exits, all
//! backend and worker stderr, Rust panics, and errors that the window reports.
//! Each line has a local time stamp and a source: `[app]`, `[backend]`, or
//! `[window]`. When the file is larger than MAX_BYTES, it becomes `mash.log.1`,
//! and the earlier `mash.log.1` becomes `mash.log.2`.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_BYTES: u64 = 5 * 1024 * 1024;
const KEEP: u32 = 2;
/// Longest text of one entry. Longer text is cut.
const MAX_ENTRY: usize = 32 * 1024;

pub struct Log {
    path: PathBuf,
    file: Mutex<Option<(File, u64)>>,
}

static LOG: OnceLock<Log> = OnceLock::new();

/// Return the log path for a home directory.
pub fn path_in(home: &Path) -> PathBuf {
    home.join(".mash").join("logs").join("mash.log")
}

/// Open the global log. Call it one time, before other log calls.
pub fn init(path: PathBuf) -> &'static Log {
    LOG.get_or_init(|| Log::new(path))
}

/// Write one entry to the global log. Does nothing before `init`.
pub fn write(source: &str, text: &str) {
    if let Some(log) = LOG.get() {
        log.write(source, text);
    }
}

pub fn global() -> Option<&'static Log> {
    LOG.get()
}

fn create_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

fn open_append(path: &Path) -> std::io::Result<(File, u64)> {
    if let Some(dir) = path.parent() {
        create_dir(dir)?;
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path)?;
    let size = file.metadata()?.len();
    Ok((file, size))
}

/// Format one entry. Each text line gets the time and the source, so that
/// `grep` shows complete lines.
pub fn format_entry(time: &str, source: &str, text: &str) -> String {
    let mut text = text.trim_end();
    let mut cut = false;
    if text.len() > MAX_ENTRY {
        let mut end = MAX_ENTRY;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text = &text[..end];
        cut = true;
    }
    let mut out = String::new();
    for line in text.lines() {
        out.push_str(&format!("{time} [{source}] {line}\n"));
    }
    if text.is_empty() {
        out.push_str(&format!("{time} [{source}]\n"));
    }
    if cut {
        out.push_str(&format!("{time} [{source}] (The entry is too long. The log keeps the first {MAX_ENTRY} bytes.)\n"));
    }
    out
}

impl Log {
    pub fn new(path: PathBuf) -> Log {
        Log { path, file: Mutex::new(None) }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn rotated(&self, n: u32) -> PathBuf {
        let mut name = self.path.as_os_str().to_owned();
        name.push(format!(".{n}"));
        PathBuf::from(name)
    }

    fn rotate(&self) {
        for n in (1..KEEP).rev() {
            let _ = fs::rename(self.rotated(n), self.rotated(n + 1));
        }
        let _ = fs::rename(&self.path, self.rotated(1));
    }

    pub fn write(&self, source: &str, text: &str) {
        let time = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f").to_string();
        self.write_at(&time, source, text);
    }

    pub fn write_at(&self, time: &str, source: &str, text: &str) {
        let entry = format_entry(time, source, text);
        // A poisoned lock only means that another thread panicked during a
        // write. The log must keep working, also for that panic.
        let mut guard = self.file.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, size)) = guard.as_ref() {
            if size + entry.len() as u64 > MAX_BYTES {
                *guard = None;
                self.rotate();
            }
        }
        if guard.is_none() {
            match open_append(&self.path) {
                Ok(opened) => {
                    *guard = Some(opened);
                    // Another app instance can have filled the file.
                    if guard.as_ref().is_some_and(|(_, size)| size + entry.len() as u64 > MAX_BYTES) {
                        *guard = None;
                        self.rotate();
                        *guard = open_append(&self.path).ok();
                    }
                }
                Err(e) => {
                    eprintln!("Cannot write the mash log {}: {e}", self.path.display());
                    return;
                }
            }
        }
        if let Some((file, size)) = guard.as_mut() {
            if file.write_all(entry.as_bytes()).is_ok() {
                *size += entry.len() as u64;
            } else {
                *guard = None;
            }
        }
    }

    /// Return up to `max_lines` last lines of the log, and earlier lines from
    /// `mash.log.1` if the current file has fewer lines.
    pub fn tail(&self, max_lines: usize) -> String {
        let mut lines = tail_lines(&self.path, max_lines);
        if lines.len() < max_lines {
            let mut earlier = tail_lines(&self.rotated(1), max_lines - lines.len());
            earlier.append(&mut lines);
            lines = earlier;
        }
        lines.join("\n")
    }

    /// Return the last line with the source `[app]`, if any.
    pub fn last_app_line(&self) -> Option<String> {
        tail_lines(&self.path, 2000).into_iter().rev().find(|line| line.contains(" [app] "))
    }
}

/// Read at most the last 2 MB of a file, and return its last lines.
fn tail_lines(path: &Path, max_lines: usize) -> Vec<String> {
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    let start = size.saturating_sub(2 * 1024 * 1024);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut bytes = Vec::new();
    if file.read_to_end(&mut bytes).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<&str> = text.lines().collect();
    if start > 0 && !lines.is_empty() {
        // The first line can start in the middle.
        lines.remove(0);
    }
    let from = lines.len().saturating_sub(max_lines);
    lines[from..].iter().map(|s| s.to_string()).collect()
}

/// Describe how a process stopped, for example "exit code 1" or "signal 6 (SIGABRT)".
pub fn describe_status(status: &std::process::ExitStatus) -> String {
    if let Some(code) = status.code() {
        return format!("exit code {code}");
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            let name = match signal {
                1 => " (SIGHUP)",
                2 => " (SIGINT)",
                6 => " (SIGABRT)",
                9 => " (SIGKILL)",
                10 => " (SIGBUS)",
                11 => " (SIGSEGV)",
                13 => " (SIGPIPE)",
                15 => " (SIGTERM)",
                _ => "",
            };
            return format!("signal {signal}{name}");
        }
    }
    "an unknown status".into()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_log(name: &str) -> (PathBuf, Log) {
        let dir = std::env::temp_dir().join(format!("mash-log-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("logs").join("mash.log");
        (dir, Log::new(path))
    }

    #[test]
    fn each_line_gets_time_and_source() {
        let entry = format_entry("T", "backend", "Traceback:\n  line 1\n\n");
        assert_eq!(entry, "T [backend] Traceback:\nT [backend]   line 1\n");
    }

    #[test]
    fn long_entries_are_cut_at_a_character_boundary() {
        let text = "é".repeat(MAX_ENTRY);
        let entry = format_entry("T", "window", &text);
        assert!(entry.len() < MAX_ENTRY + 200);
        assert!(entry.contains("The entry is too long"));
    }

    #[test]
    fn write_creates_private_folders_and_tail_reads_back() {
        let (dir, log) = temp_log("tail");
        log.write_at("T1", "app", "Started");
        log.write_at("T2", "backend", "one\ntwo");
        assert_eq!(log.tail(2), "T2 [backend] one\nT2 [backend] two");
        assert_eq!(log.last_app_line().as_deref(), Some("T1 [app] Started"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(log.path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            let mode = fs::metadata(log.path().parent().unwrap()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_full_file_rotates_and_keeps_two_old_files() {
        let (dir, log) = temp_log("rotate");
        let big = "x".repeat(MAX_ENTRY - 10);
        let per_entry = format_entry("T", "app", &big).len() as u64;
        let entries = (MAX_BYTES / per_entry) as usize + 1;
        for _ in 0..(entries * 3 + 1) {
            log.write_at("T", "app", &big);
        }
        log.write_at("T", "app", "last");
        assert!(log.path().exists());
        assert!(log.rotated(1).exists());
        assert!(log.rotated(2).exists());
        assert!(!log.rotated(3).exists());
        assert!(fs::metadata(log.path()).unwrap().len() <= MAX_BYTES);
        assert!(log.tail(1).ends_with("T [app] last"));
        fs::remove_dir_all(dir).unwrap();
    }
}
