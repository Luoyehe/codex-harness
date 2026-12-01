"""Offline checks for the documented Codex catalog and production refresh path."""
import copy
import json
import unittest
from unittest.mock import patch

from deploy import catalog
from deploy.common import DeployError
from deploy.provider_catalogs import apply_discovery, parse_zhipu_document


def model(slug, priority=0):
    return {"slug": slug, "priority": priority, "supported_reasoning_levels": [{"effort": "max"}],
            "default_reasoning_level": "max", "input_modalities": ["text", "image", "audio"],
            "shell_type": "shell_command", "context_window": 1048576,
            "base_instructions": "Sample guide prose", "visibility": "list", "supported_in_api": True}


def document(*items):
    return json.dumps({"models": items}).encode()


class ZhipuCatalogTest(unittest.TestCase):
    def test_mintlify_markdown_and_raw_catalog(self):
        raw = document(model("aaa", 10), model("zzz", 0))
        markdown = ("> ```json\n> {\"models\": [\"an unrelated setting\"]}\n> ```\n"
                    "> ```toml\n> model = \"ignored\"\n> ```\n"
                    "> ```json theme={null}\n> " + raw.decode() + "\n> ```\n")
        rows = parse_zhipu_document(markdown.encode())
        self.assertEqual(rows, parse_zhipu_document(raw))
        self.assertEqual([r["id"] for r in rows], ["zzz", "aaa"])
        self.assertEqual(rows[0], {"id": "zzz", "efforts": ["max"], "defaultEffort": "max",
                                   "supportsTools": True, "inputModalities": ["text", "image", "audio"],
                                   "contextWindow": 1048576})

    def test_reads_only_codex_models_and_plain_capability_fields(self):
        visible = {**model("shown"), "input_modalities": ["text", "image", "future-media"]}
        hidden = {**model("hidden"), "visibility": "hide"}
        disabled = {**model("unavailable"), "supported_in_api": False}
        payload = json.dumps({"models": [visible, hidden, disabled],
                              "data": [{"id": "outside-the-codex-catalog", "base_instructions": "unrelated"}]}).encode()
        rows = parse_zhipu_document(payload)
        self.assertEqual([r["id"] for r in rows], ["shown"])
        self.assertNotIn("instructions", rows[0])
        self.assertEqual(rows[0]["inputModalities"], ["text", "image"])

    def test_invalid_partial_ambiguous_and_excessive_documents(self):
        item = model("same")
        sample = b"```json\n" + document(item) + b"\n```\n"
        for source in (sample + sample, sample[:-4], b'{"models":[]}', b"<html></html>",
                       document(item, {"slug": "broken"}), document(item, item), document({**item, "priority": "0"}),
                       document({**item, "visibility": "hide"}), document({**item, "input_modalities": [False]}),
                       json.dumps({"has_more": True, "models": [item]}).encode(), b"x" * (catalog.MAX_CATALOG_BYTES + 1),
                       document(*[model(str(i)) for i in range(catalog.MAX_CATALOG_MODELS + 1)])):
            with self.subTest(size=len(source), prefix=source[:50]), self.assertRaises(DeployError):
                parse_zhipu_document(source)

    def test_refresh_uses_only_public_fixed_https_document(self):
        settings = {"kind": "zhipu-coding", "revision": "before", "apiKey": "unit-test-value",
                    "baseUrl": "https://provider.example.invalid/v1"}
        raw = document(model("published"))
        with patch("deploy.catalog.http.client.HTTPSConnection") as client:
            response = client.return_value.getresponse.return_value
            response.status = 200
            response.getheader.return_value = str(len(raw))
            response.read1.side_effect = (raw, b"")
            result = apply_discovery(settings)
        client.assert_called_once_with("docs.bigmodel.cn", None, timeout=10)
        request = client.return_value.request
        request.assert_called_once()
        self.assertEqual(request.call_args.args, ("GET", "/cn/coding-plan/tool/codex.md"))
        self.assertNotIn("Authorization", request.call_args.kwargs["headers"])
        self.assertEqual(result["model"], "published")
        self.assertNotEqual(result["models"][0]["instructions"], "Sample guide prose")

    def test_http_failure_and_limits_preserve_existing_settings(self):
        settings = {"kind": "zhipu-coding", "model": "saved", "revision": "old",
                    "models": [{"id": "saved", "efforts": [], "defaultEffort": None}]}
        original = copy.deepcopy(settings)
        for status, size, pieces, error in ((302, None, (), "catalog_http"),
                                            (503, None, (), "catalog_http"),
                                            (200, str(catalog.MAX_CATALOG_BYTES + 1), (), "catalog_budget"),
                                            (200, None, (b"x" * catalog.MAX_CATALOG_BYTES, b"x"), "catalog_budget"),
                                            (200, "1000", (b"{}", b""), "catalog_unavailable")):
            with self.subTest(status=status, size=size), patch("deploy.catalog.http.client.HTTPSConnection") as client:
                response = client.return_value.getresponse.return_value
                response.status = status
                response.getheader.return_value = size
                response.read1.side_effect = pieces
                with self.assertRaises(DeployError) as error_context:
                    apply_discovery(settings)
                self.assertEqual(error_context.exception.code, error)
                self.assertEqual(client.return_value.request.call_count, 1)
                self.assertEqual(settings, original)

    def test_automatic_refresh_retains_omissions_overrides_instructions_and_selected_model(self):
        saved = {"efforts": [], "defaultEffort": None, "inputModalities": ["text"], "supportsTools": False}
        settings = {"kind": "zhipu-coding", "revision": "old", "model": "omitted",
                    "models": [{**saved, "id": "omitted"}, {**saved, "id": "override", "toolsSource": "administrator"},
                               {**saved, "id": "refreshed", "instructions": "Administrator instruction", "toolsSource": "provider"}]}
        new_catalog = document(model("refreshed"), model("override"), model("new"))
        with patch("deploy.catalog.fetch_catalog_response", return_value=(200, new_catalog)):
            result = apply_discovery(settings)
            first = apply_discovery({"kind": "zhipu-coding", "revision": "new"})
        items = {row["id"]: row for row in result["models"]}
        self.assertEqual(set(items), {"omitted", "override", "refreshed", "new"})
        self.assertEqual(result["model"], "omitted")
        self.assertFalse(items["override"]["supportsTools"])
        self.assertEqual(items["override"]["inputModalities"], ["text"])
        self.assertEqual(items["refreshed"]["instructions"], "Administrator instruction")
        self.assertTrue(items["refreshed"]["supportsTools"])
        self.assertEqual(first["model"], "refreshed")

    def test_pre_discovery_catalog_preserves_unmarked_manual_entries(self):
        old = {"id": "glm-5.3", "defaultEffort": "max", "efforts": ["high", "low", "max"],
               "contextWindow": 1048576, "inputModalities": ["text"], "supportsTools": True,
               "instructions": "Existing local instructions"}
        changed_turbo = {**old, "id": "glm-5-turbo", "efforts": [], "contextWindow": 32768}
        manually_added = {**old, "id": "other", "contextWindow": 32768}
        settings = {"kind": "zhipu-coding", "revision": "before", "model": "other",
                    "models": [old, changed_turbo, manually_added]}
        published = document(model("glm-5.3"), model("glm-5-turbo"), model("other"), model("added"))
        with patch("deploy.catalog.fetch_catalog_response", return_value=(200, published)):
            value = apply_discovery(settings)
            result = apply_discovery(value)
        self.assertEqual(result["revision"], value["revision"])
        rows = {r["id"]: r for r in result["models"]}
        self.assertEqual(rows["other"]["toolsSource"], "administrator")
        self.assertEqual(rows["glm-5-turbo"]["contextWindow"], 32768)
        self.assertEqual(rows["glm-5-turbo"]["toolsSource"], "administrator")
        self.assertEqual(rows["glm-5.3"]["toolsSource"], "provider")
        self.assertIn("image", rows["glm-5.3"]["inputModalities"])
        self.assertEqual(rows["glm-5.3"]["instructions"], "Existing local instructions")
        self.assertEqual(rows["added"]["toolsSource"], "provider")
        self.assertEqual(result["model"], "other")


if __name__ == "__main__":
    unittest.main()
