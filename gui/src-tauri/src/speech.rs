//! Native macOS Apple Speech Recognition (`Speech.framework` + `AVAudioEngine`) streaming bridge.

use serde::Serialize;
use tauri::AppHandle;

#[cfg(target_os = "macos")]
const STREAM_STOP_TIMEOUT_SECONDS: i32 = 15;

#[derive(Clone, Debug, Serialize)]
pub struct AppleSpeechStreamStart {
    pub on_device: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct AppleSpeechResult {
    pub text: String,
    pub provider: &'static str,
    pub model: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct SpeechPartialPayload {
    pub session_id: u64,
    pub text: String,
    pub is_final: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct SpeechErrorPayload {
    pub session_id: u64,
    pub error: String,
}

/// One recognition callback snapshot from `SFSpeechRecognizer`.
#[derive(Clone, Debug)]
pub struct SpeechResultUpdate<'a> {
    pub text: &'a str,
    pub is_final: bool,
    pub first_timestamp: Option<f64>,
    pub last_end_timestamp: Option<f64>,
    pub has_finalized_signal: bool,
    pub now_ms: u64,
}

/// Outcome of one accumulator update, logged without user text for debugging.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AccumulatorAction {
    EmptyIgnored,
    EmptyFinal,
    FullReemitCollapsed,
    Updated,
    Committed(&'static str),
}

impl AccumulatorAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::EmptyIgnored => "empty_ignored",
            Self::EmptyFinal => "empty_final",
            Self::FullReemitCollapsed => "full_reemit_collapsed",
            Self::Updated => "updated",
            Self::Committed(rule) => rule,
        }
    }
}

/// Accumulates multiple utterances emitted across pauses during a single
/// `SFSpeechAudioBufferRecognitionRequest` session.
///
/// On macOS 18+, on-device `SFSpeechRecognizer` often resets its active
/// `formattedString` after a pause instead of appending to earlier speech.
/// This accumulator detects utterance resets using Apple's finalization
/// signals (`confidence > 0` / `speechRecognitionMetadata`), empty hypothesis
/// resets, non-overlapping segment timestamps, and text-divergence/collapse
/// checks, while keeping in-place revisions of the current utterance intact.
#[derive(Clone, Debug, Default)]
pub struct SpeechTranscriptAccumulator {
    committed: Vec<String>,
    committed_first_ts: Option<f64>,
    current: String,
    current_first_ts: Option<f64>,
    current_last_end_ts: Option<f64>,
    current_finalized: bool,
    saw_empty_reset: bool,
    last_non_empty_ms: Option<u64>,
}

fn normalized_words(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut buf = String::new();
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                buf.push(lower);
            }
        } else if ch == '\'' || ch == '\u{2019}' {
            // Keep contractions like "don't" / "let's" as one token.
        } else if !buf.is_empty() {
            words.push(std::mem::take(&mut buf));
        }
    }
    if !buf.is_empty() {
        words.push(buf);
    }
    words
}

fn words_start_with(haystack: &[String], prefix: &[String]) -> bool {
    !prefix.is_empty() && haystack.len() >= prefix.len() && haystack[..prefix.len()] == prefix[..]
}

fn shares_utterance_prefix(cur_words: &[String], inc_words: &[String]) -> bool {
    if cur_words.is_empty() || inc_words.is_empty() {
        return false;
    }
    if cur_words[0] == inc_words[0] {
        return true;
    }
    // Allow revision of the very first word when the second word still matches
    // (for example, "The fix is" -> "This fix is" or "A test" -> "The test").
    if cur_words.len() >= 2 && inc_words.len() >= 2 && cur_words[1] == inc_words[1] {
        return true;
    }
    if cur_words.len() >= 2 && cur_words[1] == inc_words[0] && inc_words.len() >= cur_words.len().saturating_sub(1) {
        return true;
    }
    if inc_words.len() >= 2 && inc_words[1] == cur_words[0] && inc_words.len() >= cur_words.len() {
        return true;
    }
    false
}

