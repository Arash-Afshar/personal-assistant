# PA voice-stt

Local on-device speech-to-text for PA using
[`transcribe-cpp`](https://www.npmjs.com/package/transcribe-cpp) + a GGUF model.

Default model: **Parakeet unified EN 0.6B Q8_0**
(`parakeet-unified-en-0.6b-Q8_0.gguf`, ~730 MB).

## Setup

```bash
cd voice-stt && npm install
# Place the model at:
# ~/.local/state/pa/models/parakeet-unified-en-0.6b-Q8_0.gguf
```

## CLI

```bash
PA_VOICE_MODEL=~/.local/state/pa/models/parakeet-unified-en-0.6b-Q8_0.gguf \
  node cli.mjs /path/to/clip.wav
# → {"ok":true,"text":"…"}
```

## How PA uses it

Mic capture lives in the shell. `pa-server` serves `POST
/api/sessions/{id}/voice` and `POST /api/transcribe` itself and shells
out to this CLI (see `crates/pa-server/src/voice.rs`). The CLI deps
and model are opt-in: `./scripts/install-voice.sh`. Without them
health reports `voiceReady=false` and the mic is disabled; set
`voice_enabled = false` in `~/.config/pa/config.toml` to hide it.
