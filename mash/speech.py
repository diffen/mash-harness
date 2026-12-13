"""Speech-to-text configuration and transcription providers.

This module implements speech-to-text transcription for the desktop GUI backend.
Supported providers:
- ``none``: speech-to-text is disabled.
- ``apple_speech``: built-in macOS Apple Speech Recognition (runs natively in
  the macOS desktop app).
- ``azure_mai``: Microsoft Azure Speech Fast Transcription using the
  ``MAI-Transcribe-2.5`` model.

The provider dispatch table is structured so future local providers (such as
Vosk and Faster-Whisper) can plug in alongside cloud providers.
"""
from __future__ import annotations

import base64
import binascii
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid

SPEECH_PROVIDERS = ("none", "apple_speech", "azure_mai")
APPLE_SPEECH_PROVIDER = "apple_speech"
AZURE_MAI_PROVIDER = "azure_mai"
AZURE_MAI_MODEL = "MAI-Transcribe-2.5"
AZURE_MAI_API_VERSION = "2025-10-15"
AZURE_MAI_PATH = "/speechtotext/transcriptions:transcribe"

ALLOWED_SPEECH_KEYS = frozenset({"provider", "endpoint", "api_key", "model"})
ALLOWED_MIME_TYPES = frozenset({
    "audio/wav",
    "audio/wave",
    "audio/x-wav",
    "audio/mpeg",
    "audio/mp3",
    "audio/mp4",
    "audio/m4a",
    "audio/ogg",
    "audio/webm",
    "audio/flac",
})
LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})

MAX_AUDIO_BYTES = 25 * 1024 * 1024
TRANSCRIBE_TIMEOUT_SECONDS = 120
MAX_ERROR_DETAIL_CHARS = 300

_CONTROL_OR_SPACE_RE = re.compile(r"[\x00-\x20\x7f]")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


class SpeechError(ValueError):
    """Speech-to-text configuration or transcription error."""


def default_speech_preferences() -> dict:
    """Return the default public speech-to-text preferences (without secrets)."""
    return {
        "provider": "none",
        "endpoint": "",
        "model": None,
        "has_api_key": False,
    }


def _clean_stored_speech(raw) -> dict:
    """Return a sanitized internal speech dictionary from saved preferences."""
    if not isinstance(raw, dict):
        return {"provider": "none", "endpoint": "", "api_key": "", "model": None}
    provider = raw.get("provider")
    if not isinstance(provider, str) or provider not in SPEECH_PROVIDERS:
        provider = "none"
    endpoint = raw.get("endpoint")
    endpoint = endpoint.strip() if isinstance(endpoint, str) else ""
    api_key = raw.get("api_key")
    api_key = api_key.strip() if isinstance(api_key, str) else ""

    # Recover saved MAI-Transcribe-2.5 credentials if an earlier preview wrote `profiles`.
    raw_profiles = raw.get("profiles")
    if isinstance(raw_profiles, dict):
        p25 = raw_profiles.get(AZURE_MAI_MODEL)
        if isinstance(p25, dict):
            p25_ep = p25.get("endpoint").strip() if isinstance(p25.get("endpoint"), str) else ""
            p25_key = p25.get("api_key").strip() if isinstance(p25.get("api_key"), str) else ""
            if p25_ep or p25_key:
                endpoint = p25_ep
                api_key = p25_key

    if provider == AZURE_MAI_PROVIDER:
        model = AZURE_MAI_MODEL
    else:
        model = None
    return {
        "provider": provider,
        "endpoint": endpoint,
        "api_key": api_key,
        "model": model,
    }


def public_speech_preferences(raw) -> dict:
    """Return the speech-to-text preferences safe to send to a client.

    The raw API key is never returned; ``has_api_key`` reports whether a
    non-empty key is stored.
    """
    stored = _clean_stored_speech(raw)
    return {
        "provider": stored["provider"],
        "endpoint": stored["endpoint"],
        "model": stored["model"],
        "has_api_key": bool(stored["api_key"]),
    }