fn continues_committed_current(cur_words: &[String], rest: &[String]) -> bool {
    if cur_words.is_empty() {
        return true;
    }
    if rest.len() < cur_words.len() {
        return false;
    }
    if cur_words[0] == rest[0] {
        return true;
    }
    cur_words.len() >= 2 && rest.len() >= 2 && cur_words[1] == rest[1]
}

fn looks_like_numeric_formatting_rewrite(text: &str) -> bool {
    text.chars().any(|c| c.is_ascii_digit() || matches!(c, '$' | '%' | '€' | '£'))
}

impl SpeechTranscriptAccumulator {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn combined_text(&self) -> String {
        let mut out = String::new();
        for piece in &self.committed {
            let trimmed = piece.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(trimmed);
        }
        let cur = self.current.trim();
        if !cur.is_empty() {
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(cur);
        }
        out
    }

    fn commit_current(&mut self) {
        let cur = self.current.trim().to_string();
        if !cur.is_empty() {
            if self.committed.is_empty() {
                self.committed_first_ts = self.current_first_ts;
            }
            self.committed.push(cur);
        }
        self.current.clear();
        self.current_first_ts = None;
        self.current_last_end_ts = None;
        self.current_finalized = false;
        self.saw_empty_reset = false;
    }

    pub fn committed_count(&self) -> usize {
        self.committed.len()
    }

    /// Process one recognition callback and return the full accumulated text.
    /// Returns `None` if nothing non-empty should be emitted yet (for example,
    /// an intermediate empty-hypothesis reset during a pause).
    #[cfg(test)]
    pub fn push(&mut self, update: SpeechResultUpdate<'_>) -> Option<String> {
        self.push_with_action(update).0
    }

