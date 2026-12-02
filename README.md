# pi-custom-endpoint

> This project is a fork of the original [ratatulieoi/better-custom](https://github.com/ratatulieoi/better-custom) repository.

A better way to add custom providers for Pi and Oh My Pi (OMP).

## Features

- Add, edit, or delete custom providers from an interactive wizard
- Choose the API protocol and Base URL at provider or model level. Model overrides can be removed to inherit the provider settings.
- Supports OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Ollama-compatible endpoints, with additional protocol choices in OMP.
- Uses the running host's agent directory automatically
  - Pi: `models.json`
  - OMP: `models.yml` / `models.yaml`
- API key modes:
  - API key (stored verbatim in the active models config)
  - none (writes a placeholder so the provider still loads)
  - existing `$ENV` and `!command` keys are still resolved when re-probing
- Auto-probe `/models` for OpenAI Chat Completions and Responses endpoints, including endpoints that expose route groups
- Multi-select model picker that searches both advertised names and model IDs
- Unique provider names — the wizard refuses to overwrite an existing provider
- Use advertised text/image inputs when available; otherwise enable both by default
- In OMP, inherit thinking defaults or set the mode, allowed levels, and default level per model
- Safe delete flow for whole providers or individual models

## Install

### Pi

From npm:
```bash
pi install npm:pi-custom-endpoint
```

From GitHub:
```bash
pi install https://github.com/XOVIET-GAME/pi-custom-endpoint
```

### Oh My Pi (OMP)

> **Note:** OMP uses `bun` internally for all plugin operations (`install`, `uninstall`, `update`). Bun must be available in your system `PATH`.

**Step 1 — Install Bun & add to PATH (one-time setup):**

* **macOS / Linux:**
  ```bash
  command -v bun >/dev/null 2>&1 || curl -fsSL https://bun.sh/install | bash
  # Then restart your terminal (or run: source ~/.bashrc / source ~/.zshrc)
  ```
* **Windows — PowerShell** (run once, then open a new terminal):
  ```powershell
  # Install Bun if missing:
  if (-not (Get-Command bun -ErrorAction SilentlyContinue)) { irm bun.sh/install.ps1 | iex }
  # Add to permanent user PATH:
  [System.Environment]::SetEnvironmentVariable("Path", $env:Path + ";$env:USERPROFILE\.bun\bin", "User")
  ```
  > ⚠️ These commands require **PowerShell** (`pwsh` or `Windows PowerShell`), not `cmd.exe`.  
  > If using **cmd.exe**, use this instead for the current session:
  > ```cmd
  > set PATH=%PATH%;%USERPROFILE%\.bun\bin
  > ```

**Step 2 — Install extension:**

```bash
# From npm:
omp install pi-custom-endpoint

# From GitHub:
omp install https://github.com/XOVIET-GAME/pi-custom-endpoint
```

### Update

**Pi:**
```bash
# Re-install from npm to update:
pi install npm:pi-custom-endpoint@latest

# Or update directly if installed via npm:
pi update pi-custom-endpoint
```

**Oh My Pi (OMP):**
```bash
# Update to latest npm release:
omp install pi-custom-endpoint@latest

# Or force re-install:
omp install pi-custom-endpoint --force
```

### Uninstall / Remove

**Pi:**
```bash
pi remove pi-custom-endpoint
```

**Oh My Pi (OMP):**
```bash
omp plugin uninstall pi-custom-endpoint
```
> **Note (Windows):** If you see `Error: Executable not found in $PATH: "bun"`, add Bun to your PATH first (see install steps above), then open a new terminal and retry.

## Usage

After installing, reload pi if needed, then run:

```text
/endpoint-custom
```

The wizard can:

1. Add a provider
2. Edit a provider
3. Delete a provider

### Add a provider

Guides you through:

- API protocol (or the Ollama preset)
- provider Base URL
- provider name (must be unique)
- API key method (API key or none)
- model discovery (auto-probe `/models` for OpenAI-compatible lists) or manual model entry

For manual entries and model lists without capability metadata, the wizard defaults to `input: ["text", "image"]`, leaves `reasoning` and `thinking` unset in OMP, and keeps the existing `xhigh` default in Pi.

### Import models and route groups

Choose **Auto probe from /models** for an OpenAI Chat Completions or Responses endpoint. If the response includes a display name, the picker shows it next to the model ID, for example `My Route (group/my-route)`. You can search by either value. The wizard saves the name for display and uses the returned ID for requests.

New entries also import advertised text/image input, context window, output limit, and reasoning support when present. In OMP, the wizard imports only recognized thinking levels and does not set a default level. Probed entries inherit the provider's selected API protocol. **Re-probe for new models** adds entries without changing existing model settings.

### Edit a provider

Pick a provider, then choose:

- API protocol and Base URL — edit the provider defaults without changing model overrides
- Re-probe for new models — query `/models` again and add ones not yet configured
- Set context window (all models) — change only `contextWindow` for each model
- Edit per model:
  - API protocol — choose a protocol or **Inherit provider API**
  - Base URL — enter a model-specific URL, leave blank to keep it, or enter `-` to inherit the provider URL
  - Reasoning — in OMP, inherit the defaults, disable or enable reasoning, or configure thinking explicitly; in Pi, set the reasoning ceiling (`off` → `max`)
  - Vision, context window, max output tokens, HTTP headers, or delete the model
- Add models manually
- Rename provider — change the provider name (key) in the active models config

### Delete a provider

Lists configured providers and removes the selected one after confirmation.

## How reasoning maps to Pi and OMP

In OMP, go to **Edit per model → Reasoning → Configure thinking** to choose:

1. The request mode: `effort`, `budget`, `google-level`, `anthropic-adaptive`, or `anthropic-budget-effort`.
2. The allowed levels, from `minimal` to `max`. Use Space to toggle individual levels and Enter to confirm.
3. The model's default: one of the allowed levels, or **Use OMP's default level**.

The wizard uses the saved configuration first, then the model's current OMP registry entry to preselect options. It does not probe whether a backend accepts a level. **Inherit OMP defaults** removes the model's `reasoning`, `thinking`, and legacy `thinkingLevelMap` fields. **Enable reasoning with OMP defaults** leaves the level list to OMP, and **Disable reasoning** sets `reasoning: false`.

The existing ceiling and provider alias editor is still available in OMP and remains the Pi editor. An alias such as `xhigh → max` changes what is sent for `xhigh`; it does not add the `max` level to OMP. To make `max` selectable in OMP, add `max` to the allowed levels.

## Configuration

The extension uses the host-provided agent directory instead of hard-coding
`~/.pi/agent`. Existing `models.yml`, `models.yaml`, or `models.json` files are
kept in their current format. A fresh OMP config is created as `models.yml`;
normal Pi continues to use `models.json`.

Saving YAML rewrites its formatting and does not preserve comments.

## Test loading on old and new OMP

On Linux x86_64 with `python3`, `npm`, `curl` and Bubblewrap (`bwrap`), run from the repository root:

```bash
python3 -I tests/omp_compat.py
```

No OMP installation or binary paths are needed. The script downloads OMP 19.1.0 and 19.4.1, verifies their SHA-256 checksums, and loads the checkout's `index.ts` in each version. It checks the registered slash commands and prints `PASS` for each version that registers `/endpoint-custom`. This test does not open the menu or call a model API.

The script uses separate temporary homes, leaves your installed OMP and `~/.omp` alone, and removes its downloads when it exits.

## Files

- `index.ts` — extension entry point
- `package.json` — pi package manifest

## License

MIT
