"""Speech-to-text configuration and transcription providers.

This module implements speech-to-text transcription for the desktop GUI backend.
Supported providers:
- ``none``: speech-to-text is disabled.
- ``apple_speech``: built-in macOS Apple Speech Recognition (runs natively in
  the macOS desktop app).
- ``azure_mai``: Microsoft Azure Speech / MAI using either:
  - ``MAI-Transcribe-2-Streaming`` (live streaming over Microsoft Foundry
    Realtime WebSocket ``/mai/v1/realtime?intent=transcription``), or
  - ``MAI-Transcribe-2.5`` (full-audio Fast Transcription REST API on Stop).

The provider dispatch table is structured so future local providers (such as
Vosk and Faster-Whisper) can plug in alongside cloud providers.
"""
from __future__ import annotations

import base64
import binascii
import collections
import hashlib
import json
import os
import re
import select
import socket
import ssl
import struct
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Callable

SPEECH_PROVIDERS = ("none", "apple_speech", "azure_mai")
APPLE_SPEECH_PROVIDER = "apple_speech"
AZURE_MAI_PROVIDER = "azure_mai"
AZURE_MAI_MODEL = "MAI-Transcribe-2.5"
AZURE_MAI_STREAMING_MODEL = "MAI-Transcribe-2-Streaming"
AZURE_MAI_DEFAULT_DEPLOYMENT = "MAI-Transcribe-2-Streaming"
AZURE_MAI_MODELS = (AZURE_MAI_MODEL, AZURE_MAI_STREAMING_MODEL)
AZURE_MAI_API_VERSION = "2025-10-15"
AZURE_MAI_PATH = "/speechtotext/transcriptions:transcribe"
AZURE_MAI_REALTIME_PATH = "/mai/v1/realtime"
AZURE_MAI_REALTIME_INTENT = "transcription"
REALTIME_SAMPLE_RATE = 24000

ALLOWED_SPEECH_KEYS = frozenset({"provider", "endpoint", "api_key", "model", "deployment", "profiles"})
ALLOWED_PROFILE_KEYS = frozenset({"endpoint", "api_key", "deployment"})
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
MAX_STREAM_CHUNK_BYTES = 1024 * 1024
MAX_DEPLOYMENT_CHARS = 128
TRANSCRIBE_TIMEOUT_SECONDS = 120
REALTIME_CONNECT_TIMEOUT_SECONDS = 15
REALTIME_IO_TIMEOUT_SECONDS = 15
REALTIME_STOP_TIMEOUT_SECONDS = 15
REALTIME_TRAILING_SILENCE_MS = 250
MAX_ERROR_DETAIL_CHARS = 300

_CONTROL_OR_SPACE_RE = re.compile(r"[\x00-\x20\x7f]")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_WS_CONTROL_HANDLED = object()


class SpeechError(ValueError):
    """Speech-to-text configuration or transcription error."""


def _default_stored_profiles() -> dict:
    return {
        AZURE_MAI_MODEL: {"endpoint": "", "api_key": ""},
        AZURE_MAI_STREAMING_MODEL: {
            "endpoint": "",
            "api_key": "",
            "deployment": AZURE_MAI_DEFAULT_DEPLOYMENT,
        },
    }


def _public_profiles(profiles: dict) -> dict:
    p25 = profiles[AZURE_MAI_MODEL]
    p2s = profiles[AZURE_MAI_STREAMING_MODEL]
    return {
        AZURE_MAI_MODEL: {
            "endpoint": p25["endpoint"],
            "has_api_key": bool(p25["api_key"]),
        },
        AZURE_MAI_STREAMING_MODEL: {
            "endpoint": p2s["endpoint"],
            "deployment": p2s["deployment"] or AZURE_MAI_DEFAULT_DEPLOYMENT,
            "has_api_key": bool(p2s["api_key"]),
        },
    }


def default_speech_preferences() -> dict:
    """Return the default public speech-to-text preferences (without secrets)."""
    return {
        "provider": "none",
        "endpoint": "",
        "model": None,
        "deployment": "",
        "has_api_key": False,
        "profiles": _public_profiles(_default_stored_profiles()),
    }


def _clean_stored_speech(raw) -> dict:
    """Return a sanitized internal speech dictionary with per-model profiles."""
    profiles = _default_stored_profiles()
    if not isinstance(raw, dict):
        return {
            "provider": "none",
            "endpoint": "",
            "api_key": "",
            "model": None,
            "deployment": "",
            "profiles": profiles,
        }
    provider = raw.get("provider")
    if not isinstance(provider, str) or provider not in SPEECH_PROVIDERS:
        provider = "none"

    top_endpoint = raw.get("endpoint")
    top_endpoint = top_endpoint.strip() if isinstance(top_endpoint, str) else ""
    top_api_key = raw.get("api_key")
    top_api_key = top_api_key.strip() if isinstance(top_api_key, str) else ""
    top_deployment = raw.get("deployment")
    top_deployment = top_deployment.strip() if isinstance(top_deployment, str) else ""

    raw_model = raw.get("model")
    raw_model_clean = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else None

    raw_profiles = raw.get("profiles")
    has_profiles = isinstance(raw_profiles, dict)
    if has_profiles:
        p25 = raw_profiles.get(AZURE_MAI_MODEL)
        if isinstance(p25, dict):
            ep = p25.get("endpoint")
            key = p25.get("api_key")
            profiles[AZURE_MAI_MODEL] = {
                "endpoint": ep.strip() if isinstance(ep, str) else "",
                "api_key": key.strip() if isinstance(key, str) else "",
            }
        p2s = raw_profiles.get(AZURE_MAI_STREAMING_MODEL)
        if isinstance(p2s, dict):
            ep = p2s.get("endpoint")
            key = p2s.get("api_key")
            dep = p2s.get("deployment")
            dep_clean = dep.strip() if isinstance(dep, str) and dep.strip() else AZURE_MAI_DEFAULT_DEPLOYMENT
            profiles[AZURE_MAI_STREAMING_MODEL] = {
                "endpoint": ep.strip() if isinstance(ep, str) else "",
                "api_key": key.strip() if isinstance(key, str) else "",
                "deployment": dep_clean,
            }
    elif top_endpoint or top_api_key or top_deployment:
        # Migrate flat legacy preferences into the owning model's profile.
        owner = AZURE_MAI_STREAMING_MODEL if raw_model_clean == AZURE_MAI_STREAMING_MODEL else AZURE_MAI_MODEL
        profiles[owner]["endpoint"] = top_endpoint
        profiles[owner]["api_key"] = top_api_key
        if owner == AZURE_MAI_STREAMING_MODEL:
            profiles[owner]["deployment"] = top_deployment or AZURE_MAI_DEFAULT_DEPLOYMENT

    if provider == AZURE_MAI_PROVIDER:
        model = raw_model_clean if raw_model_clean in AZURE_MAI_MODELS else AZURE_MAI_MODEL
        active = profiles[model]
        endpoint = active["endpoint"]
        api_key = active["api_key"]
        deployment = active["deployment"] if model == AZURE_MAI_STREAMING_MODEL else ""
    else:
        model = None
        fallback = profiles[AZURE_MAI_MODEL]
        if not (fallback["endpoint"] or fallback["api_key"]):
            fallback = profiles[AZURE_MAI_STREAMING_MODEL]
        endpoint = top_endpoint or fallback["endpoint"]
        api_key = top_api_key or fallback["api_key"]
        deployment = ""

    return {
        "provider": provider,
        "endpoint": endpoint,
        "api_key": api_key,
        "model": model,
        "deployment": deployment,
        "profiles": profiles,
    }


