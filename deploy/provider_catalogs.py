"""Catalog metadata comes from provider responses or the vendor's Codex guide."""
from __future__ import annotations

import json
import re

from . import catalog
from .common import DeployError, require
from .provider import validate_catalog

ZHIPU_SOURCE = "https://docs.bigmodel.cn/cn/coding-plan/tool/codex"


def _document_json(text: str):
    if text.lstrip().startswith("{"):
        yield json.loads(text)
        return
    # Mintlify exports tabs and their fenced samples as Markdown blockquotes.
    # Only decode complete JSON fences, ignoring prose and other code examples.
    fence = ""
    body = None
    for line in text.splitlines():
        line = re.sub(r"^[ \t]*(?:>[ \t]*)+", "", line)
        marker = line.strip()
        if not fence:
            opening = re.fullmatch(r"(`{3,}|~{3,})([^`~]*)", marker)
            if opening:
                fence, info = opening.groups()
                body = [] if info.strip().split()[:1] == ["json"] else None
        elif marker.startswith(fence) and not marker.strip(fence[0]):
            if body is not None:
                example = "\n".join(body)
                try:
                    yield json.loads(example)
                except ValueError:
                    if '"models"' in example:
                        raise
            fence = ""
            body = None
        elif body is not None:
            body.append(line)
    require(body is None, "智谱官方文档中的 JSON 代码块不完整。", "catalog_invalid")


def parse_zhipu_document(data: bytes) -> list[dict]:
    require(len(data) <= catalog.MAX_CATALOG_BYTES, "智谱官方目录超过大小限制。", "catalog_budget")
    try:
        documents = [item for item in _document_json(data.decode("utf-8-sig"))
                     if isinstance(item, dict) and isinstance(item.get("models"), list)
                     and any(isinstance(row, dict) and "slug" in row and "supported_reasoning_levels" in row
                             for row in item["models"])]
        require(len(documents) == 1, "智谱官方文档缺少可识别的唯一 Codex 模型目录。", "catalog_invalid")
        document = documents[0]
        items = document["models"]
        require(isinstance(items, list) and 0 < len(items) <= catalog.MAX_CATALOG_MODELS,
                "智谱官方模型目录为空或超过数量限制。", "catalog_budget")
        fields = ("slug", "default_reasoning_level", "supported_reasoning_levels", "shell_type", "input_modalities", "context_window")
        visible = []
        for item in items:
            require(isinstance(item, dict) and isinstance(item.get("slug"), str) and "supported_reasoning_levels" in item
                    and type(item.get("priority", 0)) is int, "智谱官方 Codex 模型条目格式异常。", "catalog_invalid")
            if item.get("visibility", "list") != "list" or item.get("supported_in_api") is False:
                continue
            # Only model identifiers and capabilities belong to the public guide.
            # Instruction text and tool definitions remain under local control.
            model = {key: item[key] for key in fields if key in item}
            if "input_modalities" in model:
                values = model["input_modalities"]
                require(isinstance(values, list) and 0 < len(values) <= 32
                        and all(isinstance(value, str) for value in values), "智谱模型输入能力格式异常。", "catalog_invalid")
                model["input_modalities"] = [v for v in values if v in ("text", "image", "audio")]
            visible.append((item.get("priority", 2**31), model))
        require(visible, "智谱官方目录中没有可显示的 Codex 模型。", "catalog_invalid")
        models = [model for _, model in sorted(visible, key=lambda row: row[0])]
        return catalog.parse_model_entries({"models": models, "has_more": document.get("has_more")})
    except (UnicodeError, ValueError, RecursionError) as exc:
        raise DeployError("catalog_invalid", "无法解析智谱官方 Codex 模型目录。") from exc


def zhipu_documented_models() -> list[dict]:
    # Public model metadata. No account keys or provider-controlled endpoint.
    status, data = catalog.fetch_catalog_response(ZHIPU_SOURCE + ".md", {"Accept": "text/markdown"})
    require(status == 200, f"智谱官方 Codex 模型目录请求失败（HTTP {status}）。", "catalog_http")
    return parse_zhipu_document(data)


def discover(settings: dict) -> tuple[list[dict], str]:
    from .catalog import fetch_ids
    if settings["kind"] != "zhipu-coding":
        return [{**row, "toolsSource": "provider"} if "supportsTools" in row else
                {**row, "supportsTools": settings.get("supportsTools", True), "toolsSource": "configured"}
                for row in fetch_ids(settings)], "provider"
    # Coding Plan documents models.json, not an OpenAI /models discovery API.
    # Display this source explicitly; this is not a credential entitlement test.
    return zhipu_documented_models(), "vendor-documentation"


def _keeps_local_capabilities(saved: dict) -> bool:
    if saved.get("toolsSource"):
        return saved["toolsSource"] == "administrator"
    # Older installations stored no origin marker. Only these exact capabilities
    # could have been generated by the built-in pre-discovery Codex example.
    legacy = {"glm-5.3": (1048576, ["high", "low", "max"]), "glm-5-turbo": (204800, [])}
    return (saved.get("contextWindow"), sorted(saved.get("efforts", []))) != legacy.get(saved["id"]) or not (
        saved.get("defaultEffort") == "max" and saved.get("inputModalities") == ["text"] and saved.get("supportsTools") is True)


def apply_discovery(settings: dict) -> dict:
    rows, source = discover(settings)
    if source == "vendor-documentation":
        # The guide is an example directory. Keep omitted models and deliberate
        # administrator overrides while updating the capabilities it documents.
        merged = {model["id"]: {**model, "toolsSource": "provider"} for model in rows}
        for saved in settings.get("models", []):
            ident = saved["id"]
            if ident not in merged:
                merged[ident] = saved
            elif _keeps_local_capabilities(saved):
                merged[ident] = {**saved, "toolsSource": "administrator"}
            elif saved.get("instructions"):
                merged[ident]["instructions"] = saved["instructions"]
        rows = list(merged.values())
    result = validate_catalog({"expectedRevision": settings["revision"], "models": rows}, settings)
    if not result.get("model") and rows:
        result["model"] = rows[0]["id"]
    result["catalogSource"] = ZHIPU_SOURCE if source == "vendor-documentation" else "provider"
    result.pop("catalogError", None)
    return result


def initialize(settings: dict) -> dict:
    """Save configuration even when discovery is unavailable; never fake IDs."""
    if settings["kind"] not in ("responses", "zhipu-coding"):
        return settings
    if settings.get("models"):
        return settings if settings.get("model") else {**settings, "model": settings["models"][0]["id"]}
    try:
        return apply_discovery(settings)
    except DeployError as error:
        return {**settings, "catalogError": str(error)}