def validate_endpoint(endpoint: str) -> str:
    """Validate and return a cleaned speech endpoint URL.

    Requires ``https://`` for remote hosts. Allows ``http://`` only for
    loopback hosts (``localhost``, ``127.0.0.1``, ``::1``). Rejects embedded
    credentials, control characters, and whitespace.
    """
    cleaned = endpoint.strip()
    if not cleaned:
        raise SpeechError("Enter an endpoint URL for Azure Speech / MAI.")
    if _CONTROL_OR_SPACE_RE.search(cleaned):
        raise SpeechError("The speech endpoint URL must not contain spaces or control characters.")
    parsed = urllib.parse.urlparse(cleaned)
    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower()
    if scheme not in ("https", "http"):
        raise SpeechError("The speech endpoint URL must start with https://.")
    if not host:
        raise SpeechError("The speech endpoint URL must include a host name.")
    if parsed.username is not None or parsed.password is not None:
        raise SpeechError("The speech endpoint URL must not include a user name or password.")
    if scheme == "http" and host not in LOOPBACK_HOSTS:
        raise SpeechError("The speech endpoint URL must use https://.")
    try:
        _ = parsed.port
    except ValueError as exc:
        raise SpeechError("The speech endpoint URL has an invalid port.") from exc
    return cleaned


def normalize_fast_transcription_endpoint(endpoint: str) -> str:
    """Convert regional ``*.stt.speech.microsoft.com`` URLs to ``*.api.cognitive.microsoft.com``.

    Azure Fast Transcription (``/speechtotext/transcriptions:transcribe``) runs
    on ``https://<region>.api.cognitive.microsoft.com`` (or a custom
    ``*.cognitiveservices.azure.com`` resource endpoint), whereas
    ``*.stt.speech.microsoft.com`` returns 404 for this path.
    """
    cleaned = validate_endpoint(endpoint)
    parsed = urllib.parse.urlparse(cleaned)
    host = (parsed.hostname or "").lower()
    port = parsed.port
    suffix = ".stt.speech.microsoft.com"
    if host.endswith(suffix):
        region = host[: -len(suffix)]
        if region:
            host = f"{region}.api.cognitive.microsoft.com"
    if ":" in host and not host.startswith("["):
        netloc = f"[{host}]"
    else:
        netloc = host
    if port is not None:
        netloc = f"{netloc}:{port}"
    path = parsed.path.rstrip("/")
    if path.endswith(AZURE_MAI_PATH):
        path = path[: -len(AZURE_MAI_PATH)].rstrip("/")
    normalized = urllib.parse.urlunparse((parsed.scheme.lower(), netloc, path, "", "", ""))
    return normalized.rstrip("/")


def merge_speech_preferences(existing_raw, patch, *, platform: str | None = None) -> dict:
    """Validate and merge a ``speech`` update into the stored speech settings.

    Omitting ``endpoint`` or ``api_key`` preserves the existing saved value.
    Passing ``api_key: ""`` clears the saved key.
    """
    if not isinstance(patch, dict):
        raise SpeechError("The speech settings must be an object.")
    unknown = sorted(set(patch) - ALLOWED_SPEECH_KEYS)
    if unknown:
        raise SpeechError(f"Unknown speech setting: {unknown[0]}.")

    current = _clean_stored_speech(existing_raw)
    active_platform = sys.platform if platform is None else platform

    if "provider" in patch:
        provider = patch["provider"]
        if not isinstance(provider, str) or provider not in SPEECH_PROVIDERS:
            allowed = ", ".join(SPEECH_PROVIDERS)
            raise SpeechError(f"The speech provider must be one of: {allowed}.")
    else:
        provider = current["provider"]

    if "endpoint" in patch:
        raw_endpoint = patch["endpoint"]
        if not isinstance(raw_endpoint, str):
            raise SpeechError("The speech endpoint must be text.")
        endpoint = raw_endpoint.strip()
    else:
        endpoint = current["endpoint"]

    if "api_key" in patch:
        raw_key = patch["api_key"]
        if not isinstance(raw_key, str):
            raise SpeechError("The speech API key must be text.")
        api_key = raw_key.strip()
    else:
        api_key = current["api_key"]

    if "model" in patch:
        raw_model = patch["model"]
        if raw_model is not None and not isinstance(raw_model, str):
            raise SpeechError("The speech model must be text or null.")
        model = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else None
    else:
        model = current["model"]

    if provider == AZURE_MAI_PROVIDER:
        endpoint = validate_endpoint(endpoint)
        if not api_key:
            raise SpeechError("Enter an API key for Azure Speech / MAI.")
        if model is None:
            model = AZURE_MAI_MODEL
        elif model != AZURE_MAI_MODEL:
            raise SpeechError(f"Azure Speech / MAI supports only the {AZURE_MAI_MODEL} model.")
    elif provider == APPLE_SPEECH_PROVIDER:
        if active_platform != "darwin":
            raise SpeechError("Apple Speech is available only on macOS.")
        if "endpoint" in patch and endpoint:
            endpoint = validate_endpoint(endpoint)
        if "model" in patch and model is not None:
            raise SpeechError("Apple Speech does not accept a custom model.")
        model = None
    else:
        if "endpoint" in patch and endpoint:
            endpoint = validate_endpoint(endpoint)
        model = None

    return {
        "provider": provider,
        "endpoint": endpoint,
        "api_key": api_key,
        "model": model,
    }