    /// Process one recognition callback and return the full accumulated text
    /// alongside the action taken (for privacy-safe diagnostic logging).
    pub fn push_with_action(
        &mut self,
        update: SpeechResultUpdate<'_>,
    ) -> (Option<String>, AccumulatorAction) {
        let trimmed = update.text.trim();
        let has_valid_ts = match (update.first_timestamp, update.last_end_timestamp) {
            (Some(start), Some(end)) => {
                start.is_finite() && end.is_finite() && start >= 0.0 && end > 0.0 && end >= start
            }
            _ => false,
        };
        let valid_first_ts = if has_valid_ts {
            update.first_timestamp
        } else {
            None
        };
        let valid_last_end_ts = if has_valid_ts {
            update.last_end_timestamp
        } else {
            None
        };

        if trimmed.is_empty() {
            if !self.current.is_empty() && !update.is_final {
                self.saw_empty_reset = true;
            }
            if update.is_final {
                let full = self.combined_text();
                return (Some(full), AccumulatorAction::EmptyFinal);
            }
            return (None, AccumulatorAction::EmptyIgnored);
        }

        let inc_words = normalized_words(trimmed);

        // If Apple ever re-emits the entire cumulative transcript (including
        // already-committed utterances AND the active utterance after them),
        // collapse cleanly without duplicating. Require continuation of
        // `current` plus non-contradicting timestamps (and either `is_final` or
        // a matching session-start timestamp) so a post-pause utterance that
        // begins with the same word(s) as `committed` never deletes earlier speech.
        if !self.committed.is_empty() {
            let committed_joined = self.committed.join(" ");
            let committed_words = normalized_words(&committed_joined);
            if words_start_with(&inc_words, &committed_words) {
                let cur_words = normalized_words(&self.current);
                let rest = &inc_words[committed_words.len()..];
                let continues_current = continues_committed_current(&cur_words, rest);
                let timestamp_proves_full_span = match (self.committed_first_ts, valid_first_ts) {
                    (Some(a), Some(b)) => (b - a).abs() < 0.3,
                    _ => false,
                };
                let timestamp_contradicts_full_span = match (self.committed_first_ts, valid_first_ts) {
                    (Some(a), Some(b)) => (b - a).abs() >= 0.3,
                    _ => false,
                };
                if continues_current
                    && !timestamp_contradicts_full_span
                    && (update.is_final || timestamp_proves_full_span)
                {
                    self.committed.clear();
                    self.committed_first_ts = None;
                    self.current = trimmed.to_string();
                    self.current_first_ts = valid_first_ts;
                    self.current_last_end_ts = valid_last_end_ts;
                    self.current_finalized = update.has_finalized_signal;
                    self.saw_empty_reset = false;
                    self.last_non_empty_ms = Some(update.now_ms);
                    return (Some(self.combined_text()), AccumulatorAction::FullReemitCollapsed);
                }
            }
        }

        let mut action = AccumulatorAction::Updated;

        if !self.current.is_empty() {
            let cur_words = normalized_words(&self.current);
            let is_exact_extension = words_start_with(&inc_words, &cur_words);
            let shares_prefix = is_exact_extension || shares_utterance_prefix(&cur_words, &inc_words);
            let elapsed_ms = self
                .last_non_empty_ms
                .map(|prev| update.now_ms.saturating_sub(prev))
                .unwrap_or(0);

            let timestamp_jumped = match (self.current_first_ts, self.current_last_end_ts, valid_first_ts) {
                (Some(cur_start), Some(cur_end), Some(inc_start)) => {
                    inc_start >= cur_end - 0.1 && inc_start > cur_start + 0.25
                }
                _ => false,
            };

            let timestamp_reset_backwards = match (self.current_first_ts, self.current_last_end_ts, valid_last_end_ts) {
                (Some(cur_start), Some(cur_end), Some(inc_end)) => {
                    cur_end > cur_start + 0.4 && inc_end + 0.4 < cur_end && !shares_prefix
                }
                _ => false,
            };

            let finalized_then_new = self.current_finalized
                && !is_exact_extension
                && (!shares_prefix
                    || inc_words.len() < cur_words.len()
                    || timestamp_jumped
                    || (!update.has_finalized_signal && elapsed_ms >= 700));

            let empty_gap_reset = self.saw_empty_reset && !is_exact_extension;

            let numeric_rewrite = elapsed_ms < 700
                && cur_words.len() <= 2
                && looks_like_numeric_formatting_rewrite(trimmed);

            let text_diverged = !shares_prefix
                && !numeric_rewrite
                && (cur_words.len() >= 2 || elapsed_ms >= 700);

            let sharp_word_collapse =
                cur_words.len() >= 3 && inc_words.len() <= 2 && inc_words.len() * 2 <= cur_words.len();

            let commit_rule = if finalized_then_new {
                Some("commit:finalized_then_new")
            } else if empty_gap_reset {
                Some("commit:empty_gap_reset")
            } else if timestamp_jumped {
                Some("commit:timestamp_jumped")
            } else if timestamp_reset_backwards {
                Some("commit:timestamp_reset_backwards")
            } else if text_diverged {
                Some("commit:text_diverged")
            } else if sharp_word_collapse {
                Some("commit:sharp_word_collapse")
            } else {
                None
            };

            if let Some(rule) = commit_rule {
                self.commit_current();
                action = AccumulatorAction::Committed(rule);
            }
        }

        self.current = trimmed.to_string();
        if valid_first_ts.is_some() {
            self.current_first_ts = valid_first_ts;
        }
        if valid_last_end_ts.is_some() {
            self.current_last_end_ts = valid_last_end_ts;
        }
        if update.has_finalized_signal {
            self.current_finalized = true;
        }
        self.saw_empty_reset = false;
        self.last_non_empty_ms = Some(update.now_ms);

        (Some(self.combined_text()), action)
    }
}

#[cfg(target_os = "macos")]
mod ffi {
    use std::ffi::{c_char, c_int, CStr};
    use std::sync::{Mutex, OnceLock};
    use std::time::{SystemTime, UNIX_EPOCH};

