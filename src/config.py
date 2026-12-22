"""Centralized configuration for the daily-arxiv pipeline.

All knobs that influence what counts as a "relevant" paper live here, so
adjusting the funnel never requires touching multiple files.

The pipeline operates in two stages:
  1. Stage 1 (keyword prefilter, no LLM): score each paper against keyword
     tiers. Papers scoring at least ``STAGE1_PASS_THRESHOLD`` proceed;
     Tier-3 hits (or title-only Tier-3 hits) force a hard reject regardless
     of other signal.
  2. Stage 2 (LLM rating): only papers passing Stage 1 are sent to the
     LLM for fine-grained scoring (relevance / novelty / clarity /
     impact / overall) plus topic classification and tldr.

Six research lines anchor the dual-track radar (General AI + Physical World):
  - WorldModel: World Models, World Action Models (WAM), JEPA, physical sims
  - AgentHarness: Autonomous Agents, RUA (Robot-Use Agents), CUA, Harnesses
  - PostTrainingRL: RLVR, reasoning post-training, test-time scaling, verifiers
  - MemoryContinual: Agent memory, continual/online learning, test-time training
  - FoundationArch: Next-gen foundation architectures, scaling, native multimodal
  - AIInfra: LLM/WM serving, KV cache, distributed training, RL rollout & kernels

Explicitly excluded: Autonomous Driving, VLA, VLN, and narrow robotics outside
WorldModel/WAM/JEPA and RUA.
"""

# ============================================================================
# arXiv categories to harvest
# ============================================================================

ARXIV_CATEGORIES: tuple[str, ...] = (
    "cs.AI",
    "cs.LG",
    "cs.CL",
    "cs.RO",
    "cs.CV",
    "cs.DC",
)

# ============================================================================
# Stage 1 — keyword tiers
# ============================================================================
# Multi-word phrases (KEYWORDS lists) are matched after normalizing whitespace
# and hyphens; short tokens (TOKENS lists) get explicit \b...\b boundaries to
# avoid substring collisions.

# Tier 0 — direct, high-precision hits on the six core lines.
# Single hit in abstract (=5) or title (=10) clears STAGE1_PASS_THRESHOLD.
TIER0_KEYWORDS: tuple[str, ...] = (
    # ---- World Models / WAM / JEPA ----
    "world model",
    "world action model",
    "action world model",
    "video world model",
    "neural world model",
    "generative world model",
    "predictive world model",
    "latent world model",
    "latent dynamics model",
    "latent dynamic model",
    "interactive world model",
    "world simulator",
    "world simulation",
    "joint embedding predictive architecture",
    "v-jepa",
    "i-jepa",
    # ---- Agent Harness / RUA / CUA / Autonomous Agents ----
    "robot-use agent",
    "robot use agent",
    "computer-use agent",
    "computer use agent",
    "gui agent",
    "os agent",
    "browser agent",
    "coding agent",
    "code agent",
    "software engineering agent",
    "swe-bench",
    "agent harness",
    "agentic harness",
    "agentic workflow",
    "agentic system",
    "agentic rl",
    "agentic reinforcement learning",
    "agentic post-training",
    "tool-use agent",
    "tool use agent",
    "deep research agent",
    "self-evolving agent",
    "self-improving agent",
    "long-horizon agent",
    "autonomous agent",
    "model context protocol",
    # ---- Post-Training / RLVR / Test-Time Scaling ----
    "verifiable reward",
    "reinforcement learning with verifiable",
    "test-time scaling",
    "test time scaling",
    "test-time compute",
    "test time compute",
    "inference-time scaling",
    "inference time scaling",
    "process reward model",
    "large reasoning model",
    "reasoning model",
    "on-policy distillation",
    "rl post-training",
    "reinforcement fine-tuning",
    "reinforcement finetuning",
    "group relative policy optimization",
    "self-play rl",
    # ---- Memory & Continual / Test-Time Learning ----
    "agent memory",
    "agentic memory",
    "episodic memory",
    "long-term memory",
    "working memory",
    "context compaction",
    "context management",
    "context engineering",
    "continual learning",
    "lifelong learning",
    "test-time training",
    "test time training",
    "test-time adaptation",
    "catastrophic forgetting",
    "memory consolidation",
    "parametric memory",
    # ---- Foundation Architecture & Scaling ----
    "diffusion language model",
    "masked diffusion",
    "discrete diffusion",
    "linear attention",
    "state space model",
    "mixture of experts",
    "mixture-of-experts",
    "latent reasoning",
    "latent chain-of-thought",
    "continuous thought",
    "scaling law",
    "native multimodal",
    "unified multimodal",
    "sparse attention",
    # ---- AI Infra / Serving / Training Systems / Kernels ----
    "kv cache",
    "kv-cache",
    "speculative decoding",
    "disaggregated prefill",
    "disaggregated serving",
    "prefill-decode",
    "llm serving",
    "llm inference",
    "inference serving",
    "inference engine",
    "prefix caching",
    "pagedattention",
    "flashattention",
    "triton kernel",
    "cuda kernel",
    "gpu kernel",
    "fp4 quantization",
    "fp8 quantization",
    "fp8 training",
    "tensor parallelism",
    "pipeline parallelism",
    "expert parallelism",
    "context parallelism",
    "sequence parallelism",
    "distributed training",
    "rl rollout",
    "rollout engine",
    "async rl",
    "asynchronous rl",
    "activation checkpointing",
    "all-to-all communication",
    "zero-bubble",
    "kernel fusion",
)