def public_speech_preferences(raw) -> dict:
    """Return the speech-to-text preferences safe to send to a client.

    Raw API keys are never returned; ``has_api_key`` reports whether a
    non-empty key is stored.
    """
    stored = _clean_stored_speech(raw)
    return {
        "provider": stored["provider"],
        "endpoint": stored["endpoint"],
        "model": stored["model"],
        "deployment": stored["deployment"],
        "has_api_key": bool(stored["api_key"]),
        "profiles": _public_profiles(stored["profiles"]),
    }


def validate_endpoint(endpoint: str, *, allow_websocket: bool = False) -> str:
    """Validate and return a cleaned speech endpoint URL.

    Requires ``https://`` (or ``wss://`` when ``allow_websocket=True``) for
    remote hosts. Allows ``http://`` (or ``ws://`` when ``allow_websocket=True``)
    only for loopback hosts (``localhost``, ``127.0.0.1``, ``::1``). Rejects
    embedded credentials, control characters, and whitespace.
    """
    cleaned = endpoint.strip()
    if not cleaned:
        raise SpeechError("Enter an endpoint URL for Azure Speech / MAI.")
    if _CONTROL_OR_SPACE_RE.search(cleaned):
        raise SpeechError("The speech endpoint URL must not contain spaces or control characters.")
    parsed = urllib.parse.urlparse(cleaned)
    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower()
    allowed_schemes = ("https", "http", "wss", "ws") if allow_websocket else ("https", "http")
    expected_scheme_msg = (
        "The speech endpoint URL must start with https:// or wss://."
        if allow_websocket
        else "The speech endpoint URL must start with https://."
    )
    if scheme not in allowed_schemes:
        raise SpeechError(expected_scheme_msg)
    if not host:
        raise SpeechError("The speech endpoint URL must include a host name.")
    if parsed.username is not None or parsed.password is not None:
        raise SpeechError("The speech endpoint URL must not include a user name or password.")
    if scheme in ("http", "ws") and host not in LOOPBACK_HOSTS:
        raise SpeechError(
            "The speech endpoint URL must use https:// or wss://."
            if allow_websocket
            else "The speech endpoint URL must use https://."
        )
    try:
        _ = parsed.port
    except ValueError as exc:
        raise SpeechError("The speech endpoint URL has an invalid port.") from exc
    return cleaned


def validate_deployment(deployment: str | None) -> str:
    """Validate and return a Microsoft Foundry deployment name."""
    if deployment is None:
        return AZURE_MAI_DEFAULT_DEPLOYMENT
    if not isinstance(deployment, str):
        raise SpeechError("The Foundry deployment name must be text.")
    cleaned = deployment.strip()
    if not cleaned:
        return AZURE_MAI_DEFAULT_DEPLOYMENT
    if len(cleaned) > MAX_DEPLOYMENT_CHARS:
        raise SpeechError(f"The Foundry deployment name must be at most {MAX_DEPLOYMENT_CHARS} characters.")
    if _CONTROL_OR_SPACE_RE.search(cleaned):
        raise SpeechError("The Foundry deployment name must not contain spaces or control characters.")
    return cleaned


def _format_netloc(host: str, port: int | None) -> str:
    if ":" in host and not host.startswith("["):
        netloc = f"[{host}]"
    else:
        netloc = host
    if port is not None:
        netloc = f"{netloc}:{port}"
    return netloc


def normalize_fast_transcription_endpoint(endpoint: str) -> str:
    """Convert regional ``*.stt.speech.microsoft.com`` URLs to ``*.api.cognitive.microsoft.com``.

    Azure Fast Transcription (``/speechtotext/transcriptions:transcribe``) runs
    on ``https://<region>.api.cognitive.microsoft.com`` (or a custom
    ``*.cognitiveservices.azure.com`` resource endpoint), whereas
    ``*.stt.speech.microsoft.com`` returns 404 for this path.
    """
    cleaned = validate_endpoint(endpoint, allow_websocket=True)
    parsed = urllib.parse.urlparse(cleaned)
    scheme = parsed.scheme.lower()
    if scheme == "wss":
        scheme = "https"
    elif scheme == "ws":
        scheme = "http"
    host = (parsed.hostname or "").lower()
    port = parsed.port
    suffix = ".stt.speech.microsoft.com"
    if host.endswith(suffix):
        region = host[: -len(suffix)]
        if region:
            host = f"{region}.api.cognitive.microsoft.com"
    netloc = _format_netloc(host, port)
    path = parsed.path.rstrip("/")
    if "/api/projects/" in path:
        path = path.split("/api/projects/", 1)[0].rstrip("/")
    for strip_suffix in (AZURE_MAI_PATH, AZURE_MAI_REALTIME_PATH, "/voice-live/realtime"):
        if path.endswith(strip_suffix):
            path = path[: -len(strip_suffix)].rstrip("/")
            break
    normalized = urllib.parse.urlunparse((scheme, netloc, path, "", "", ""))
    return normalized.rstrip("/")