    use tauri::{AppHandle, Emitter};

    use super::{
        AccumulatorAction, AppleSpeechResult, AppleSpeechStreamStart, SpeechErrorPayload,
        SpeechPartialPayload, SpeechResultUpdate, SpeechTranscriptAccumulator,
    };

    type ResultCallback = extern "C" fn(
        session_id: u64,
        text: *const c_char,
        is_final: bool,
        segment_count: u32,
        first_timestamp: f64,
        last_end_timestamp: f64,
        has_finalized_signal: bool,
    );
    type ErrorCallback = extern "C" fn(session_id: u64, error: *const c_char);

    #[repr(C)]
    struct MashAppleSpeechStreamStartResult {
        ok: bool,
        on_device: bool,
        error: *mut c_char,
    }

    #[repr(C)]
    struct MashAppleSpeechResult {
        text: *mut c_char,
        error: *mut c_char,
        model: *mut c_char,
    }

    extern "C" {
        fn mash_apple_speech_stream_start(
            session_id: u64,
            on_result: ResultCallback,
            on_error: ErrorCallback,
        ) -> MashAppleSpeechStreamStartResult;
        fn mash_apple_speech_stream_start_free(result: MashAppleSpeechStreamStartResult);
        fn mash_apple_speech_stream_stop(
            session_id: u64,
            timeout_seconds: c_int,
        ) -> MashAppleSpeechResult;
        fn mash_apple_speech_stream_cancel(session_id: u64);
        fn mash_apple_speech_free(result: MashAppleSpeechResult);
    }

    struct ActiveAccumulator {
        session_id: u64,
        accumulator: SpeechTranscriptAccumulator,
    }

