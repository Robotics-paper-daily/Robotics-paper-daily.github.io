"""Atomic publication tests for generated daily HTML."""

import importlib.util
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock


SRC_DIR = Path(__file__).resolve().parents[1] / "src"


def load_html_generator(config_overrides=None):
    captured = {}

    class Template:
        def render(self, **kwargs):
            captured["context"] = kwargs
            return "<html>new report</html>"

    class Environment:
        def __init__(self, **_):
            pass

        def get_template(self, _):
            return Template()

    jinja2 = types.ModuleType("jinja2")
    jinja2.Environment = Environment
    jinja2.FileSystemLoader = lambda _: object()

    config = types.ModuleType("config")
    config.SCORE_THRESHOLD = 7.0
    config.MAX_HEADLINE_PAPERS = 30
    config.MAX_HEADLINE_PER_TOPIC = 8
    config.MAX_HEADLINE_OTHER = 2
    config.BYPASS_TOPIC_CAP_SCORE = 9.0
    for key, value in (config_overrides or {}).items():
        setattr(config, key, value)

    ranking_spec = importlib.util.spec_from_file_location(
        "ranking_under_test",
        SRC_DIR / "ranking.py",
    )
    ranking = importlib.util.module_from_spec(ranking_spec)
    ranking_spec.loader.exec_module(ranking)

    spec = importlib.util.spec_from_file_location(
        "html_generator_under_test",
        SRC_DIR / "html_generator.py",
    )
    module = importlib.util.module_from_spec(spec)
    with mock.patch.dict(sys.modules, {"jinja2": jinja2, "config": config, "ranking": ranking}):
        spec.loader.exec_module(module)
    module._captured = captured
    return module


class HTMLGeneratorAtomicWriteTests(unittest.TestCase):
    def setUp(self):
        self.generator = load_html_generator()
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.output = self.root / "daily_html"
        self.output.mkdir()
        self.source = self.root / "2026-08-29.json"
        self.source.write_text(json.dumps([]), encoding="utf-8")

    def tearDown(self):
        self.temp_dir.cleanup()

    def generate(self):
        self.generator.generate_html_from_json(
            json_file_path=str(self.source),
            template_dir=str(self.root),
            template_name="paper_template.html",
            output_dir=str(self.output),
        )

    def test_generates_expected_daily_html(self):
        self.generate()
        self.assertEqual(
            (self.output / "2026_08_29.html").read_text(encoding="utf-8"),
            "<html>new report</html>",
        )

    def test_replace_failure_preserves_old_html_and_cleans_temp(self):
        report = self.output / "2026_08_29.html"
        report.write_text("old report", encoding="utf-8")

        with mock.patch.object(
            self.generator.os,
            "replace",
            side_effect=OSError("replace failed"),
        ):
            with self.assertRaisesRegex(OSError, "replace failed"):
                self.generate()

        self.assertEqual(report.read_text(encoding="utf-8"), "old report")
        self.assertEqual(list(self.output.glob("*.tmp")), [])

    def test_missing_json_raises_instead_of_reusing_old_html(self):
        self.source.unlink()
        with self.assertRaises(FileNotFoundError):
            self.generate()

    def test_headline_cap_diversity_and_multidim_tiebreak(self):
        # 12 AgentHarness @ 8, 2 WorldModel @ 8 (higher impact), 2 AIInfra @ 9,
        # plus 1 low-score paper @ 6; with max=6, per_topic=2, bypass=9.
        generator = load_html_generator({
            "SCORE_THRESHOLD": 7.0,
            "MAX_HEADLINE_PAPERS": 6,
            "MAX_HEADLINE_PER_TOPIC": 2,
            "BYPASS_TOPIC_CAP_SCORE": 9.0,
        })
        papers = [
            {"title": "Inf-9-A", "topic": "AIInfra", "stage1_selected": True, "overall_priority_score": 9, "potential_impact_score": 9, "novelty_claim_score": 9, "relevance_score": 10},
            {"title": "Inf-9-B", "topic": "AIInfra", "stage1_selected": True, "overall_priority_score": 9, "potential_impact_score": 9, "novelty_claim_score": 8, "relevance_score": 9},
            {"title": "Inf-9-C", "topic": "AIInfra", "stage1_selected": True, "overall_priority_score": 9, "potential_impact_score": 8, "novelty_claim_score": 8, "relevance_score": 9},
            {"title": "WM-8-Hi", "topic": "WorldModel", "stage1_selected": True, "overall_priority_score": 8, "potential_impact_score": 9, "novelty_claim_score": 8, "relevance_score": 9},
            {"title": "Ag-8-Lo", "topic": "AgentHarness", "stage1_selected": True, "overall_priority_score": 8, "potential_impact_score": 7, "novelty_claim_score": 7, "relevance_score": 8},
            {"title": "Ag-8-Hi1", "topic": "AgentHarness", "stage1_selected": True, "overall_priority_score": 8, "potential_impact_score": 8, "novelty_claim_score": 8, "relevance_score": 9},
            {"title": "Ag-8-Hi2", "topic": "AgentHarness", "stage1_selected": True, "overall_priority_score": 8, "potential_impact_score": 8, "novelty_claim_score": 8, "relevance_score": 8},
            {"title": "Ag-8-Hi3", "topic": "AgentHarness", "stage1_selected": True, "overall_priority_score": 8, "potential_impact_score": 8, "novelty_claim_score": 7, "relevance_score": 8},
            {"title": "Below-6", "topic": "PostTrainingRL", "stage1_selected": True, "overall_priority_score": 6, "potential_impact_score": 6, "novelty_claim_score": 6, "relevance_score": 7},
        ]
        self.source.write_text(json.dumps(papers), encoding="utf-8")
        generator.generate_html_from_json(
            json_file_path=str(self.source),
            template_dir=str(self.root),
            template_name="paper_template.html",
            output_dir=str(self.output),
        )
        ctx = generator._captured["context"]
        headline_titles = [p["title"] for p in ctx["papers"]]
        filtered_titles = [p["title"] for p in ctx["filtered_papers"]]
        # All 3 score-9 AIInfra bypass per_topic=2; WM-8-Hi + top 2 AgentHarness fill remaining 3 slots.
        self.assertEqual(headline_titles, ["Inf-9-A", "Inf-9-B", "Inf-9-C", "WM-8-Hi", "Ag-8-Hi1", "Ag-8-Hi2"])
        self.assertEqual(filtered_titles, ["Ag-8-Hi3", "Ag-8-Lo", "Below-6"])
        self.assertEqual(ctx["max_headline_papers"], 6)

    def test_quiet_day_respects_score_floor_without_padding(self):
        generator = load_html_generator({"SCORE_THRESHOLD": 7.0, "MAX_HEADLINE_PAPERS": 30})
        papers = [
            {"title": "Good-8", "topic": "WorldModel", "stage1_selected": True, "overall_priority_score": 8},
            {"title": "Border-6", "topic": "AIInfra", "stage1_selected": True, "overall_priority_score": 6},
        ]
        self.source.write_text(json.dumps(papers), encoding="utf-8")
        generator.generate_html_from_json(
            json_file_path=str(self.source),
            template_dir=str(self.root),
            template_name="paper_template.html",
            output_dir=str(self.output),
        )
        ctx = generator._captured["context"]
        self.assertEqual([p["title"] for p in ctx["papers"]], ["Good-8"])
        self.assertEqual([p["title"] for p in ctx["filtered_papers"]], ["Border-6"])


if __name__ == "__main__":
    unittest.main()
