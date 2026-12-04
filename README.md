# pi-custom-endpoint

> This project is a fork of the original [ratatulieoi/better-custom](https://github.com/ratatulieoi/better-custom) repository.

A better way to add custom providers for Pi and Oh My Pi (OMP).

## Features

- Add, edit, or delete custom providers from an interactive wizard
- Supports:
  - OpenAI-compatible endpoints
  - Anthropic-compatible endpoints
  - Ollama-compatible endpoints
- Uses the running host's agent directory automatically
  - Pi: `models.json`
  - OMP: `models.yml` / `models.yaml`
- API key modes:
  - API key (stored verbatim in the active models config)
  - none (writes a placeholder so the provider still loads)
  - existing `$ENV` and `!command` keys are still resolved when re-probing
- Auto-probe `/models` for OpenAI-compatible endpoints
- Multi-select model picker for probed models
- Unique provider names — the wizard refuses to overwrite an existing provider
- Image input enabled by default (`input: ["text", "image"]`) so vision-capable
  models receive images instead of having them silently dropped
- Reasoning enabled by default at the `xhigh` ceiling for newly added models (selectable up to `max`)
- Safe delete flow for whole providers or individual models

## Install

### Pi

From npm:
```bash
pi install npm:pi-custom-endpoint
```

From GitHub:
```bash
pi install https://github.com/crowforkotlin/pi-custom-endpoint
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
omp install https://github.com/crowforkotlin/pi-custom-endpoint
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
4. Export or import a configuration backup

### Add a provider

Guides you through:

- provider style (OpenAI / Anthropic / Ollama)
- endpoint
- provider name (must be unique)
- API key method (API key or none)
- model discovery (auto-probe `/models`) or manual model entry

Newly added models default to `input: ["text", "image"]` and `reasoning: true`
at the `xhigh` ceiling (selectable up to `max`). Tune any of this later via Edit provider.

### Edit a provider

Pick a provider, then choose:

- Re-probe for new models — query `/models` again and add ones not yet configured
- Set context window (all models) — apply one `contextWindow` to every model
- Edit per model — pick a model and edit a single field:
  - Reasoning ceiling (`off` → `max`)
  - Vision (text+image vs text-only)
  - Context window
  - Max output tokens
  - Headers / endpoint override (per-model `baseUrl` and JSON `headers`)
  - Delete this model
- Add models manually
- Rename provider — change the provider name (key) in the active models config

Per-model edits change one field in place, so untouched fields (cost, headers,
overrides) are preserved.

### Delete a provider

Lists configured providers and removes the selected one after confirmation.

### Export or import configuration

- **Export configuration** writes a new `models-backup.json` in the current directory by default. Choose **No password** for readable JSON, or **Encrypt with a password** to protect the settings with AES-256-GCM and a key derived with scrypt. Password prompts are masked. Existing files are never overwritten.
- **Import configuration** reads a backup made by this wizard. It asks for a password only for encrypted backups and rejects a wrong password or damaged encrypted file before writing settings. Review the provider IDs and provider-level Base URLs before confirming. Existing providers with the same ID are skipped.

The backup includes supported provider and model settings such as API protocols, Base URLs, model IDs, token limits, and thinking options. It is not a copy of the entire models file. API keys (including `$ENV` and `!command` references), OAuth settings, HTTP headers, and unsupported fields are not transferred. Reconfigure authentication after import if your endpoint needs it. Base URLs containing user information, query strings, or fragments are rejected; do not export URLs with secrets embedded in the path. Only import backups from sources you trust.

Run the backup format tests with Node.js 22.18 or newer:

```bash
node --test tests/config-backup.test.mjs
```

### Local browser editor

Run `/endpoint-custom-web` in an interactive Pi or OMP session and open the printed link in a browser on the same machine. The editor listens only on `127.0.0.1`. Run `/endpoint-custom-web stop` to close it; ending the agent session also stops it.

- **Settings**: choose a fixed port (1024–65535, or automatic) and whether the printed link must contain the access token. If the saved port is already in use, the editor falls back to a random port for that session. Port and token changes apply the next time the editor starts. Two more switches, **Save API keys** and **Save HTTP headers**, are off by default; enable them to let the editor write keys and view/edit HTTP headers. Their states are remembered and applied immediately to the running editor, and all settings are saved in `pi-custom-endpoint-web.json` inside the active agent directory.
- **Providers**: search, add or delete providers and models; edit provider defaults, model overrides, HTTP headers, token limits, image input, and OMP thinking levels. Changing a model's ID in the edit form renames it, keeps its other settings, and rejects IDs already in use. With the saving switches off, the editor never returns saved API keys or HTTP headers, the key field is disabled, and existing keys stay unchanged; enable the switches in Settings to edit them. A blank key field keeps the current key unless you explicitly clear it.
- **Model discovery**: use the chooser button at the right of a model ID field to open or close the endpoint's model list (the result is cached per form); clicking an empty model ID field also toggles it. Typing opens the list when it is closed and fuzzy-matches it against model IDs and display names on every keystroke (case-insensitive; characters may be non-contiguous, so `gpt4o` matches `gpt-4o-mini` and `q3c` matches `qwen3-coder`, and space-separated terms must all match). The list hides while nothing matches and reappears when a match does, and Escape or an outside click closes it. Already configured IDs are marked and cannot be selected, probe failures are shown inside the list so an ID can still be typed, and choosing an entry fills the ID plus the context window, output limit, image input, and reasoning support when the endpoint reports them. The probe requests `{baseUrl}/models` when the Base URL already ends in `/v1`, otherwise `{baseUrl}/v1/models` (Google Generative AI keeps its configured version path); it uses the provider's saved key. **Fetch models** on a provider still bulk-adds several models at once. Discovery supports OpenAI-compatible, Anthropic, and Google Generative AI endpoints; other protocols need manual entry. `$ENV` keys are resolved, but `!command` keys are never executed from the browser.
- **Backups**: download JSON with or without password protection; choose or drop a JSON file to preview an import. Both editors use the same backup format and skip existing provider IDs.
- **Display preferences**: use the language and appearance icons next to the connection badge. English and Simplified Chinese follow the browser's preferred languages by default. Light and dark colors follow the system by default.

Turning off the access token makes the loopback editor reachable by any local program that knows the address, without a printed link. Keep the token enabled on shared machines. The browser and terminal menus use the same models file. If it changes while the browser form is open, reload the settings before saving. The UI has no external assets and respects the system's reduced-motion preference.

Run the HTTP editor tests with Node.js 22.18 or newer:

```bash
node --test tests/web-config.test.mjs
```

## How reasoning maps to Pi and OMP

Pi and Oh My Pi (OMP) support canonical thinking levels from `off` through `max`
(`off, minimal, low, medium, high, xhigh, max`). New providers and added models
continue to default to `xhigh`, with `max` selectable as the maximum ceiling.

When a model has `reasoning: true`, legacy `thinkingLevelMap` behavior remains for
backwards compatibility: `minimal` through `high` are available by default, while
`xhigh` or `max` ceilings and lower-level caps map explicitly.

### Native OMP `max` vs. provider wire aliases

- **Native `max` capability:** OMP represents native reasoning levels using
  `thinking: { mode: "effort" | "anthropic-adaptive", efforts: [...], defaultLevel: ... }`. Selecting the `max` ceiling includes
  `max` in `thinking.efforts` (`[minimal, low, medium, high, xhigh, max]`) with `thinking.defaultLevel` set to the selected ceiling, unlocking
  native `max` in OMP while maintaining `thinkingLevelMap` for Pi and backwards compatibility.
- **Provider wire alias (`{xhigh: "max"}`):** Existing configs may map `xhigh` to
  `"max"` in `thinkingLevelMap` (e.g. `{ xhigh: "max" }`). This is a provider wire-value
  override for the `xhigh` level, **not** native OMP `max`. A model with `{xhigh: "max"}`
  still operates with an `xhigh` ceiling unless native `max` is selected.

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

No OMP installation or binary paths are needed. The script downloads OMP 19.1.0 and 19.4.1, verifies their SHA-256 checksums, and loads the checkout's `index.ts` in each version. It prints `PASS` for each version that registers both `/endpoint-custom` and `/endpoint-custom-web`. This test does not open the menu, start the browser editor, or call a model API.

The script uses separate temporary homes, leaves your installed OMP and `~/.omp` alone, and removes its downloads when it exits.

## Files

- `index.ts` — extension entry point
- `package.json` — pi package manifest

## License

MIT