def _safe_filename(filename) -> str:
    if filename is None:
        return "recording.wav"
    if not isinstance(filename, str):
        raise SpeechError("The audio filename must be text.")
    cleaned = _SAFE_FILENAME_RE.sub("_", filename.strip()).strip(".")
    return cleaned[:100] or "recording.wav"


def _validate_mime_type(mime_type) -> str:
    if mime_type is None:
        return "audio/wav"
    if not isinstance(mime_type, str):
        raise SpeechError("The audio MIME type must be text.")
    cleaned = mime_type.split(";", 1)[0].strip().lower()
    if cleaned not in ALLOWED_MIME_TYPES:
        raise SpeechError(f"Unsupported audio MIME type: {cleaned or mime_type}.")
    return cleaned


def decode_audio_base64(audio_b64) -> bytes:
    """Validate and decode base64 audio bytes."""
    if not isinstance(audio_b64, str) or not audio_b64.strip():
        raise SpeechError("Audio data is required for transcription.")
    encoded = audio_b64.strip()
    if len(encoded) > (MAX_AUDIO_BYTES * 4) // 3 + 8:
        limit_mb = MAX_AUDIO_BYTES // (1024 * 1024)
        raise SpeechError(f"The audio recording is too large. The limit is {limit_mb} MB.")
    try:
        audio_bytes = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        raise SpeechError("The audio data is not valid base64.") from None
    if not audio_bytes:
        raise SpeechError("Audio data is required for transcription.")
    if len(audio_bytes) > MAX_AUDIO_BYTES:
        limit_mb = MAX_AUDIO_BYTES // (1024 * 1024)
        raise SpeechError(f"The audio recording is too large. The limit is {limit_mb} MB.")
    return audio_bytes


def build_multipart_body(
    audio_bytes: bytes,
    filename: str,
    mime_type: str,
    definition: dict,
) -> tuple[bytes, str]:
    """Encode a multipart/form-data payload with audio bytes and JSON definition."""
    boundary = f"----MashSpeech{uuid.uuid4().hex}"
    definition_bytes = json.dumps(definition).encode("utf-8")
    parts = [
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="audio"; filename="{filename}"\r\n'
            f"Content-Type: {mime_type}\r\n\r\n"
        ).encode("utf-8")
        + audio_bytes
        + b"\r\n",
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="definition"\r\n'
            f"Content-Type: application/json\r\n\r\n"
        ).encode("utf-8")
        + definition_bytes
        + b"\r\n",
        f"--{boundary}--\r\n".encode("utf-8"),
    ]
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def extract_azure_transcript(payload: dict) -> str:
    """Extract the transcript text from an Azure Fast Transcription response."""
    if not isinstance(payload, dict):
        return ""
    combined = payload.get("combinedPhrases")
    if isinstance(combined, list):
        lines = [
            item.get("text", "").strip()
            for item in combined
            if isinstance(item, dict) and isinstance(item.get("text"), str) and item.get("text", "").strip()
        ]
        if lines:
            return "\n".join(lines)
    phrases = payload.get("phrases")
    if isinstance(phrases, list):
        parts = [
            item.get("text", "").strip()
            for item in phrases
            if isinstance(item, dict) and isinstance(item.get("text"), str) and item.get("text", "").strip()
        ]
        if parts:
            return " ".join(parts)
    return ""


def _http_error_detail(raw_body: bytes) -> str:
    text = raw_body.decode("utf-8", errors="replace").strip()
    if not text:
        return ""
    try:
        data = json.loads(text)
    except ValueError:
        detail = text
    else:
        if isinstance(data, dict):
            err = data.get("error")
            if isinstance(err, dict) and isinstance(err.get("message"), str):
                detail = err["message"]
            elif isinstance(data.get("message"), str):
                detail = data["message"]
            else:
                detail = text
        else:
            detail = text
    detail = " ".join(detail.split())
    if len(detail) > MAX_ERROR_DETAIL_CHARS:
        detail = detail[:MAX_ERROR_DETAIL_CHARS].rstrip() + "..."
    return detail


