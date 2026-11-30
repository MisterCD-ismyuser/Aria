# Model Sources

Aria's Auto-Time features (speech transcription and vocal separation) download
their models from public sources. Nothing is bundled in the AppImage, and no
configuration is required.

## Where models come from

Aria prefers frozen copies under the `MisterCD` HuggingFace account, using the
same repository name as upstream. If a frozen copy is unavailable, it falls
back to the original repository automatically.

| Model | Upstream repository | License |
|-------|---------------------|---------|
| Parakeet TDT 0.6B | `nvidia/parakeet-tdt-0.6b-v3` | CC-BY-4.0 |
| Parakeet TDT 1.1B | `nvidia/parakeet-tdt-1.1b` | CC-BY-4.0 |
| Qwen3-ASR 0.6B | `Qwen/Qwen3-ASR-0.6B` | Apache-2.0 |
| Qwen3-ASR 1.7B | `Qwen/Qwen3-ASR-1.7B` | Apache-2.0 |
| Qwen3 ForcedAligner 0.6B | `Qwen/Qwen3-ForcedAligner-0.6B` | Apache-2.0 |
| Whisper Small | `openai/whisper-small` | Apache-2.0 |
| Demucs (fast) | `adefossez/HTDemucs` | Demucs project (MIT); weights as published |
| Demucs (best quality) | `adefossez/HTDemucs-ft` | Demucs project (MIT); weights as published |
| BS-RoFormer | `audio-separator` model list | See upstream |

Frozen mirrors:

- `MisterCD/parakeet-tdt-0.6b-v3`, `MisterCD/parakeet-tdt-1.1b`
- `MisterCD/Qwen3-ASR-0.6B`, `MisterCD/Qwen3-ASR-1.7B`,
  `MisterCD/Qwen3-ForcedAligner-0.6B`
- `MisterCD/whisper-small`
- `MisterCD/HTDemucs`, `MisterCD/HTDemucs-ft`

The BS-RoFormer checkpoint is a single file in `MisterCD/aria-at-models`.

## Cache

Downloads are cached in the standard HuggingFace cache
(`~/.cache/huggingface/hub`) and, for BS-RoFormer, in
`~/.cache/Aria/audio-separator/`. They survive app updates. Manage Models
shows what is cached and lets you delete or re-download each model.

## Licensing

The models above keep their own licenses; if you redistribute a frozen mirror,
keep the upstream license files with it.