def normalize_realtime_transcription_endpoint(endpoint: str) -> str:
    """Normalize a Microsoft Foundry endpoint to a Realtime WebSocket URL.

    Converts ``https://`` to ``wss://`` (and loopback ``http://`` to ``ws://``),
    strips a Microsoft Foundry project subpath (``/api/projects/...``) if
    present, preserves an explicit ``/mai/v1/realtime`` or
    ``/voice-live/realtime`` path (otherwise strips any Fast Transcription path
    and appends ``/mai/v1/realtime``), preserves user query parameters, and adds
    ``intent=transcription`` when no ``intent`` key is present.
    """
    cleaned = validate_endpoint(endpoint, allow_websocket=True)
    parsed = urllib.parse.urlparse(cleaned)
    scheme = parsed.scheme.lower()
    if scheme == "https":
        ws_scheme = "wss"
    elif scheme == "http":
        ws_scheme = "ws"
    else:
        ws_scheme = scheme
    host = (parsed.hostname or "").lower()
    netloc = _format_netloc(host, parsed.port)
    path = parsed.path.rstrip("/")
    if "/api/projects/" in path:
        path = path.split("/api/projects/", 1)[0].rstrip("/")
    if path.endswith(AZURE_MAI_PATH):
        path = path[: -len(AZURE_MAI_PATH)].rstrip("/")
    if not (path.endswith(AZURE_MAI_REALTIME_PATH) or path.endswith("/voice-live/realtime")):
        path = f"{path}{AZURE_MAI_REALTIME_PATH}" if path else AZURE_MAI_REALTIME_PATH
    query_pairs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
    if not any(k.lower() == "intent" for k, _ in query_pairs):
        query_pairs.append(("intent", AZURE_MAI_REALTIME_INTENT))
    query = urllib.parse.urlencode(query_pairs)
    return urllib.parse.urlunparse((ws_scheme, netloc, path, "", query, ""))