    fn app_slot() -> &'static Mutex<Option<AppHandle>> {
        static APP: OnceLock<Mutex<Option<AppHandle>>> = OnceLock::new();
        APP.get_or_init(|| Mutex::new(None))
    }

    fn accumulator_slot() -> &'static Mutex<Option<ActiveAccumulator>> {
        static ACC: OnceLock<Mutex<Option<ActiveAccumulator>>> = OnceLock::new();
        ACC.get_or_init(|| Mutex::new(None))
    }

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    fn set_app(app: AppHandle) {
        if let Ok(mut guard) = app_slot().lock() {
            *guard = Some(app);
        }
    }

    fn emit_app() -> Option<AppHandle> {
        app_slot().lock().ok().and_then(|guard| guard.clone())
    }

    fn reset_accumulator(session_id: u64) {
        if let Ok(mut guard) = accumulator_slot().lock() {
            *guard = Some(ActiveAccumulator {
                session_id,
                accumulator: SpeechTranscriptAccumulator::new(),
            });
        }
    }

    fn take_accumulated_text(session_id: u64) -> String {
        if let Ok(mut guard) = accumulator_slot().lock() {
            if guard.as_ref().is_some_and(|a| a.session_id == session_id) {
                return guard.take().map(|a| a.accumulator.combined_text()).unwrap_or_default();
            }
        }
        String::new()
    }

    fn clear_accumulator(session_id: u64) {
        if let Ok(mut guard) = accumulator_slot().lock() {
            if session_id == 0 || guard.as_ref().is_some_and(|a| a.session_id == session_id) {
                *guard = None;
            }
        }
    }

    extern "C" fn on_result(
        session_id: u64,
        text_ptr: *const c_char,
        is_final: bool,
        segment_count: u32,
        first_timestamp: f64,
        last_end_timestamp: f64,
        has_finalized_signal: bool,
    ) {
        if text_ptr.is_null() {
            return;
        }
        // SAFETY: `text_ptr` is a valid null-terminated UTF-8 string for the duration of the callback.
        let raw_text = unsafe { CStr::from_ptr(text_ptr).to_string_lossy().into_owned() };
        let update = SpeechResultUpdate {
            text: &raw_text,
            is_final,
            first_timestamp: if segment_count > 0 && first_timestamp >= 0.0 {
                Some(first_timestamp)
            } else {
                None
            },
            last_end_timestamp: if segment_count > 0 && last_end_timestamp >= 0.0 {
                Some(last_end_timestamp)
            } else {
                None
            },
            has_finalized_signal,
            now_ms: now_ms(),
        };

        let outcome = accumulator_slot().lock().ok().and_then(|mut guard| {
            let active = guard.as_mut()?;
            if active.session_id != session_id {
                return None;
            }
            let (emitted, action) = active.accumulator.push_with_action(update);
            let committed_count = active.accumulator.committed_count();
            Some((emitted, action, committed_count))
        });

        if let Some((emitted, action, committed_count)) = outcome {
            if action != AccumulatorAction::Updated || is_final {
                let text_chars = raw_text.chars().count();
                let out_chars = emitted.as_ref().map_or(0, |s| s.chars().count());
                // Privacy-safe diagnostic trace for state transitions and final callbacks (never user speech).
                crate::log::write(
                    "speech",
                    &format!(
                        "session={session_id} chars={text_chars} segs={segment_count} ts={first_timestamp:.2}..{last_end_timestamp:.2} fin_sig={has_finalized_signal} is_final={is_final} action={} committed={committed_count} out_chars={out_chars}",
                        action.as_str()
                    ),
                );
            }
            if let Some(combined) = emitted {
                if let Some(app) = emit_app() {
                    let _ = app.emit(
                        "speech://partial",
                        SpeechPartialPayload {
                            session_id,
                            text: combined,
                            is_final,
                        },
                    );
                }
            }
        }
    }

    extern "C" fn on_error(session_id: u64, err_ptr: *const c_char) {
        if err_ptr.is_null() {
            return;
        }
        clear_accumulator(session_id);
        // SAFETY: `err_ptr` is a valid null-terminated UTF-8 string for the duration of the callback.
        let error = unsafe { CStr::from_ptr(err_ptr).to_string_lossy().into_owned() };
        if let Some(app) = emit_app() {
            let _ = app.emit("speech://error", SpeechErrorPayload { session_id, error });
        }
    }

    pub fn start_stream(app: AppHandle, session_id: u64) -> Result<AppleSpeechStreamStart, String> {
        set_app(app);
        reset_accumulator(session_id);
        // SAFETY: callbacks are static `extern "C"` functions; `mash_apple_speech_stream_start_free`
        // releases any error string allocated by `mash_apple_speech_stream_start`.
        let raw = unsafe { mash_apple_speech_stream_start(session_id, on_result, on_error) };
        let result = unsafe {
            if !raw.ok || !raw.error.is_null() {
                clear_accumulator(session_id);
                let err = if raw.error.is_null() {
                    "Cannot start Apple Speech Recognition.".to_string()
                } else {
                    CStr::from_ptr(raw.error).to_string_lossy().into_owned()
                };
                Err(err)
            } else {
                Ok(AppleSpeechStreamStart {
                    on_device: raw.on_device,
                })
            }
        };
        unsafe { mash_apple_speech_stream_start_free(raw) };
        result
    }

    pub fn stop_stream(session_id: u64, timeout_seconds: i32) -> Result<AppleSpeechResult, String> {
        // SAFETY: `mash_apple_speech_free` releases all strings allocated by `mash_apple_speech_stream_stop`.
        let raw = unsafe { mash_apple_speech_stream_stop(session_id, timeout_seconds) };
        let accumulated = take_accumulated_text(session_id);
        let result = unsafe {
            if !raw.error.is_null() && accumulated.is_empty() {
                let err = CStr::from_ptr(raw.error).to_string_lossy().into_owned();
                Err(err)
            } else {
                let model = if raw.model.is_null() {
                    "Apple Speech".to_string()
                } else {
                    CStr::from_ptr(raw.model).to_string_lossy().into_owned()
                };
                Ok(AppleSpeechResult {
                    text: accumulated,
                    provider: "apple_speech",
                    model,
                })
            }
        };
        unsafe { mash_apple_speech_free(raw) };
        let (ok, out_chars) = match &result {
            Ok(res) => (true, res.text.chars().count()),
            Err(_) => (false, 0),
        };
        crate::log::write(
            "speech",
            &format!("session={session_id} action=stop ok={ok} out_chars={out_chars}"),
        );
        result
    }

    pub fn cancel_stream(session_id: u64) {
        clear_accumulator(session_id);
        // SAFETY: thread-safe cancellation in Objective-C; no-op if no matching session is active.
        unsafe { mash_apple_speech_stream_cancel(session_id) };
    }
}

