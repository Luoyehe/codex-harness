"""Bounded provider-scoped model discovery. An ID is not a capability claim."""
from __future__ import annotations

import http.client
import json
import signal
import socket
import time
import threading
from contextlib import contextmanager
from urllib.parse import urlsplit

from .common import DeployError, require
from .provider import provider_url, small_text

MAX_CATALOG_BYTES = 1024 * 1024
MAX_CATALOG_MODELS = 1000


@contextmanager
def deadline():
    # Linux management runs on its process main thread. SIGALRM also bounds DNS,
    # TLS and slow response headers, which per-socket timeouts cannot bound.
    supported = hasattr(signal, "setitimer")
    if supported:
        require(threading.current_thread() is threading.main_thread(), "Discovery requires the manager main thread")
        previous = signal.getsignal(signal.SIGALRM)
        def expired(signum, frame):
            raise DeployError("catalog_timeout", "Provider catalog deadline exceeded")
        signal.signal(signal.SIGALRM, expired)
        old_timer = signal.setitimer(signal.ITIMER_REAL, 15)
    try:
        yield
    finally:
        if supported:
            signal.setitimer(signal.ITIMER_REAL, *old_timer)
            signal.signal(signal.SIGALRM, previous)


def parse_ids(data: bytes) -> list[dict]:
    require(len(data) <= MAX_CATALOG_BYTES, "Provider catalog exceeds 1 MiB", "catalog_budget")
    try:
        document = json.loads(data)
    except (UnicodeError, ValueError, RecursionError) as exc:
        raise DeployError("catalog_invalid", "Provider returned invalid catalog JSON") from exc
    return sorted(parse_model_entries(document), key=lambda item: item["id"])


def parse_model_entries(document: dict) -> list[dict]:
    require(isinstance(document, dict) and document.get("has_more") is not True,
            "Provider catalog is not a complete single bounded response", "catalog_invalid")
    items = document.get("data", document.get("models"))
    require(isinstance(items, list) and len(items) <= MAX_CATALOG_MODELS, "Invalid or oversized provider model list", "catalog_budget")
    ids = set()
    models = []
    for item in items:
        require(isinstance(item, dict), "Invalid provider model entry", "catalog_invalid")
        ident = small_text(item.get("id", item.get("slug")), "provider model id")
        require(ident not in ids, "Duplicate provider model id", "catalog_invalid")
        ids.add(ident)
        # Preserve only metadata actually supplied by this endpoint. ID-only
        # OpenAI lists are valid, but do not invent reasoning levels for them.
        levels = item.get("supported_reasoning_levels", item.get("supportedReasoningEfforts", []))
        require(isinstance(levels, list) and len(levels) <= 32, "Invalid reasoning metadata", "catalog_invalid")
        efforts = []
        for level in levels:
            require(isinstance(level, dict), "Invalid reasoning metadata", "catalog_invalid")
            effort = small_text(level.get("effort", level.get("reasoningEffort")), "reasoning effort", 64)
            if effort not in efforts:
                efforts.append(effort)
        default = item.get("default_reasoning_level", item.get("defaultReasoningEffort"))
        require(default is None or isinstance(default, str), "Invalid reasoning default", "catalog_invalid")
        model = {"id": ident, "defaultEffort": default, "efforts": efforts}
        modalities = item.get("input_modalities", item.get("inputModalities"))
        if modalities is not None:
            require(isinstance(modalities, list) and 0 < len(modalities) <= 3 and "text" in modalities
                    and all(value in ("text", "image", "audio") for value in modalities), "Invalid input metadata", "catalog_invalid")
            model["inputModalities"] = modalities
        context = item.get("context_window", item.get("contextWindow"))
        if context is not None:
            require(type(context) is int and 4096 <= context <= 10_000_000, "Invalid context metadata", "catalog_invalid")
            model["contextWindow"] = context
        if "supportsTools" in item:
            require(type(item["supportsTools"]) is bool, "Invalid tool metadata", "catalog_invalid")
            model["supportsTools"] = item["supportsTools"]
        elif "shell_type" in item:
            model["supportsTools"] = item["shell_type"] in ("shell_command", "unified_exec")
        if isinstance(item.get("base_instructions"), str) and item["base_instructions"]:
            model["instructions"] = item["base_instructions"]
        models.append(model)
    return models


def fetch_ids(current: dict) -> list[dict]:
    require(current.get("kind") in ("responses", "zhipu-coding"), "This provider uses the native catalog")
    api_key = current.get("apiKey", "")
    base = provider_url(current["baseUrl"], api_key, current.get("allowInsecureHttp", False))
    headers = {"Accept": "application/json"}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    status, data = fetch_catalog_response(base + "/models", headers)
    require(status not in (401, 403), "模型目录授权失败，请检查该供应商的 API Key 与套餐权限。", "catalog_unauthorized")
    require(status not in (404, 405), "该供应商没有提供兼容的模型目录接口。", "catalog_not_supported")
    require(status == 200, "模型目录请求失败；请检查供应商状态和服务地址。", "catalog_http")
    return parse_ids(data)


def fetch_catalog_response(url: str, headers: dict[str, str]) -> tuple[int, bytes]:
    """Bound the complete request, including DNS. Never follow a Location header."""
    with deadline():
        return _fetch_catalog_response(url, headers)


def _fetch_catalog_response(url: str, headers: dict[str, str]) -> tuple[int, bytes]:
    target = urlsplit(url)
    started = time.monotonic()
    connection_type = http.client.HTTPSConnection if target.scheme == "https" else http.client.HTTPConnection
    connection = connection_type(target.hostname, target.port, timeout=10)
    try:
        connection.request("GET", target.path, headers={**headers, "User-Agent": "codex-harness-model-discovery/1", "Connection": "close"})
        response = connection.getresponse()
        if response.status != 200:
            return response.status, b""
        length = response.getheader("Content-Length")
        require(length is None or (length.isdigit() and int(length) <= MAX_CATALOG_BYTES), "Catalog Content-Length exceeds budget", "catalog_budget")
        pieces, count = [], 0
        while True:
            require(time.monotonic() - started <= 15, "Provider catalog deadline exceeded", "catalog_timeout")
            piece = response.read1(min(65536, MAX_CATALOG_BYTES + 1 - count))
            if not piece:
                break
            pieces.append(piece)
            count += len(piece)
            require(count <= MAX_CATALOG_BYTES, "Provider catalog exceeds 1 MiB", "catalog_budget")
        require(length is None or count == int(length), "Incomplete provider catalog response", "catalog_unavailable")
        return response.status, b"".join(pieces)
    except (OSError, http.client.HTTPException, ValueError) as exc:
        raise DeployError("catalog_unavailable", "Provider catalog request did not complete") from exc
    finally:
        connection.close()
