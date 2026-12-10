# pi-custom-endpoint

> This project is a maintained fork of the original [ratatulieoi/better-custom](https://github.com/ratatulieoi/better-custom) repository.
>
> The npm package `pi-custom-endpoint` is published from upstream and may lag behind this fork. Install and update from this repository so you get the OMP 19.x compatibility work and the Ghostty/Kitty keyboard fixes.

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
- Arrow keys and Escape work under the Kitty keyboard protocol, including Ghostty with Caps Lock or Num Lock enabled
- Unique provider names — the wizard refuses to overwrite an existing provider
- Use advertised text/image inputs when available; otherwise enable both by default
- In OMP, inherit thinking defaults or set the mode, allowed levels, and default level per model
- Safe delete flow for whole providers or individual models

## Install

### Pi

Install the latest release from this fork (pinning the tag makes installs reproducible):

```bash
pi install https://github.com/crowforkotlin/pi-custom-endpoint@v0.6.1
```

To follow the `main` branch instead:

```bash
pi install https://github.com/crowforkotlin/pi-custom-endpoint@main
```

Pi selects a git ref with `@`; a `#ref` fragment is passed to `git clone` as part of the URL and fails.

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
# Latest release (recommended):
omp install https://github.com/crowforkotlin/pi-custom-endpoint#v0.6.1

# Track the main branch:
omp install https://github.com/crowforkotlin/pi-custom-endpoint#main
```

### Update

**Pi:**
```bash
# Reinstall the release tag:
pi install https://github.com/crowforkotlin/pi-custom-endpoint@v0.6.1
```

**Oh My Pi (OMP):**
```bash
# Reinstall the release tag (this also works as an update):
omp install https://github.com/crowforkotlin/pi-custom-endpoint#v0.6.1 --force

# Or track the latest main-branch commit:
omp install https://github.com/crowforkotlin/pi-custom-endpoint#main --force

# Check the installed version:
omp plugin list
```

After updating, restart the Pi/OMP session so the extension reloads.

### Uninstall / Remove

**Pi:**
```bash
pi remove https://github.com/crowforkotlin/pi-custom-endpoint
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
- **Providers**: search, add or delete providers and models; edit provider defaults, model overrides, HTTP headers, token limits, image input, Pi reasoning ceilings, and OMP thinking levels. Changing a model's ID in the edit form renames it, keeps its other settings, and rejects IDs already in use. With the saving switches off, the editor never returns saved API keys or HTTP headers, the key field is disabled, and existing keys stay unchanged; enable the switches in Settings to edit them. A blank key field keeps the current key unless you explicitly clear it.
- **Model discovery**: use the chooser button at the right of a model ID field to open or close the endpoint's model list (the result is cached per form); clicking an empty model ID field also toggles it. Typing opens the list when it is closed and fuzzy-matches it against model IDs and display names on every keystroke (case-insensitive; characters may be non-contiguous, so `gpt4o` matches `gpt-4o-mini` and `q3c` matches `qwen3-coder`, and space-separated terms must all match). The list hides while nothing matches and reappears when a match does, and Escape or an outside click closes it. Already configured IDs are marked and cannot be selected, probe failures are shown inside the list so an ID can still be typed, and choosing an entry fills the ID plus the context window, output limit, image input, and reasoning support when the endpoint reports them. The probe requests `{baseUrl}/models` when the Base URL already ends in `/v1`, otherwise `{baseUrl}/v1/models` (Google Generative AI keeps its configured version path); it uses the provider's saved key. **Fetch models** on a provider still bulk-adds several models at once. Discovery supports OpenAI-compatible, Anthropic, and Google Generative AI endpoints; other protocols need manual entry. `$ENV` keys are resolved, but `!command` keys are never executed from the browser.
- **Backups**: download JSON with or without password protection; choose or drop a JSON file to preview an import. Both editors use the same backup format and skip existing provider IDs.
- **Display preferences**: use the language and appearance icons next to the connection badge. English and Simplified Chinese follow the browser's preferred languages by default. Light and dark colors follow the system by default.

Turning off the access token makes the loopback editor reachable by any local program that knows the address, without a printed link. Keep the token enabled on shared machines. The browser and terminal menus use the same models file. If it changes while the browser form is open, reload the settings before saving. The UI has no external assets and respects the system's reduced-motion preference.

Run the HTTP editor tests with Node.js 22.18 or newer:

```bash
node --test tests/web-config.test.mjs
```

## How reasoning maps to Pi and OMP

In OMP, go to **Edit per model → Reasoning → Configure thinking** to choose:

1. The request mode: `effort`, `budget`, `google-level`, `anthropic-adaptive`, or `anthropic-budget-effort`.
2. The allowed levels, from `minimal` to `max`. Use Space to toggle individual levels and Enter to confirm.
3. The model's default: one of the allowed levels, or **Use OMP's default level**.

The wizard uses the saved configuration first, then the model's current OMP registry entry to preselect options. It does not probe whether a backend accepts a level. **Inherit OMP defaults** removes the model's `reasoning`, `thinking`, and legacy `thinkingLevelMap` fields. **Enable reasoning with OMP defaults** leaves the level list to OMP, and **Disable reasoning** sets `reasoning: false`.

The existing ceiling and provider alias editor is still available in OMP and remains the Pi editor. An alias such as `xhigh → max` changes what is sent for `xhigh`; it does not add the `max` level to OMP. To make `max` selectable in OMP, add `max` to the allowed levels.

In Pi, the same **Reasoning** field offers a ceiling from `off` through `max`: choosing `max` writes `thinkingLevelMap.xhigh` and `thinkingLevelMap.max`, which adds both levels to `/thinking`. Choosing a lower ceiling hides the levels above it. The browser editor exposes the same Pi ceiling choices; the provider-facing alias prompt remains terminal-only. The ceiling changes which levels `/thinking` offers, not the active session level; select `max` in `/thinking` or start with `--thinking max` to use it.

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

## Branches and releases

- `main` is the single stable branch. Every release is tagged `vX.Y.Z` and is installable with the commands above.
- `feature/*` branches contain work in progress and are merged into `main` before a release.
- `release/fork-0.6.0` is a historical release branch kept for reference; do not install from it.

## Files

- `index.ts` — extension entry point
- `package.json` — pi package manifest

## License

MIT
