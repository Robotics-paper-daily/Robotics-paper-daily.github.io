"""Shared multi-dimensional ranking and daily headline capping logic.

Used by both Stage-2 translation (``filter.translate_summaries``) and daily
HTML generation (``html_generator.generate_html_from_json``) so the exact same
bounded Top-K set of papers is translated and displayed in the headline section.
"""

from collections import Counter
from typing import Any, Optional


def _to_float(value: Any) -> float:
    try:
        return float(value) if value is not None else 0.0
    except (TypeError, ValueError):
        return 0.0


def paper_rank_key(paper: dict) -> tuple[float, float, float, float, int, float, float]:
    """Return a descending-sortable quality key for an AI-rated paper.

    Breaks ties within identical integer ``overall_priority_score`` buckets
    using impact, novelty, relevance, core-topic membership, clarity, and
    Stage-1 keyword score.
    """
    topic = str(paper.get("topic") or "Other").strip()
    in_core_topic = 0 if topic.casefold() == "other" else 1
    return (
        _to_float(paper.get("overall_priority_score")),
        _to_float(paper.get("potential_impact_score")),
        _to_float(paper.get("novelty_claim_score")),
        _to_float(paper.get("relevance_score")),
        in_core_topic,
        _to_float(paper.get("clarity_score")),
        _to_float(paper.get("stage1_score")),
    )


def select_headline_papers(
    selected_papers: list[dict],
    *,
    score_threshold: float = 7.0,
    max_papers: Optional[int] = 30,
    max_per_topic: Optional[int] = 8,
    max_other: Optional[int] = 2,
    bypass_topic_cap_score: float = 9.0,
) -> tuple[list[dict], list[dict]]:
    """Split Stage-1 selected papers into ``(headline, secondary)``.

    1. Papers with ``overall_priority_score < score_threshold`` always go to
       ``secondary`` (quality floor on quiet days).
    2. Eligible papers are ranked by :func:`paper_rank_key` descending.
    3. When ``max_papers`` is set and eligible papers exceed it:
       - Pass 1 (diversity pass): honors ``max_per_topic`` (and ``max_other``
         for ``"Other"``), while allowing landmark core-topic papers with
         ``overall_priority_score >= bypass_topic_cap_score`` to pass
         unconditionally up to ``max_papers``.
       - Pass 2 (backfill pass): if Pass 1 filled fewer than ``max_papers``,
         remaining eligible papers backfill in strict rank order so headline
         capacity is never artificially wasted.
    4. Both returned lists are sorted by :func:`paper_rank_key` descending.
    """
    ranked = sorted(selected_papers, key=paper_rank_key, reverse=True)
    eligible = [
        paper for paper in ranked
        if _to_float(paper.get("overall_priority_score")) >= score_threshold
    ]
    below_threshold = [
        paper for paper in ranked
        if _to_float(paper.get("overall_priority_score")) < score_threshold
    ]

    if max_papers is None or max_papers <= 0 or len(eligible) <= max_papers:
        return eligible, below_threshold

    headline: list[dict] = []
    deferred: list[dict] = []
    topic_counts: Counter[str] = Counter()

    for paper in eligible:
        if len(headline) >= max_papers:
            deferred.append(paper)
            continue

        topic = str(paper.get("topic") or "Other").strip() or "Other"
        is_other = topic.casefold() == "other"
        overall = _to_float(paper.get("overall_priority_score"))
        cap = max_other if is_other else max_per_topic
        bypass = (not is_other) and overall >= bypass_topic_cap_score

        if cap is not None and not bypass and topic_counts[topic] >= cap:
            deferred.append(paper)
            continue

        headline.append(paper)
        topic_counts[topic] += 1

    overflow: list[dict] = []
    for paper in deferred:
        if len(headline) < max_papers:
            headline.append(paper)
        else:
            overflow.append(paper)

    headline.sort(key=paper_rank_key, reverse=True)
    secondary = sorted(overflow + below_threshold, key=paper_rank_key, reverse=True)
    return headline, secondary