TIER0_TOKENS: tuple[str, ...] = (
    "jepa",
    "rlvr",
    "grpo",
    "vllm",
    "sglang",
)

# Tier 1 — strong supporting signals that need co-occurrence or a title hit
# paired with abstract support to clear STAGE1_PASS_THRESHOLD.
TIER1_KEYWORDS: tuple[str, ...] = (
    # World / dynamics
    "latent dynamics",
    "action-conditioned",
    "action conditioned",
    "dynamics model",
    "model-based reinforcement learning",
    "model-based rl",
    "physics simulation",
    "world representation",
    # Agents / harness
    "tool calling",
    "function calling",
    "tool use",
    "multi-agent",
    "web agent",
    "desktop agent",
    "mobile agent",
    "sandbox execution",
    "agent benchmark",
    "agent scaffold",
    "harness",
    # Post-training / reasoning
    "post-training",
    "post training",
    "reward model",
    "reward hacking",
    "preference optimization",
    "chain-of-thought",
    "chain of thought",
    "self-improvement",
    "self-correction",
    "synthetic data",
    "verifier",
    "tree search",
    "monte carlo tree search",
    "on-policy",
    "policy optimization",
    "direct preference optimization",
    # Memory / continual
    "long-context",
    "long context",
    "context window",
    "memory-augmented",
    "memory bank",
    "memory retrieval",
    "test-time",
    # Foundation arch
    "sub-quadratic",
    "mamba",
    "hybrid architecture",
    # AI Infra / systems
    "quantization",
    "low-bit",
    "decoding latency",
    "time to first token",
    "batch scheduling",
    "gpu cluster",
    "gpu utilization",
    "communication overhead",
    "memory footprint",
    "memory bandwidth",
    "token throughput",
    "compiler optimization",
    "inference acceleration",
    "serving system",
    "throughput optimization",
    "offloading",
    "megatron",
)

TIER1_TOKENS: tuple[str, ...] = (
    "rua",
    "cua",
)

# Tier 2 — weak context. Useful only when paired with Tier-1 hits.
TIER2_KEYWORDS: tuple[str, ...] = (
    "reinforcement learning",
    "large language model",
    "diffusion model",
    "video generation",
    "reasoning",
    "distillation",
    "pruning",
    "sparsity",
    "parallelism",
    "latency",
    "throughput",
    "embodied",
)

TIER2_TOKENS: tuple[str, ...] = (
    "llm",
    "vlm",
    "moe",
    "ssm",
    "mcts",
    "dpo",
    "ppo",
    "fp8",
    "fp4",
    "int4",
)