def transcribe_azure_mai(
    audio_bytes: bytes,
    *,
    endpoint: str,
    api_key: str,
    mime_type: str = "audio/wav",
    filename: str = "recording.wav",
    timeout: int = TRANSCRIBE_TIMEOUT_SECONDS,
) -> dict:
    """Send audio bytes to Azure Fast Transcription with MAI-Transcribe-2.5."""
    base_url = normalize_fast_transcription_endpoint(endpoint)
    if not api_key:
        raise SpeechError("No API key is configured for Azure Speech / MAI. Open Preferences to add one.")
    url = f"{base_url}{AZURE_MAI_PATH}?api-version={AZURE_MAI_API_VERSION}"
    definition = {
        "enhancedMode": {
            "enabled": True,
            "model": AZURE_MAI_MODEL,
        }
    }
    body, content_type = build_multipart_body(audio_bytes, filename, mime_type, definition)
    request = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Ocp-Apim-Subscription-Key": api_key,
            "Content-Type": content_type,
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw_payload = response.read()
            headers = {k.lower(): v for k, v in response.headers.items()}
    except urllib.error.HTTPError as exc:
        try:
            detail = _http_error_detail(exc.read())
        finally:
            exc.close()
        if exc.code in (401, 403):
            raise SpeechError("Azure Speech rejected the API key. Check your speech preferences.") from None
        if exc.code == 404:
            raise SpeechError(
                "The Azure Speech endpoint did not accept the transcription request. Check the endpoint URL in Preferences."
            ) from None
        if exc.code == 429:
            raise SpeechError("The Azure Speech rate limit was reached. Try again later.") from None
        suffix = f": {detail}" if detail else "."
        raise SpeechError(f"Azure Speech returned HTTP {exc.code}{suffix}") from None
    except TimeoutError:
        raise SpeechError("The transcription request timed out. Try a shorter recording or try again.") from None
    except urllib.error.URLError as exc:
        reason = exc.reason
        if isinstance(reason, TimeoutError):
            raise SpeechError("The transcription request timed out. Try a shorter recording or try again.") from None
        raise SpeechError(f"Cannot connect to the transcription service: {reason}") from None
    except OSError as exc:
        raise SpeechError(f"Cannot connect to the transcription service: {exc}") from None

    try:
        payload = json.loads(raw_payload.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise SpeechError("The transcription service returned an invalid JSON response.") from exc

    text = extract_azure_transcript(payload)
    model = headers.get("ms-azure-ai-mai-model") or AZURE_MAI_MODEL
    return {
        "text": text,
        "provider": AZURE_MAI_PROVIDER,
        "model": model,
    }


def _run_azure_mai(audio_bytes: bytes, config: dict, mime_type: str, filename: str) -> dict:
    return transcribe_azure_mai(
        audio_bytes,
        endpoint=config["endpoint"],
        api_key=config["api_key"],
        mime_type=mime_type,
        filename=filename,
    )


# Provider dispatch table. Future local providers (vosk, faster_whisper) can be
# registered here without changing the JSON-RPC surface.
_PROVIDER_HANDLERS = {
    AZURE_MAI_PROVIDER: _run_azure_mai,
}


def transcribe_audio(
    speech_config_raw,
    *,
    audio_b64,
    mime_type=None,
    filename=None,
) -> dict:
    """Transcribe base64-encoded audio using the configured speech provider."""
    config = _clean_stored_speech(speech_config_raw)
    provider = config["provider"]
    if provider == "none":
        raise SpeechError("Speech-to-text is off. Open Preferences to configure a provider.")
    if provider == APPLE_SPEECH_PROVIDER:
        raise SpeechError("Apple Speech runs natively in the macOS desktop app, not through mash serve.")
    handler = _PROVIDER_HANDLERS.get(provider)
    if handler is None:
        raise SpeechError(f"Unsupported speech provider: {provider}.")
    safe_mime = _validate_mime_type(mime_type)
    safe_name = _safe_filename(filename)
    audio_bytes = decode_audio_base64(audio_b64)
    return handler(audio_bytes, config, safe_mime, safe_name)
