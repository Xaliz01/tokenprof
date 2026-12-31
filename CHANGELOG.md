# Changelog

## 2.0.0

BREAKING: removed `optimize`

`tokenprof optimize` generated LLM-ready prompts that added extra context and instructions. Measured follow-up sessions then cost more tokens than the original prompts, because those added instructions triggered more reads and turns.

tokenprof is now a pure token profiler: it measures, explains, and compares real sessions (`report`, `inspect`, `compare`, `advise`, `audit`, `ui`, `--redact`). Use `tokenprof compare` on two real sessions to verify whether a prompt or rules change actually helped.