# Tier 3 — hard exclusions across title + abstract. Hitting any forces rejection.
TIER3_KEYWORDS: tuple[str, ...] = (
    # ---- Autonomous Driving (explicitly excluded) ----
    "autonomous driving",
    "self-driving",
    "self driving",
    "end-to-end driving",
    "end to end driving",
    "driving world model",
    "driving foundation model",
    "closed-loop driving",
    "closed loop driving",
    "autonomous vehicle",
    "bev perception",
    "occupancy prediction",
    "occupancy network",
    "nuscenes",
    "waymo",
    "carla",
    "navsim",
    "vehicle trajectory",
    # ---- VLN (explicitly excluded) ----
    "vision-language-navigation",
    "vision language navigation",
    "vision-and-language navigation",
    "vision and language navigation",
    # ---- Off-topic domains ----
    "medical imaging",
    "radiology",
    "pathology",
    "histology",
    "clinical diagnosis",
    "protein structure",
    "drug discovery",
    "molecular design",
    "single-cell",
    "dna sequencing",
    "speech recognition",
    "automatic speech recognition",
    "text-to-speech",
    "speech synthesis",
    "machine translation",
    "sentiment analysis",
    "recommendation system",
    "collaborative filtering",
    "stock prediction",
    "ctr prediction",
    "click-through rate",
)

TIER3_TOKENS: tuple[str, ...] = (
    "vln",
    "genomics",
)

# Title-only Tier-3 exclusions: reject papers *about* VLA in Stage 1 without
# falsely killing WAM / RUA / World Model papers that merely contrast against
# VLA in their abstract ("Unlike existing VLA models...").
TIER3_TITLE_KEYWORDS: tuple[str, ...] = (
    "vision-language-action",
    "vision language action",
    "vla model",
    "vla policy",
    "vla pretraining",
)

TIER3_TITLE_TOKENS: tuple[str, ...] = (
    "vla",
)


# ============================================================================
# Stage 1 — scoring weights
# ============================================================================

TIER0_WEIGHT: int = 5
TIER1_WEIGHT: int = 2
TIER2_WEIGHT: int = 1
TIER3_WEIGHT: int = -20

# Per-tier caps prevent any single tier from saturating the score on its own.
# TIER2_CAP=2 ensures a lone weak Tier-1 hit (2) + generic "LLM"/"reasoning"
# mentions cannot clear STAGE1_PASS_THRESHOLD=5 without stronger topical signal.
TIER0_CAP: int = 12
TIER1_CAP: int = 6
TIER2_CAP: int = 2

# Hits in the title count more than hits in the abstract.
TITLE_MULTIPLIER: float = 2.0

# No category gets an automatic free pass anymore: every paper must match real
# topic signals in Tier 0 / Tier 1.
CATEGORY_BONUS: dict[str, int] = {}

# Minimum total Stage-1 score to advance to LLM rating.
# Calibration: a single Tier-0 abstract hit (=5) passes; a Tier-1 title hit (4)
# plus one Tier-1 abstract hit (2) or Tier-2 hit (1) passes; 3 Tier-1 abstract
# hits (=6) pass; generic single hits do not.
STAGE1_PASS_THRESHOLD: int = 5


# ============================================================================
# Stage 2 — topic enumeration
# ============================================================================
# The LLM picks one bucket per paper. After correction retries, an unknown
# nonempty topic becomes "Other" only when all other rating fields are valid.

TOPICS: tuple[str, ...] = (
    "WorldModel",
    "AgentHarness",
    "PostTrainingRL",
    "MemoryContinual",
    "FoundationArch",
    "AIInfra",
    "Other",
)


# ============================================================================
# Display + cost thresholds
# ============================================================================

# In each daily HTML report, papers must clear SCORE_THRESHOLD to be eligible
# for the headline section (quality floor on quiet days), and at most
# MAX_HEADLINE_PAPERS enter the headline section (ceiling on busy days).
SCORE_THRESHOLD: float = 7.0
MAX_HEADLINE_PAPERS: int = 30

# Soft per-topic cap during Pass 1 of headline selection so one hot track does
# not monopolize all 30 slots on routine 7-8 papers. Landmark core-topic papers
# (overall >= BYPASS_TOPIC_CAP_SCORE) bypass this cap, and Pass 2 backfills
# unused slots up to MAX_HEADLINE_PAPERS in strict rank order.
MAX_HEADLINE_PER_TOPIC: int = 8
MAX_HEADLINE_OTHER: int = 2
BYPASS_TOPIC_CAP_SCORE: float = 9.0

# Only translate the full English abstract to Chinese for the selected headline
# papers (overall >= TRANSLATION_MIN_SCORE and within MAX_HEADLINE_PAPERS).
TRANSLATION_MIN_SCORE: float = 7.0