def merge_speech_preferences(existing_raw, patch, *, platform: str | None = None) -> dict:
    """Validate and merge a ``speech`` update into the stored speech settings.

    Each Azure Speech / MAI model (``MAI-Transcribe-2.5`` and
    ``MAI-Transcribe-2-Streaming``) keeps its own ``endpoint``, ``api_key``, and
    (for streaming) ``deployment`` inside ``profiles``. Omitting ``endpoint``,
    ``api_key``, or ``deployment`` preserves the existing saved value for the
    active model. Passing ``api_key: ""`` clears the active model's key (or all
    saved keys when ``provider`` is ``none`` or ``apple_speech``).
    """
    if not isinstance(patch, dict):
        raise SpeechError("The speech settings must be an object.")
    unknown = sorted(set(patch) - ALLOWED_SPEECH_KEYS)
    if unknown:
        raise SpeechError(f"Unknown speech setting: {unknown[0]}.")

    current = _clean_stored_speech(existing_raw)
    profiles = {
        AZURE_MAI_MODEL: dict(current["profiles"][AZURE_MAI_MODEL]),
        AZURE_MAI_STREAMING_MODEL: dict(current["profiles"][AZURE_MAI_STREAMING_MODEL]),
    }
    active_platform = sys.platform if platform is None else platform

    if "provider" in patch:
        provider = patch["provider"]
        if not isinstance(provider, str) or provider not in SPEECH_PROVIDERS:
            allowed = ", ".join(SPEECH_PROVIDERS)
            raise SpeechError(f"The speech provider must be one of: {allowed}.")
    else:
        provider = current["provider"]

    if "model" in patch:
        raw_model = patch["model"]
        if raw_model is not None and not isinstance(raw_model, str):
            raise SpeechError("The speech model must be text or null.")
        model = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else None
    else:
        model = current["model"]

    # Optional multi-profile updates (e.g., editing one model then switching to the other before Save).
    if "profiles" in patch:
        raw_profiles_patch = patch["profiles"]
        if not isinstance(raw_profiles_patch, dict):
            raise SpeechError("The speech profiles setting must be an object.")
        for prof_model, prof_update in raw_profiles_patch.items():
            if prof_model not in AZURE_MAI_MODELS:
                raise SpeechError(f"Unknown speech model profile: {prof_model}.")
            if not isinstance(prof_update, dict):
                raise SpeechError(f"The speech profile for {prof_model} must be an object.")
            bad_prof_keys = sorted(set(prof_update) - ALLOWED_PROFILE_KEYS)
            if bad_prof_keys:
                raise SpeechError(f"Unknown speech profile setting: {bad_prof_keys[0]}.")
            target = profiles[prof_model]
            if "endpoint" in prof_update:
                raw_ep = prof_update["endpoint"]
                if not isinstance(raw_ep, str):
                    raise SpeechError("The speech endpoint must be text.")
                ep_clean = raw_ep.strip()
                if ep_clean:
                    ep_clean = validate_endpoint(
                        ep_clean,
                        allow_websocket=(prof_model == AZURE_MAI_STREAMING_MODEL),
                    )
                target["endpoint"] = ep_clean
            if "api_key" in prof_update:
                raw_k = prof_update["api_key"]
                if not isinstance(raw_k, str):
                    raise SpeechError("The speech API key must be text.")
                target["api_key"] = raw_k.strip()
            if "deployment" in prof_update:
                if prof_model != AZURE_MAI_STREAMING_MODEL:
                    if prof_update["deployment"] not in (None, ""):
                        raise SpeechError(f"{prof_model} does not use a Foundry deployment name.")
                else:
                    target["deployment"] = validate_deployment(prof_update["deployment"])

    if provider == AZURE_MAI_PROVIDER:
        if model is None:
            model = AZURE_MAI_MODEL
        elif model not in AZURE_MAI_MODELS:
            supported = " or ".join(AZURE_MAI_MODELS)
            raise SpeechError(f"Azure Speech / MAI supports only {supported}.")

        active_profile = profiles[model]
        if "endpoint" in patch:
            raw_endpoint = patch["endpoint"]
            if not isinstance(raw_endpoint, str):
                raise SpeechError("The speech endpoint must be text.")
            endpoint = raw_endpoint.strip()
        else:
            endpoint = active_profile["endpoint"]

        if "api_key" in patch:
            raw_key = patch["api_key"]
            if not isinstance(raw_key, str):
                raise SpeechError("The speech API key must be text.")
            api_key = raw_key.strip()
        else:
            api_key = active_profile["api_key"]

        is_streaming = model == AZURE_MAI_STREAMING_MODEL
        endpoint = validate_endpoint(endpoint, allow_websocket=is_streaming)
        if not api_key:
            raise SpeechError("Enter an API key for Azure Speech / MAI.")

        if is_streaming:
            if "deployment" in patch:
                deployment = validate_deployment(patch["deployment"])
            else:
                deployment = validate_deployment(active_profile.get("deployment"))
            active_profile["endpoint"] = endpoint
            active_profile["api_key"] = api_key
            active_profile["deployment"] = deployment
        else:
            if "deployment" in patch and patch["deployment"] not in (None, ""):
                raise SpeechError(f"{AZURE_MAI_MODEL} does not use a Foundry deployment name.")
            deployment = ""
            active_profile["endpoint"] = endpoint
            active_profile["api_key"] = api_key
    elif provider == APPLE_SPEECH_PROVIDER:
        if active_platform != "darwin":
            raise SpeechError("Apple Speech is available only on macOS.")
        if "model" in patch and model is not None:
            raise SpeechError("Apple Speech does not accept a custom model.")
        if "endpoint" in patch:
            raw_endpoint = patch["endpoint"]
            if not isinstance(raw_endpoint, str):
                raise SpeechError("The speech endpoint must be text.")
            ep_clean = raw_endpoint.strip()
            if ep_clean:
                ep_clean = validate_endpoint(ep_clean, allow_websocket=True)
            endpoint = ep_clean
        else:
            endpoint = current["endpoint"]
        if "api_key" in patch:
            raw_key = patch["api_key"]
            if not isinstance(raw_key, str):
                raise SpeechError("The speech API key must be text.")
            api_key = raw_key.strip()
            if not api_key:
                for p in profiles.values():
                    p["api_key"] = ""
        else:
            api_key = current["api_key"]
        model = None
        deployment = ""
    else:
        if "endpoint" in patch:
            raw_endpoint = patch["endpoint"]
            if not isinstance(raw_endpoint, str):
                raise SpeechError("The speech endpoint must be text.")
            ep_clean = raw_endpoint.strip()
            if ep_clean:
                ep_clean = validate_endpoint(ep_clean, allow_websocket=True)
            endpoint = ep_clean
        else:
            endpoint = current["endpoint"]
        if "api_key" in patch:
            raw_key = patch["api_key"]
            if not isinstance(raw_key, str):
                raise SpeechError("The speech API key must be text.")
            api_key = raw_key.strip()
            if not api_key:
                for p in profiles.values():
                    p["api_key"] = ""
        else:
            api_key = current["api_key"]
        model = None
        deployment = ""

    return {
        "provider": provider,
        "endpoint": endpoint,
        "api_key": api_key,
        "model": model,
        "deployment": deployment,
        "profiles": profiles,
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


def decode_audio_base64(audio_b64, *, max_bytes: int = MAX_AUDIO_BYTES) -> bytes:
    """Validate and decode base64 audio bytes."""
    if not isinstance(audio_b64, str) or not audio_b64.strip():
        raise SpeechError("Audio data is required for transcription.")
    encoded = audio_b64.strip()
    if len(encoded) > (max_bytes * 4) // 3 + 8:
        limit_mb = max(1, max_bytes // (1024 * 1024))
        raise SpeechError(f"The audio recording is too large. The limit is {limit_mb} MB.")
    try:
        audio_bytes = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        raise SpeechError("The audio data is not valid base64.") from None
    if not audio_bytes:
        raise SpeechError("Audio data is required for transcription.")
    if len(audio_bytes) > max_bytes:
        limit_mb = max(1, max_bytes // (1024 * 1024))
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


def _sanitize_error_text(text: str, secret: str = "") -> str:
    cleaned = " ".join(str(text).split())
    if secret and secret in cleaned:
        cleaned = cleaned.replace(secret, "[redacted]")
    if len(cleaned) > MAX_ERROR_DETAIL_CHARS:
        cleaned = cleaned[:MAX_ERROR_DETAIL_CHARS].rstrip() + "..."
    return cleaned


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
            detail = _sanitize_error_text(_http_error_detail(exc.read()), api_key)
        finally:
            exc.close()
        host = urllib.parse.urlparse(base_url).hostname or base_url
        if exc.code in (401, 403):
            suffix = f" ({detail})" if detail else ""
            raise SpeechError(
                f"Azure Speech rejected the API key or endpoint ({host}). "
                f"Check that the endpoint URL and API key in Preferences match the same resource.{suffix}"
            ) from None
        if exc.code == 404:
            raise SpeechError(
                f"The Azure Speech endpoint ({host}) did not accept the transcription request. Check the endpoint URL in Preferences."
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
    if config.get("model") == AZURE_MAI_STREAMING_MODEL:
        raise SpeechError(
            "MAI-Transcribe-2-Streaming uses live streaming (speech.stream.*), not single-shot speech.transcribe."
        )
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
    """Transcribe base64-encoded audio using the configured non-streaming speech provider."""
    config = _clean_stored_speech(speech_config_raw)
    provider = config["provider"]
    if provider == "none":
        raise SpeechError("Speech-to-text is off. Open Preferences to configure a provider.")
    if provider == APPLE_SPEECH_PROVIDER:
        raise SpeechError("Apple Speech runs natively in the macOS desktop app, not through mash serve.")
    handler = _PROVIDER_HANDLERS.get(provider)
    if handler is None:
        raise SpeechError(f"Unsupported speech provider: {provider}.")
    if provider == AZURE_MAI_PROVIDER and config.get("model") == AZURE_MAI_STREAMING_MODEL:
        raise SpeechError(
            "MAI-Transcribe-2-Streaming uses live streaming (speech.stream.*), not single-shot speech.transcribe."
        )
    safe_mime = _validate_mime_type(mime_type)
    safe_name = _safe_filename(filename)
    audio_bytes = decode_audio_base64(audio_b64)
    return handler(audio_bytes, config, safe_mime, safe_name)


# ---------------------------------------------------------------------------
# Zero-dependency RFC 6455 WebSocket client for MAI-Transcribe-2-Streaming
# ---------------------------------------------------------------------------


class _SimpleWebSocket:
    """Minimal standard-library RFC 6455 client WebSocket over socket/ssl."""

    def __init__(
        self,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        timeout: float = REALTIME_CONNECT_TIMEOUT_SECONDS,
        secret: str = "",
    ):
        self.url = url
        self.secret = secret
        self.closed = False
        self._buf = bytearray()
        self._sock: socket.socket | ssl.SSLSocket | None = None
        self._connect(url, headers or {}, timeout)

    @property
    def sock(self) -> socket.socket | ssl.SSLSocket | None:
        return self._sock

    def has_buffered_data(self) -> bool:
        if self._buf:
            return True
        if isinstance(self._sock, ssl.SSLSocket):
            try:
                return self._sock.pending() > 0
            except OSError:
                return False
        return False

    def _connect(self, url: str, extra_headers: dict[str, str], timeout: float) -> None:
        parsed = urllib.parse.urlparse(url)
        scheme = parsed.scheme.lower()
        if scheme not in ("wss", "ws"):
            raise SpeechError("The realtime endpoint must use wss:// (or ws:// on localhost).")
        host = parsed.hostname
        if not host:
            raise SpeechError("The speech endpoint URL must include a host name.")
        port = parsed.port or (443 if scheme == "wss" else 80)
        target = parsed.path or "/"
        if parsed.query:
            target = f"{target}?{parsed.query}"
        host_header = f"{host}:{port}" if parsed.port is not None else host

        raw_sock: socket.socket | None = None
        try:
            raw_sock = socket.create_connection((host, port), timeout=timeout)
            if scheme == "wss":
                ctx = ssl.create_default_context()
                sock: socket.socket | ssl.SSLSocket = ctx.wrap_socket(raw_sock, server_hostname=host)
            else:
                sock = raw_sock
            sock.settimeout(timeout)
        except TimeoutError:
            if raw_sock is not None:
                try:
                    raw_sock.close()
                except OSError:
                    pass
            raise SpeechError("Connecting to the realtime transcription service timed out.") from None
        except OSError as exc:
            if raw_sock is not None:
                try:
                    raw_sock.close()
                except OSError:
                    pass
            detail = _sanitize_error_text(str(exc), self.secret)
            raise SpeechError(f"Cannot connect to the realtime transcription service: {detail}") from None

        self._sock = sock
        ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
        expected_accept = base64.b64encode(hashlib.sha1((ws_key + _WS_GUID).encode("ascii")).digest()).decode("ascii")

        req_lines = [
            f"GET {target} HTTP/1.1",
            f"Host: {host_header}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {ws_key}",
            "Sec-WebSocket-Version: 13",
        ]
        for k, v in extra_headers.items():
            req_lines.append(f"{k}: {v}")
        req_bytes = ("\r\n".join(req_lines) + "\r\n\r\n").encode("iso-8859-1")

        try:
            sock.sendall(req_bytes)
            while b"\r\n\r\n" not in self._buf:
                chunk = sock.recv(4096)
                if not chunk:
                    raise SpeechError("The realtime transcription server closed the connection during handshake.")
                self._buf.extend(chunk)
                if len(self._buf) > 65536:
                    raise SpeechError("The realtime transcription server sent an oversized handshake header.")
        except SpeechError:
            self.close()
            raise
        except TimeoutError:
            self.close()
            raise SpeechError("The realtime transcription handshake timed out.") from None
        except OSError as exc:
            self.close()
            detail = _sanitize_error_text(str(exc), self.secret)
            raise SpeechError(f"Realtime transcription handshake failed: {detail}") from None

        header_end = self._buf.index(b"\r\n\r\n")
        head_bytes = bytes(self._buf[:header_end])
        del self._buf[: header_end + 4]

        head_lines = head_bytes.decode("iso-8859-1", errors="replace").split("\r\n")
        status_line = head_lines[0] if head_lines else ""
        parts = status_line.split(" ", 2)
        try:
            status_code = int(parts[1]) if len(parts) >= 2 else 0
        except ValueError:
            status_code = 0

        resp_headers: dict[str, str] = {}
        for line in head_lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                resp_headers[k.strip().lower()] = v.strip()

        if status_code != 101:
            body = self._drain_error_body(resp_headers)
            self.close()
            detail = _http_error_detail(body) if body else ""
            detail = _sanitize_error_text(detail, self.secret)
            if status_code in (401, 403):
                suffix = f" ({detail})" if detail else ""
                raise SpeechError(
                    f"Azure Speech rejected the API key or endpoint ({host}). "
                    f"Check that the endpoint URL and API key in Preferences match the same resource.{suffix}"
                )
            if status_code == 404:
                raise SpeechError(
                    "The realtime endpoint was not found. Use your Microsoft Foundry endpoint "
                    "(https://<resource>.services.ai.azure.com) and check the deployment name in Preferences."
                )
            if status_code == 429:
                raise SpeechError("The Azure Speech rate limit was reached. Try again later.")
            suffix = f": {detail}" if detail else "."
            raise SpeechError(f"Realtime transcription handshake failed with HTTP {status_code}{suffix}")

        if resp_headers.get("sec-websocket-accept") != expected_accept:
            self.close()
            raise SpeechError("The realtime transcription server returned an invalid WebSocket accept header.")

    def _drain_error_body(self, resp_headers: dict[str, str]) -> bytes:
        body = bytearray(self._buf)
        self._buf.clear()
        sock = self._sock
        if sock is None:
            return bytes(body)
        try:
            content_length = int(resp_headers.get("content-length", "0"))
        except ValueError:
            content_length = 0
        if content_length > len(body):
            to_read = min(content_length - len(body), 8192)
            try:
                sock.settimeout(1.0)
                while to_read > 0:
                    chunk = sock.recv(to_read)
                    if not chunk:
                        break
                    body.extend(chunk)
                    to_read -= len(chunk)
            except OSError:
                pass
        return bytes(body)

    def _read_exact(self, count: int, timeout: float | None = None) -> bytes:
        if count == 0:
            return b""
        sock = self._sock
        if sock is None or self.closed:
            raise EOFError("WebSocket is closed.")
        if timeout is not None:
            sock.settimeout(timeout)
        while len(self._buf) < count:
            chunk = sock.recv(max(4096, count - len(self._buf)))
            if not chunk:
                raise EOFError("WebSocket connection closed.")
            self._buf.extend(chunk)
        out = bytes(self._buf[:count])
        del self._buf[:count]
        return out

    def _send_frame(self, opcode: int, payload: bytes, timeout: float = REALTIME_IO_TIMEOUT_SECONDS) -> None:
        sock = self._sock
        if sock is None or self.closed:
            raise SpeechError("The realtime transcription connection is closed.")
        mask = os.urandom(4)
        length = len(payload)
        header = bytearray([0x80 | (opcode & 0x0F)])
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        sock.settimeout(timeout)
        sock.sendall(bytes(header) + masked)

    def send_text(self, text: str, timeout: float = REALTIME_IO_TIMEOUT_SECONDS) -> None:
        self._send_frame(0x1, text.encode("utf-8"), timeout=timeout)

    def send_pong(self, payload: bytes = b"") -> None:
        self._send_frame(0xA, payload[:125], timeout=5.0)

    def recv_text(self, timeout: float | None = None):
        """Read one WebSocket frame/message.

        Returns:
        - ``str`` for a complete text message,
        - ``_WS_CONTROL_HANDLED`` when a PING/PONG frame was handled (callers
          that wait in a loop can poll again without blocking),
        - ``None`` when the peer closed the connection cleanly.
        """
        fragments: list[bytes] = []
        expecting_continuation = False
        while True:
            try:
                head = self._read_exact(2, timeout=timeout)
            except EOFError:
                self.closed = True
                return None
            fin = bool(head[0] & 0x80)
            opcode = head[0] & 0x0F
            masked = bool(head[1] & 0x80)
            length = head[1] & 0x7F
            try:
                if length == 126:
                    length = struct.unpack("!H", self._read_exact(2, timeout=timeout))[0]
                elif length == 127:
                    length = struct.unpack("!Q", self._read_exact(8, timeout=timeout))[0]
                mask = self._read_exact(4, timeout=timeout) if masked else b""
                payload = self._read_exact(length, timeout=timeout) if length else b""
            except EOFError:
                self.closed = True
                return None
            if masked and payload:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))

            if opcode == 0x8:  # Close
                try:
                    self._send_frame(0x8, b"", timeout=2.0)
                except OSError:
                    pass
                except SpeechError:
                    pass
                self.close()
                return None
            if opcode == 0x9:  # Ping
                try:
                    self.send_pong(payload)
                except (OSError, SpeechError):
                    pass
                if not expecting_continuation:
                    return _WS_CONTROL_HANDLED
                continue
            if opcode == 0xA:  # Pong
                if not expecting_continuation:
                    return _WS_CONTROL_HANDLED
                continue
            if opcode == 0x1:  # Text
                fragments = [payload]
                if fin:
                    return payload.decode("utf-8", errors="replace")
                expecting_continuation = True
                continue
            if opcode == 0x0 and expecting_continuation:  # Continuation
                fragments.append(payload)
                if fin:
                    return b"".join(fragments).decode("utf-8", errors="replace")
                continue
            # Ignore unexpected binary frames.
            if not expecting_continuation:
                return _WS_CONTROL_HANDLED

    def close(self) -> None:
        if self.closed and self._sock is None:
            return
        self.closed = True
        sock = self._sock
        self._sock = None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


class RealtimeTranscriptState:
    """Accumulates delta, intermediate, and completed transcript events."""

    def __init__(self) -> None:
        self.committed_segments: list[str] = []
        self.current_delta: str = ""
        self.current_intermediate: str = ""
        self.completed_count: int = 0

    def full_text(self) -> str:
        parts = list(self.committed_segments)
        active = f"{self.current_delta}{self.current_intermediate}".strip()
        if active:
            parts.append(active)
        return " ".join(part for part in parts if part).strip()

    def apply_event(self, event: dict) -> tuple[str | None, bool, str | None]:
        """Apply one Realtime server event.

        Returns ``(text_or_none, is_completed, error_message_or_none)``.
        """
        if not isinstance(event, dict):
            return None, False, None
        etype = event.get("type")
        if etype == "conversation.item.input_audio_transcription.delta":
            delta = event.get("delta")
            if isinstance(delta, str) and delta:
                self.current_delta += delta
                self.current_intermediate = ""
                return self.full_text(), False, None
            return None, False, None

        if etype == "conversation.item.input_audio_transcription.intermediate":
            inter = event.get("intermediate")
            if not isinstance(inter, str):
                inter = event.get("delta")
            if isinstance(inter, str):
                self.current_intermediate = inter
                return self.full_text(), False, None
            return None, False, None

        if etype == "conversation.item.input_audio_transcription.completed":
            transcript = event.get("transcript")
            cleaned = transcript.strip() if isinstance(transcript, str) else ""
            if cleaned:
                self.committed_segments.append(cleaned)
            elif self.current_delta.strip() or self.current_intermediate.strip():
                self.committed_segments.append(f"{self.current_delta}{self.current_intermediate}".strip())
            self.current_delta = ""
            self.current_intermediate = ""
            self.completed_count += 1
            return self.full_text(), True, None

        if etype == "conversation.item.input_audio_transcription.failed":
            err = event.get("error")
            msg = ""
            if isinstance(err, dict) and isinstance(err.get("message"), str):
                msg = err["message"].strip()
            elif isinstance(err, str):
                msg = err.strip()
            if not msg:
                item_id = event.get("item_id")
                msg = f"Input transcription failed for item '{item_id}'." if item_id else "Input transcription failed."
            return (
                None,
                False,
                f"{msg} Check that your Microsoft Foundry deployment name and region support {AZURE_MAI_STREAMING_MODEL}.",
            )

        if etype == "error":
            err = event.get("error")
            if isinstance(err, dict) and isinstance(err.get("message"), str) and err["message"].strip():
                return None, False, err["message"].strip()
            if isinstance(event.get("message"), str) and event["message"].strip():
                return None, False, event["message"].strip()
            return None, False, "The realtime transcription service returned an error."

        return None, False, None


class AzureMaiRealtimeStream:
    """Live streaming transcription session for Azure MAI-Transcribe-2-Streaming."""

    def __init__(
        self,
        *,
        endpoint: str,
        api_key: str,
        deployment: str = AZURE_MAI_DEFAULT_DEPLOYMENT,
        on_partial: Callable[[str], None] | None = None,
        on_error: Callable[[str], None] | None = None,
    ):
        self.endpoint = normalize_realtime_transcription_endpoint(endpoint)
        self.api_key = api_key
        self.deployment = validate_deployment(deployment)
        self.on_partial = on_partial
        self.on_error = on_error

        self._ws: _SimpleWebSocket | None = None
        self._state = RealtimeTranscriptState()
        self._lock = threading.Lock()
        self._outbox: collections.deque[str] = collections.deque()
        self._io_thread: threading.Thread | None = None
        self._wake_r: socket.socket | None = None
        self._wake_w: socket.socket | None = None

        self._started = False
        self._closed = False
        self._cancelled = False
        self._stop_requested = False
        self._commit_sent = False
        self._commit_done = threading.Event()
        self._io_finished = threading.Event()
        self._total_audio_bytes = 0
        self._error: str | None = None
        self._error_notified = False
        self._target_completed_count = 0

    def _wake(self) -> None:
        w = self._wake_w
        if w is not None:
            try:
                w.send(b"x")
            except OSError:
                pass

    def _close_wakeup(self) -> None:
        for sock_attr in ("_wake_r", "_wake_w"):
            s = getattr(self, sock_attr)
            setattr(self, sock_attr, None)
            if s is not None:
                try:
                    s.close()
                except OSError:
                    pass

    def _wait_for_event(self, ws: _SimpleWebSocket, expected_type: str, timeout: float) -> dict:
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise SpeechError(f"Timed out waiting for {expected_type} from the realtime transcription service.")
            raw = ws.recv_text(timeout=remaining)
            if raw is _WS_CONTROL_HANDLED:
                continue
            if raw is None:
                raise SpeechError("The realtime transcription server closed the connection unexpectedly.")
            try:
                event = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            etype = event.get("type")
            if etype == "error":
                _, _, err_msg = self._state.apply_event(event)
                raise SpeechError(_sanitize_error_text(err_msg or "Realtime session error.", self.api_key))
            if etype == expected_type:
                return event

    def start(self) -> dict:
        if not self.api_key:
            raise SpeechError("No API key is configured for Azure Speech / MAI. Open Preferences to add one.")
        ws = _SimpleWebSocket(
            self.endpoint,
            headers={"api-key": self.api_key},
            timeout=REALTIME_CONNECT_TIMEOUT_SECONDS,
            secret=self.api_key,
        )
        try:
            self._wait_for_event(ws, "session.created", REALTIME_CONNECT_TIMEOUT_SECONDS)
            session_update = {
                "type": "session.update",
                "session": {
                    "type": "transcription",
                    "audio": {
                        "input": {
                            "format": {
                                "type": "audio/pcm",
                                "rate": REALTIME_SAMPLE_RATE,
                            },
                            "transcription": {
                                "model": self.deployment,
                            },
                            "turn_detection": None,
                        }
                    },
                },
            }
            ws.send_text(json.dumps(session_update))
            updated = self._wait_for_event(ws, "session.updated", REALTIME_CONNECT_TIMEOUT_SECONDS)

            # Confirm the server did not silently fall back to a different transcription model.
            sess_obj = updated.get("session")
            audio_obj = sess_obj.get("audio") if isinstance(sess_obj, dict) else None
            input_obj = audio_obj.get("input") if isinstance(audio_obj, dict) else None
            trans_obj = input_obj.get("transcription") if isinstance(input_obj, dict) else None
            returned_model = trans_obj.get("model") if isinstance(trans_obj, dict) else None
            accepted_models = {self.deployment.lower(), AZURE_MAI_STREAMING_MODEL.lower()}
            if (
                isinstance(returned_model, str)
                and returned_model.strip()
                and returned_model.strip().lower() not in accepted_models
            ):
                raise SpeechError(
                    "The Foundry deployment name in Preferences does not match a "
                    f"{AZURE_MAI_STREAMING_MODEL} deployment."
                )
        except Exception:
            ws.close()
            raise

        try:
            self._wake_r, self._wake_w = socket.socketpair()
            self._wake_r.setblocking(False)
            self._wake_w.setblocking(False)
        except OSError:
            self._wake_r = None
            self._wake_w = None

        self._ws = ws
        self._started = True
        self._io_thread = threading.Thread(target=self._io_loop, name="mash-speech-ws", daemon=True)
        self._io_thread.start()
        return {
            "provider": AZURE_MAI_PROVIDER,
            "model": AZURE_MAI_STREAMING_MODEL,
            "sample_rate": REALTIME_SAMPLE_RATE,
        }

    def append_audio(self, audio_b64: str) -> None:
        chunk_bytes = decode_audio_base64(audio_b64, max_bytes=MAX_STREAM_CHUNK_BYTES)
        encoded = base64.b64encode(chunk_bytes).decode("ascii")
        payload = json.dumps({"type": "input_audio_buffer.append", "audio": encoded})
        with self._lock:
            if not self._started or self._closed or self._cancelled or self._stop_requested:
                if self._error:
                    raise SpeechError(self._error)
                raise SpeechError("The speech stream is not active.")
            if self._error:
                raise SpeechError(self._error)
            if self._total_audio_bytes + len(chunk_bytes) > MAX_AUDIO_BYTES:
                limit_mb = MAX_AUDIO_BYTES // (1024 * 1024)
                raise SpeechError(f"The audio recording is too large. The limit is {limit_mb} MB.")
            self._total_audio_bytes += len(chunk_bytes)
            self._outbox.append(payload)
        self._wake()

    def stop(self) -> dict:
        with self._lock:
            if self._cancelled:
                raise SpeechError("The speech stream was cancelled.")
            if not self._started:
                raise SpeechError("The speech stream is not active.")
            if self._error:
                err = self._error
                self._closed = True
                self._wake()
                raise SpeechError(err)
            if not self._stop_requested:
                self._stop_requested = True
                if self._total_audio_bytes > 0:
                    silence_bytes = bytes((REALTIME_SAMPLE_RATE * 2 * REALTIME_TRAILING_SILENCE_MS) // 1000)
                    silence_b64 = base64.b64encode(silence_bytes).decode("ascii")
                    self._outbox.append(json.dumps({"type": "input_audio_buffer.append", "audio": silence_b64}))
                    self._target_completed_count = self._state.completed_count + 1
                    self._outbox.append(json.dumps({"type": "input_audio_buffer.commit"}))
                    self._commit_sent = True
                else:
                    self._commit_done.set()
        self._wake()

        if self._commit_sent:
            self._commit_done.wait(timeout=REALTIME_STOP_TIMEOUT_SECONDS)

        with self._lock:
            self._closed = True
            err = self._error
            final_text = self._state.full_text()
        self._wake()

        if self._io_thread is not None and self._io_thread.is_alive():
            self._io_thread.join(timeout=3.0)
        if self._ws is not None:
            self._ws.close()
        self._close_wakeup()

        if err and not final_text:
            raise SpeechError(err)
        return {
            "text": final_text,
            "provider": AZURE_MAI_PROVIDER,
            "model": AZURE_MAI_STREAMING_MODEL,
        }

    def cancel(self) -> None:
        with self._lock:
            self._cancelled = True
            self._closed = True
            self._outbox.clear()
        self._commit_done.set()
        self._wake()
        if self._io_thread is not None and self._io_thread.is_alive():
            self._io_thread.join(timeout=2.0)
        if self._ws is not None:
            self._ws.close()
        self._close_wakeup()

    def _record_error(self, message: str) -> None:
        safe_msg = _sanitize_error_text(message, self.api_key)
        notify = None
        with self._lock:
            if not self._error:
                self._error = safe_msg
            should_notify = (
                not self._error_notified
                and not self._cancelled
                and not self._stop_requested
                and self.on_error is not None
            )
            if should_notify:
                self._error_notified = True
                notify = self.on_error
            self._closed = True
        self._commit_done.set()
        if notify is not None:
            try:
                notify(safe_msg)
            except Exception:
                pass

    def _drain_wakeup(self) -> None:
        r = self._wake_r
        if r is None:
            return
        try:
            while r.recv(1024):
                pass
        except OSError:
            pass

    def _io_loop(self) -> None:
        ws = self._ws
        try:
            while ws is not None:
                # 1. Flush queued outbound messages first.
                while True:
                    with self._lock:
                        if self._cancelled:
                            return
                        msg = self._outbox.popleft() if self._outbox else None
                        closed = self._closed
                    if msg is None:
                        if closed:
                            return
                        break
                    try:
                        ws.send_text(msg, timeout=REALTIME_IO_TIMEOUT_SECONDS)
                    except (OSError, SpeechError) as exc:
                        self._record_error(f"Realtime transcription send failed: {exc}")
                        return

                # 2. Check if data is already buffered in _SimpleWebSocket / SSLSocket.
                if ws.has_buffered_data():
                    if not self._read_one_event(ws):
                        return
                    continue

                sock = ws.sock
                if sock is None or ws.closed:
                    return

                read_list = [sock]
                if self._wake_r is not None:
                    read_list.append(self._wake_r)

                try:
                    ready, _, _ = select.select(read_list, [], [], 0.25)
                except (OSError, ValueError):
                    return

                if self._wake_r is not None and self._wake_r in ready:
                    self._drain_wakeup()
                if sock in ready:
                    if not self._read_one_event(ws):
                        return
        finally:
            if ws is not None:
                ws.close()
            self._commit_done.set()
            self._io_finished.set()

    def _read_one_event(self, ws: _SimpleWebSocket) -> bool:
        try:
            raw = ws.recv_text(timeout=REALTIME_IO_TIMEOUT_SECONDS)
        except TimeoutError:
            # _read_one_event runs only when select() or buffered data signaled
            # readability, so a timeout means an incomplete frame stalled mid-read.
            with self._lock:
                stopping = self._closed or self._cancelled
            if not stopping:
                self._record_error("Realtime transcription timed out while reading a server message.")
            return False
        except (OSError, SpeechError) as exc:
            with self._lock:
                stopping = self._closed or self._cancelled
            if not stopping:
                self._record_error(f"Realtime transcription connection failed: {exc}")
            return False

        if raw is _WS_CONTROL_HANDLED:
            return True
        if raw is None:
            with self._lock:
                stopping = self._closed or self._cancelled or self._stop_requested
            if not stopping:
                self._record_error("The realtime transcription server closed the connection unexpectedly.")
            return False

        try:
            event = json.loads(raw)
        except ValueError:
            return True

        partial_cb = None
        partial_text: str | None = None
        err_msg: str | None = None
        with self._lock:
            text, completed, err_msg = self._state.apply_event(event)
            if completed and self._commit_sent and self._state.completed_count >= self._target_completed_count:
                self._commit_done.set()
            if text is not None and not self._cancelled and self.on_partial is not None:
                partial_cb = self.on_partial
                partial_text = text

        if err_msg is not None:
            self._record_error(err_msg)
            return False

        if partial_cb is not None and partial_text is not None:
            try:
                partial_cb(partial_text)
            except Exception:
                pass
        return True


def start_speech_stream(
    speech_config_raw,
    *,
    on_partial: Callable[[str], None] | None = None,
    on_error: Callable[[str], None] | None = None,
) -> tuple[AzureMaiRealtimeStream, dict]:
    """Open a live backend transcription stream for the configured streaming model."""
    config = _clean_stored_speech(speech_config_raw)
    provider = config["provider"]
    if provider == "none":
        raise SpeechError("Speech-to-text is off. Open Preferences to configure a provider.")
    if provider == APPLE_SPEECH_PROVIDER:
        raise SpeechError("Apple Speech runs natively in the macOS desktop app, not through mash serve.")
    if provider != AZURE_MAI_PROVIDER:
        raise SpeechError(f"Speech provider {provider} does not support backend live streaming.")
    if config.get("model") != AZURE_MAI_STREAMING_MODEL:
        raise SpeechError(
            f"The active speech model ({config.get('model') or AZURE_MAI_MODEL}) does not use live backend streaming."
        )
    stream = AzureMaiRealtimeStream(
        endpoint=config["endpoint"],
        api_key=config["api_key"],
        deployment=config.get("deployment") or AZURE_MAI_DEFAULT_DEPLOYMENT,
        on_partial=on_partial,
        on_error=on_error,
    )
    info = stream.start()
    return stream, info