#[cfg(target_os = "macos")]
pub fn start_apple_speech_stream(
    app: AppHandle,
    session_id: u64,
) -> Result<AppleSpeechStreamStart, String> {
    ffi::start_stream(app, session_id)
}

#[cfg(not(target_os = "macos"))]
pub fn start_apple_speech_stream(
    _app: AppHandle,
    _session_id: u64,
) -> Result<AppleSpeechStreamStart, String> {
    Err("Apple Speech is available only on macOS.".into())
}

#[cfg(target_os = "macos")]
pub fn stop_apple_speech_stream(session_id: u64) -> Result<AppleSpeechResult, String> {
    ffi::stop_stream(session_id, STREAM_STOP_TIMEOUT_SECONDS)
}

#[cfg(not(target_os = "macos"))]
pub fn stop_apple_speech_stream(_session_id: u64) -> Result<AppleSpeechResult, String> {
    Err("Apple Speech is available only on macOS.".into())
}

#[cfg(target_os = "macos")]
pub fn cancel_apple_speech_stream(session_id: u64) {
    ffi::cancel_stream(session_id);
}

#[cfg(not(target_os = "macos"))]
pub fn cancel_apple_speech_stream(_session_id: u64) {}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_simple(
        acc: &mut SpeechTranscriptAccumulator,
        text: &str,
        now_ms: u64,
        finalized: bool,
        ts: Option<(f64, f64)>,
        is_final: bool,
    ) -> Option<String> {
        acc.push(SpeechResultUpdate {
            text,
            is_final,
            first_timestamp: ts.map(|(a, _)| a),
            last_end_timestamp: ts.map(|(_, b)| b),
            has_finalized_signal: finalized,
            now_ms,
        })
    }

    #[test]
    fn cancel_without_active_session_is_a_safe_noop() {
        cancel_apple_speech_stream(0);
        cancel_apple_speech_stream(999);
    }

    #[test]
    fn stop_without_active_session_returns_error() {
        let err = stop_apple_speech_stream(999).unwrap_err();
        assert!(!err.is_empty());
    }

    #[test]
    fn stream_payloads_serialize_expected_fields() {
        let partial = serde_json::to_value(SpeechPartialPayload {
            session_id: 7,
            text: "hello world".into(),
            is_final: false,
        })
        .unwrap();
        assert_eq!(partial["session_id"], 7);
        assert_eq!(partial["text"], "hello world");
        assert_eq!(partial["is_final"], false);

        let err = serde_json::to_value(SpeechErrorPayload {
            session_id: 7,
            error: "boom".into(),
        })
        .unwrap();
        assert_eq!(err["session_id"], 7);
        assert_eq!(err["error"], "boom");
    }

    #[test]
    fn accumulator_keeps_single_sentence_revisions_without_duplicating() {
        let mut acc = SpeechTranscriptAccumulator::new();
        assert_eq!(push_simple(&mut acc, "Fix", 100, false, None, false).as_deref(), Some("Fix"));
        assert_eq!(push_simple(&mut acc, "Fix two", 250, false, None, false).as_deref(), Some("Fix two"));
        assert_eq!(push_simple(&mut acc, "Fix to", 350, false, None, false).as_deref(), Some("Fix to"));
        assert_eq!(
            push_simple(&mut acc, "Fix the login bug.", 550, true, Some((0.2, 1.4)), true).as_deref(),
            Some("Fix the login bug.")
        );
    }

    #[test]
    fn accumulator_appends_after_pause_with_finalized_signal_even_with_same_first_word() {
        let mut acc = SpeechTranscriptAccumulator::new();
        assert_eq!(
            push_simple(&mut acc, "Fix the login bug", 100, false, None, false).as_deref(),
            Some("Fix the login bug")
        );
        // Apple finalizes utterance 1 with positive confidence / metadata during the pause.
        assert_eq!(
            push_simple(&mut acc, "Fix the login bug.", 600, true, Some((0.2, 1.5)), false).as_deref(),
            Some("Fix the login bug.")
        );
        // User resumes speaking a second sentence starting with the same word "Fix".
        assert_eq!(
            push_simple(&mut acc, "Fix", 2000, false, None, false).as_deref(),
            Some("Fix the login bug. Fix")
        );
        assert_eq!(
            push_simple(&mut acc, "Fix the tests too.", 2600, true, Some((3.1, 4.2)), true).as_deref(),
            Some("Fix the login bug. Fix the tests too.")
        );
    }

    #[test]
    fn accumulator_appends_after_empty_reset_gap_without_flickering_blank() {
        let mut acc = SpeechTranscriptAccumulator::new();
        assert_eq!(
            push_simple(&mut acc, "First sentence.", 100, false, None, false).as_deref(),
            Some("First sentence.")
        );
        // Empty partial during pause does not emit blank text.
        assert_eq!(push_simple(&mut acc, "", 1200, false, None, false), None);
        assert_eq!(acc.combined_text(), "First sentence.");
        // Next spoken phrase appends instead of replacing.
        assert_eq!(
            push_simple(&mut acc, "Second sentence.", 1800, false, None, true).as_deref(),
            Some("First sentence. Second sentence.")
        );
    }

    #[test]
    fn accumulator_appends_on_volatile_pause_reset_with_zero_timestamps() {
        let mut acc = SpeechTranscriptAccumulator::new();
        assert_eq!(
            push_simple(&mut acc, "Check the authentication flow", 100, false, Some((0.0, 0.0)), false).as_deref(),
            Some("Check the authentication flow")
        );
        // After a pause, on-device model resets to a brand-new phrase with zero timestamps and no confidence.
        assert_eq!(
            push_simple(&mut acc, "Then", 1400, false, Some((0.0, 0.0)), false).as_deref(),
            Some("Check the authentication flow Then")
        );
        assert_eq!(
            push_simple(&mut acc, "Then update the docs", 1700, false, Some((0.0, 0.0)), true).as_deref(),
            Some("Check the authentication flow Then update the docs")
        );
    }

    #[test]
    fn accumulator_handles_first_word_revision_and_numeric_formatting_without_splitting() {
        let mut acc = SpeechTranscriptAccumulator::new();
        assert_eq!(push_simple(&mut acc, "The fix is", 100, false, None, false).as_deref(), Some("The fix is"));
        assert_eq!(push_simple(&mut acc, "This fix is ready", 250, false, None, false).as_deref(), Some("This fix is ready"));

        let mut num = SpeechTranscriptAccumulator::new();
        assert_eq!(push_simple(&mut num, "ten dollars", 100, false, None, false).as_deref(), Some("ten dollars"));
        assert_eq!(push_simple(&mut num, "$10", 300, false, None, false).as_deref(), Some("$10"));
    }

    #[test]
    fn accumulator_does_not_duplicate_if_final_result_reemits_full_transcript() {
        let mut acc = SpeechTranscriptAccumulator::new();
        push_simple(&mut acc, "First part.", 100, true, Some((0.1, 1.0)), false);
        assert_eq!(
            push_simple(&mut acc, "Second", 1500, false, Some((2.0, 2.4)), false).as_deref(),
            Some("First part. Second")
        );
        assert_eq!(
            push_simple(&mut acc, "First part. Second part.", 2000, true, Some((0.1, 2.9)), true).as_deref(),
            Some("First part. Second part.")
        );
    }

    #[test]
    fn accumulator_preserves_multiple_pauses_and_empty_final_on_stop() {
        let mut acc = SpeechTranscriptAccumulator::new();
        assert_eq!(
            push_simple(&mut acc, "First sentence.", 100, true, Some((0.0, 0.9)), false).as_deref(),
            Some("First sentence.")
        );
        // Pause, then a second utterance starting with the same word and timestamp jumping from 0.0..0.9 to 2.1..2.8.
        assert_eq!(
            push_simple(&mut acc, "First", 2100, false, Some((2.1, 2.4)), false).as_deref(),
            Some("First sentence. First")
        );
        assert_eq!(
            push_simple(&mut acc, "First check the logs.", 2600, true, Some((2.1, 3.2)), false).as_deref(),
            Some("First sentence. First check the logs.")
        );
        // Another pause, third utterance with zero timestamps, then an empty final callback on Stop.
        assert_eq!(
            push_simple(&mut acc, "Then run tests.", 4500, false, Some((0.0, 0.0)), false).as_deref(),
            Some("First sentence. First check the logs. Then run tests.")
        );
        assert_eq!(
            push_simple(&mut acc, "", 5200, false, None, true).as_deref(),
            Some("First sentence. First check the logs. Then run tests.")
        );
    }

    #[test]
    fn accumulator_keeps_short_committed_utterance_when_next_utterance_starts_with_same_word() {
        let mut acc = SpeechTranscriptAccumulator::new();
        assert_eq!(
            push_simple(&mut acc, "Yes", 100, false, Some((0.0, 0.4)), false).as_deref(),
            Some("Yes")
        );
        assert_eq!(
            push_simple(&mut acc, "Yes.", 400, true, Some((0.0, 0.4)), false).as_deref(),
            Some("Yes.")
        );
        // Pause, then a new utterance starting with the same word "Yes".
        assert_eq!(
            push_simple(&mut acc, "Yes", 3000, false, Some((3.0, 3.3)), false).as_deref(),
            Some("Yes. Yes")
        );
        assert_eq!(
            push_simple(&mut acc, "Yes I", 3300, false, Some((3.0, 3.6)), false).as_deref(),
            Some("Yes. Yes I")
        );
        assert_eq!(
            push_simple(&mut acc, "Yes I agree with you", 3800, false, Some((3.0, 4.5)), false).as_deref(),
            Some("Yes. Yes I agree with you")
        );
        assert_eq!(
            push_simple(&mut acc, "Yes I agree with you.", 4100, true, Some((3.0, 4.5)), true).as_deref(),
            Some("Yes. Yes I agree with you.")
        );
    }

    #[test]
    fn accumulator_keeps_two_word_committed_phrase_when_post_pause_utterance_repeats_it() {
        // Test without timestamps (zero/absent timestamps) so the guard cannot rely on timestamps alone.
        let mut acc = SpeechTranscriptAccumulator::new();
        assert_eq!(
            push_simple(&mut acc, "Okay then.", 100, true, None, false).as_deref(),
            Some("Okay then.")
        );
        assert_eq!(
            push_simple(&mut acc, "Okay", 2000, false, None, false).as_deref(),
            Some("Okay then. Okay")
        );
        assert_eq!(
            push_simple(&mut acc, "Okay then", 2200, false, None, false).as_deref(),
            Some("Okay then. Okay then")
        );
        assert_eq!(
            push_simple(&mut acc, "Okay then let's check", 2600, false, None, false).as_deref(),
            Some("Okay then. Okay then let's check")
        );
        assert_eq!(
            push_simple(&mut acc, "Okay then let's check.", 2900, true, None, true).as_deref(),
            Some("Okay then. Okay then let's check.")
        );
    }
}
