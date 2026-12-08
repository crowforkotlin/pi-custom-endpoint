import * as CodingAgent from "@mariozechner/pi-coding-agent";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import truncateToWidth from "cli-truncate";
import { execSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { createConfigBackup, MAX_BACKUP_BYTES, mergeBackupProviders, parseConfigBackup, readBackupProviders } from "./config-backup.ts";
import type { BackupProviders } from "./config-backup.ts";
import { startWebConfig } from "./web-config.ts";
import type { WebPreferences, WebConfigSession } from "./web-config.ts";

const PI_APIS = ["openai-completions", "openai-responses", "anthropic-messages"] as const;
const OMP_APIS = [
	...PI_APIS,
	"openai-codex-responses", "azure-openai-responses", "bedrock-converse-stream",
	"google-generative-ai", "google-vertex", "openrouter-decisions", "typesafe",
] as const;
type ProviderStyle = "openai" | "anthropic" | "ollama" | "other";
type ApiKeyMode = "env" | "literal" | "shell" | "none";
const THINKING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const THINKING_MODES = ["effort", "budget", "google-level", "anthropic-adaptive", "anthropic-budget-effort"] as const;
type ThinkingLevel = (typeof THINKING_EFFORTS)[number];
type ReasoningCeiling = "off" | ThinkingLevel;
const REASONING_LEVELS: ReasoningCeiling[] = ["off", ...THINKING_EFFORTS];

type ModelsConfig = {
	providers?: Record<string, any>;
};

type ModelCandidate = {
	id: string;
	name?: string;
	input?: ("text" | "image")[];
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	efforts?: ThinkingLevel[];
};

type PickItem = {
	value: string;
	label: string;
	description?: string;
};

type SelectItem = {
	value: string;
	label: string;
	suffix?: string;
	description?: string;
	searchText?: string;
};

type CommandContext = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

const AGENT_DIR = CodingAgent.getAgentDir();
const IS_OMP = "logger" in CodingAgent || /(^|[\\/])\.?omp([\\/]|$)/i.test(AGENT_DIR);
// OMP prefers YAML and still accepts legacy JSON; normal Pi uses JSON only.
const MODELS_JSON_PATH = (IS_OMP ? ["models.yml", "models.yaml", "models.json"] : ["models.json"])
	.map((name) => join(AGENT_DIR, name))
	.find(existsSync) ?? join(AGENT_DIR, IS_OMP ? "models.yml" : "models.json");
const IS_YAML_CONFIG = /\.ya?ml$/i.test(MODELS_JSON_PATH);
const WEB_PREFERENCES_PATH = join(AGENT_DIR, "pi-custom-endpoint-web.json");

function loadWebPreferences(): unknown {
	try { return JSON.parse(readFileSync(WEB_PREFERENCES_PATH, "utf8")); }
	catch { return undefined; }
}

function saveWebPreferences(preferences: WebPreferences) {
	ensureConfigDir();
	writeFileSync(WEB_PREFERENCES_PATH, `${JSON.stringify(preferences)}\n`, { encoding: "utf8", mode: 0o600 });
}
const BUILTIN_PROVIDER_IDS = new Set([
	"anthropic",
	"openai",
	"azure-openai",
	"google",
	"vertex",
	"bedrock",
	"mistral",
	"groq",
	"cerebras",
	"xai",
	"openrouter",
	"vercel-ai-gateway",
	"zai",
	"huggingface",
	"kimi-for-coding",
	"minimax",
	"ollama",
]);

function ensureConfigDir() {
	mkdirSync(dirname(MODELS_JSON_PATH), { recursive: true });
}

function loadModelsConfig(): ModelsConfig {
	ensureConfigDir();
	if (!existsSync(MODELS_JSON_PATH)) {
		return { providers: {} };
	}

	const raw = readFileSync(MODELS_JSON_PATH, "utf8").trim();
	if (!raw) return { providers: {} };

	const parsed = (IS_YAML_CONFIG ? parseYaml(raw) : JSON.parse(raw)) as ModelsConfig;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("models config must be an object");
	}
	if (!parsed.providers || typeof parsed.providers !== "object") {
		parsed.providers = {};
	}
	return parsed;
}

function saveModelsConfig(config: ModelsConfig) {
	ensureConfigDir();
	const content = IS_YAML_CONFIG ? stringifyYaml(config, { lineWidth: 0 }) : JSON.stringify(config, null, 2);
	writeFileSync(MODELS_JSON_PATH, `${content.trimEnd()}\n`, { encoding: "utf8", mode: 0o600 });
}

function hasExplicitScheme(input: string): boolean {
	return /^[a-z]+:\/\//i.test(input.trim());
}

function addDefaultScheme(input: string): string {
	if (hasExplicitScheme(input)) return input;
	const lower = input.toLowerCase();
	const isLocal =
		lower.startsWith("localhost") ||
		lower.startsWith("127.") ||
		lower.startsWith("0.0.0.0") ||
		lower.startsWith("10.") ||
		lower.startsWith("192.168.") ||
		lower.startsWith("172.16.") ||
		lower.startsWith("172.17.") ||
		lower.startsWith("172.18.") ||
		lower.startsWith("172.19.") ||
		lower.startsWith("172.20.") ||
		lower.startsWith("172.21.") ||
		lower.startsWith("172.22.") ||
		lower.startsWith("172.23.") ||
		lower.startsWith("172.24.") ||
		lower.startsWith("172.25.") ||
		lower.startsWith("172.26.") ||
		lower.startsWith("172.27.") ||
		lower.startsWith("172.28.") ||
		lower.startsWith("172.29.") ||
		lower.startsWith("172.30.") ||
		lower.startsWith("172.31.") ||
		lower.startsWith("[");
	return `${isLocal ? "http" : "https"}://${input}`;
}

function stripSuffix(pathname: string, suffix: string): string {
	return pathname.endsWith(suffix) ? pathname.slice(0, -suffix.length) || "/" : pathname;
}

function supportsModelProbe(api: unknown): boolean {
	return api === "openai-completions" || api === "openai-responses";
}

function parseEndpoint(input: string): URL {
	const url = new URL(addDefaultScheme(input.trim()));
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("Use an HTTP or HTTPS URL.");
	}
	if (url.username || url.password || url.hash) {
		throw new Error("Use a URL without credentials or a fragment.");
	}
	return url;
}

function normalizeEndpoint(input: string, api: string): string {
	const url = parseEndpoint(input);
	let pathname = url.pathname.replace(/\/+$/, "") || "/";

	if (supportsModelProbe(api)) {
		pathname = stripSuffix(pathname, "/chat/completions");
		pathname = stripSuffix(pathname, "/responses");
		pathname = stripSuffix(pathname, "/completions");
		pathname = stripSuffix(pathname, "/models");
	} else if (api === "anthropic-messages") {
		pathname = stripSuffix(pathname, "/messages");
	}

	pathname = pathname === "/" ? "" : pathname;
	return `${url.origin}${pathname}`;
}

function slugify(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/--+/g, "-");
}

function suggestProviderId(endpoint: string): string {
	const url = new URL(addDefaultScheme(endpoint));
	const host = url.hostname.replace(/^www\./, "").replace(/^api\./, "");
	const hostSlug = slugify(`${host}${url.port ? `-${url.port}` : ""}`) || "provider";
	return `custom-${hostSlug}`;
}

function buildProbeUrl(baseUrl: string): string {
	const withSlash = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
	return new URL("models", withSlash).toString();
}

function resolveApiKeyForProbe(mode: ApiKeyMode, storedValue?: string): string | undefined {
	if (!storedValue || mode === "none") return undefined;
	if (mode === "literal") return storedValue;
	if (mode === "env") return process.env[storedValue]?.trim() || undefined;
	if (mode === "shell") {
		try {
			return execSync(storedValue, {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function serializeApiKey(mode: ApiKeyMode, value?: string, style?: ProviderStyle): string | undefined {
	if (mode === "none") return style === "ollama" ? "ollama" : "dummy";
	if (!value) return undefined;
	// pi resolves an apiKey by prefix: "!cmd" runs a shell command, "$VAR" reads an
	// env var, anything else is a literal. See pi-ai resolve-config-value.
	if (mode === "shell") return value.startsWith("!") ? value : `!${value}`;
	if (mode === "env") return value.startsWith("$") ? value : `$${value}`;
	return value;
}

function positiveTokenCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function parseModelList(json: unknown): ModelCandidate[] {
	const data = asRecord(json)?.data;
	const rawModels: unknown[] = Array.isArray(json) ? json : Array.isArray(data) ? data : [];
	const byId = new Map<string, ModelCandidate>();
	for (const item of rawModels) {
		const raw = asRecord(item);
		if (!raw || typeof raw.id !== "string") continue;
		const id = raw.id.trim();
		if (!id || /[\x00-\x1f\x7f-\x9f]/.test(id) || byId.has(id)) continue;

		const model: ModelCandidate = { id };
		for (const label of [raw.magpie_label, raw.display_name]) {
			if (typeof label !== "string") continue;
			const name = label.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
			if (!name) continue;
			if (name !== id) model.name = name;
			break;
		}

		const input = asRecord(raw.modalities)?.input;
		if (Array.isArray(input)) {
			const supported = (["text", "image"] as const).filter((kind) => input.includes(kind));
			if (supported.length > 0) model.input = supported;
		}
		model.contextWindow = positiveTokenCount(raw.context_window) ?? positiveTokenCount(raw.context_length);
		model.maxTokens = positiveTokenCount(raw.max_output_tokens);

		if (typeof raw.reasoning === "boolean") model.reasoning = raw.reasoning;
		if (model.reasoning !== false) {
			const supported = Array.isArray(raw.supported_reasoning_levels)
				? raw.supported_reasoning_levels.map((level: unknown) => asRecord(level)?.effort)
				: [];
			const levels = Array.isArray(raw.reasoning_levels) && raw.reasoning_levels.length > 0
				? raw.reasoning_levels : supported;
			const efforts = thinkingEfforts(levels);
			if (efforts.length > 0) {
				model.reasoning = true;
				model.efforts = efforts;
			}
		}

		byId.set(id, model);
	}
	return [...byId.values()].sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id) || a.id.localeCompare(b.id));
}

async function probeOpenAIModels(baseUrl: string, apiKeyMode: ApiKeyMode, apiKeyValue?: string): Promise<ModelCandidate[]> {
	const headers: Record<string, string> = {
		accept: "application/json",
		"accept-encoding": "identity",
	};
	const resolvedKey = resolveApiKeyForProbe(apiKeyMode, apiKeyValue);
	if (resolvedKey) {
		headers.authorization = `Bearer ${resolvedKey}`;
	}

	const response = await fetch(buildProbeUrl(baseUrl), { headers });
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(`Probe failed (${response.status} ${response.statusText})${body ? `: ${body.slice(0, 200)}` : ""}`);
	}

	return parseModelList(await response.json());
}

function normalizeSelectItems(items: Array<string | SelectItem>): SelectItem[] {
	return items.map((item) => (typeof item === "string" ? { value: item, label: item } : item));
}

type PickerKey = "up" | "down" | "enter" | "escape" | "backspace" | "space";

// Kitty keyboard protocol modifier bits. Caps Lock and Num Lock are lock state,
// not chords: Ghostty (and other terminals) include them in every key event, so
// a plain Up arrives as CSI 1;129A and Esc as CSI 27;129u while Num Lock is on.
const KITTY_LOCK_MODIFIERS = 64 | 128;
const KITTY_FUNCTIONAL_KEYS: Readonly<Record<number, PickerKey>> = {
	8: "backspace",
	13: "enter",
	27: "escape",
	32: "space",
	127: "backspace",
	57344: "escape",
	57345: "enter",
	57347: "backspace",
	57352: "up",
	57353: "down",
	57401: "down",
	57407: "up",
	57414: "enter",
	57419: "up",
	57420: "down",
};

/** Non-lock modifiers of a kitty key event; undefined for releases and hyper/meta chords. */
function kittyModifiers(field: string | undefined): number | undefined {
	const [modsText, eventText] = (field ?? "").split(":");
	if (eventText === "3") return undefined;
	const mods = modsText ? Number(modsText) : 1;
	if (!Number.isInteger(mods) || mods < 1) return undefined;
	const mask = mods - 1;
	if (mask & (16 | 32)) return undefined;
	return mask & ~KITTY_LOCK_MODIFIERS;
}

function pickerKey(data: string): PickerKey | undefined {
	switch (data) {
		case "\x1b[A": case "\x1bOA": return "up";
		case "\x1b[B": case "\x1bOB": return "down";
		case "\r": case "\n": case "\x1bOM": return "enter";
		case "\x1b": return "escape";
		case "\x7f": case "\b": return "backspace";
		case " ": return "space";
	}

	// Both versions of ctx.ui.custom forward raw input, including Kitty CSI sequences.
	// Accept unmodified presses/repeats, not modified keys or release events.
	const arrow = /^\x1b\[(?:1)?(?:;([0-9:]+))?([ABCD])$/.exec(data);
	if (arrow) {
		if (kittyModifiers(arrow[1]) !== 0) return undefined;
		if (arrow[2] === "A") return "up";
		if (arrow[2] === "B") return "down";
		return undefined;
	}
	const codepoint = /^\x1b\[([0-9:]+)(?:;([0-9:]*))?(?:;[0-9:]*)?u$/.exec(data);
	if (!codepoint || kittyModifiers(codepoint[2]) !== 0) return undefined;
	return KITTY_FUNCTIONAL_KEYS[Number(codepoint[1].split(":")[0])];
}

async function selectOne(
	ctx: CommandContext,
	title: string,
	items: Array<string | SelectItem>,
	options?: { initialIndex?: number },
): Promise<string | null> {
	const normalizedItems = normalizeSelectItems(items);
	if (normalizedItems.length === 0) return null;

	return await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
		let cursor = Math.max(0, Math.min(options?.initialIndex ?? 0, normalizedItems.length - 1));
		let query = "";
		let cachedLines: string[] | undefined;
		let cachedWidth: number;
		const maxVisible = 12;

		function getVisibleItems() {
			const lowerQuery = query.trim().toLowerCase();
			if (!lowerQuery) return normalizedItems;
			return normalizedItems.filter((item) => {
				const haystack = `${item.label} ${item.suffix ?? ""} ${item.description ?? ""} ${item.searchText ?? ""}`.toLowerCase();
				return haystack.includes(lowerQuery);
			});
		}

		function refresh() {
			const visibleItems = getVisibleItems();
			if (visibleItems.length === 0) cursor = 0;
			else if (cursor >= visibleItems.length) cursor = visibleItems.length - 1;
			cachedLines = undefined;
			tui.requestRender();
		}

		return {
			render(width: number) {
				if (cachedLines && cachedWidth === width) return cachedLines;

				const visibleItems = getVisibleItems();
				const safeWidth = Math.max(10, width);
				const lines: string[] = [];
				const add = (line = "") => lines.push(truncateToWidth(line, safeWidth));
				const border = theme.fg("accent", "─".repeat(safeWidth));

				add(border);
				add(` ${theme.fg("accent", theme.bold(title))}`);
				add(` ${theme.fg("text", `Search: ${query || "-"}`)}`);
				add();

				if (visibleItems.length === 0) {
					add(theme.fg("warning", " No matches."));
				} else {
					const start = Math.max(0, Math.min(cursor - Math.floor(maxVisible / 2), Math.max(0, visibleItems.length - maxVisible)));
					const end = Math.min(visibleItems.length, start + maxVisible);

					for (let i = start; i < end; i++) {
						const item = visibleItems[i];
						const active = i === cursor;
						const prefix = active ? theme.fg("accent", "> ") : "  ";
						const label = active ? theme.fg("accent", item.label) : theme.fg("text", item.label);
						const suffix = item.suffix ? theme.fg("dim", item.suffix) : "";
						add(`${prefix}${label}${suffix}`);
						if (item.description) {
							for (const line of item.description.split("\n")) {
								add(`   ${theme.fg("muted", line)}`);
							}
						}
					}

					if (visibleItems.length > maxVisible) {
						add();
						add(theme.fg("dim", ` ${start + 1}-${end} of ${visibleItems.length}`));
					}
				}

				add();
				add(theme.fg("dim", " Type to search • ↑↓ move (wraps) • enter confirm • backspace delete • esc cancel"));
				add(border);

				cachedWidth = width;
				cachedLines = lines;
				return lines;
			},
			invalidate() {
				cachedLines = undefined;
			},
			handleInput(data: string) {
				const visibleItems = getVisibleItems();
				const key = pickerKey(data);
				if (key === "up") {
					if (visibleItems.length === 0) return;
					cursor = cursor === 0 ? visibleItems.length - 1 : cursor - 1;
					refresh();
					return;
				}
				if (key === "down") {
					if (visibleItems.length === 0) return;
					cursor = cursor === visibleItems.length - 1 ? 0 : cursor + 1;
					refresh();
					return;
				}
				if (key === "enter") {
					const item = visibleItems[cursor];
					done(item?.value ?? null);
					return;
				}
				if (key === "escape") {
					done(null);
					return;
				}
				if (key === "backspace") {
					if (query.length > 0) {
						query = query.slice(0, -1);
						refresh();
					}
					return;
				}
				const text = key === "space" ? " " : data;
				if (text >= " ") {
					query += text;
					cursor = 0;
					refresh();
				}
			},
		};
	});
}

async function pickMany(
	ctx: CommandContext,
	title: string,
	items: PickItem[],
	options: { selected?: readonly string[]; itemName?: string } = {},
): Promise<string[] | null> {
	const itemName = options.itemName ?? "model";
	return await ctx.ui.custom<string[] | null>((tui, theme, _kb, done) => {
		let cursor = 0;
		let query = "";
		const selected = new Set(options.selected);
		let cachedLines: string[] | undefined;
		let cachedWidth: number;
		const maxVisible = 12;

		function getVisibleItems() {
			const lowerQuery = query.trim().toLowerCase();
			if (!lowerQuery) return items;
			return items.filter((item) => {
				const haystack = `${item.label} ${item.value} ${item.description ?? ""}`.toLowerCase();
				return haystack.includes(lowerQuery);
			});
		}

		function refresh() {
			const visibleItems = getVisibleItems();
			if (visibleItems.length === 0) cursor = 0;
			else if (cursor >= visibleItems.length) cursor = visibleItems.length - 1;
			cachedLines = undefined;
			tui.requestRender();
		}

		return {
			render(width: number) {
				if (cachedLines && cachedWidth === width) return cachedLines;

				const visibleItems = getVisibleItems();
				const safeWidth = Math.max(10, width);
				const lines: string[] = [];
				const add = (line = "") => lines.push(truncateToWidth(line, safeWidth));
				const border = theme.fg("accent", "─".repeat(safeWidth));

				add(border);
				add(` ${theme.fg("accent", theme.bold(title))}`);
				add(` ${theme.fg("text", `Search: ${query || "-"}`)}`);
				add(` ${theme.fg("muted", `${selected.size} selected • ${visibleItems.length}/${items.length} shown`)}`);
				add();

				if (visibleItems.length === 0) {
					add(theme.fg("warning", ` No matching ${itemName}s.`));
				} else {
					const start = Math.max(0, Math.min(cursor - Math.floor(maxVisible / 2), Math.max(0, visibleItems.length - maxVisible)));
					const end = Math.min(visibleItems.length, start + maxVisible);

					for (let i = start; i < end; i++) {
						const item = visibleItems[i];
						const active = i === cursor;
						const checked = selected.has(item.value);
						const prefix = active ? theme.fg("accent", "> ") : "  ";
						const box = checked ? theme.fg("success", "[x]") : theme.fg("muted", "[ ]");
						const label = active ? theme.fg("accent", item.label) : theme.fg("text", item.label);
						add(`${prefix}${box} ${label}`);
						if (item.description) {
							add(`     ${theme.fg("muted", item.description)}`);
						}
					}

					if (visibleItems.length > maxVisible) {
						add();
						add(theme.fg("dim", ` ${start + 1}-${end} of ${visibleItems.length}`));
					}
				}

				add();
				add(theme.fg("dim", " Type to search • ↑↓ move (wraps) • space toggle • enter confirm • backspace delete • esc cancel"));
				if (selected.size === 0) {
					add(theme.fg("warning", ` Select at least one ${itemName} before confirming.`));
				}
				add(border);

				cachedWidth = width;
				cachedLines = lines;
				return lines;
			},
			invalidate() {
				cachedLines = undefined;
			},
			handleInput(data: string) {
				const visibleItems = getVisibleItems();
				const key = pickerKey(data);
				if (key === "up") {
					if (visibleItems.length === 0) return;
					cursor = cursor === 0 ? visibleItems.length - 1 : cursor - 1;
					refresh();
					return;
				}
				if (key === "down") {
					if (visibleItems.length === 0) return;
					cursor = cursor === visibleItems.length - 1 ? 0 : cursor + 1;
					refresh();
					return;
				}
				if (key === "space") {
					const value = visibleItems[cursor]?.value;
					if (!value) return;
					if (selected.has(value)) selected.delete(value);
					else selected.add(value);
					refresh();
					return;
				}
				if (key === "enter") {
					if (selected.size > 0) done(Array.from(selected));
					return;
				}
				if (key === "escape") {
					done(null);
					return;
				}
				if (key === "backspace") {
					if (query.length > 0) {
						query = query.slice(0, -1);
						refresh();
					}
					return;
				}
				const text = key === "space" ? " " : data;
				if (text >= " ") {
					query += text;
					cursor = 0;
					refresh();
				}
			},
		};
	});
}

function modelLabel(id: string, name?: string): string {
	return name && name !== id ? `${name} (${id})` : id;
}

async function pickModels(ctx: CommandContext, title: string, models: ModelCandidate[]): Promise<ModelCandidate[] | null> {
	const byId = new Map(models.map((model) => [model.id, model] as const));
	const picked = await pickMany(ctx, title, models.map(({ id, name }) => ({
		value: id,
		label: modelLabel(id, name),
	})));
	if (!picked) return null;
	return picked.map((id) => byId.get(id)).filter((model): model is ModelCandidate => model !== undefined);
}

async function promptApiKey(
	ctx: CommandContext,
): Promise<{ mode: ApiKeyMode; value?: string } | null> {
	const choice = await selectOne(ctx, "API key", [
		{ value: "literal", label: "API key", description: "Stored verbatim in the active models config" },
		{ value: "none", label: "None", description: "No key; a placeholder is written so the provider still loads" },
	]);
	if (!choice) return null;
	if (choice === "none") return { mode: "none" };

	const value = await ctx.ui.input("API key", "saved directly in the active models config");
	if (value === undefined) return null;
	const trimmed = value.trim();
	if (!trimmed) return { mode: "none" };
	return { mode: "literal", value: trimmed };
}

function selectApi(
	ctx: CommandContext,
	{ current, inheritedApi, includeOllama }: { current?: string; inheritedApi?: string; includeOllama?: boolean } = {},
): Promise<string | null> {
	const apis: readonly string[] = IS_OMP ? OMP_APIS : PI_APIS;
	const items: SelectItem[] = apis.map((api) => ({ value: api, label: api }));
	if (current && !apis.includes(current)) {
		items.unshift({ value: current, label: current, description: "Keep the existing protocol" });
	}
	if (includeOllama) items.push({ value: "ollama", label: "Ollama (OpenAI Chat Completions)" });
	if (inheritedApi !== undefined) {
		items.unshift({ value: "", label: `Inherit provider API${inheritedApi ? ` (${inheritedApi})` : ""}` });
	}
	return selectOne(ctx, "API protocol", items, {
		initialIndex: Math.max(0, items.findIndex((item) => item.value === (current ?? ""))),
	});
}

function suggestedThinkingMode(api?: string): (typeof THINKING_MODES)[number] {
	if (api?.startsWith("google")) return "google-level";
	if (api?.startsWith("anthropic") || api === "bedrock-converse-stream") return "budget";
	return "effort";
}

function thinkingEfforts(thinking: unknown): ThinkingLevel[] {
	const efforts = Array.isArray(thinking) ? thinking : asRecord(thinking)?.efforts;
	return Array.isArray(efforts) ? THINKING_EFFORTS.filter((level) => efforts.includes(level)) : [];
}

function asRecord(thinking: unknown): Record<string, unknown> | undefined {
	return thinking && typeof thinking === "object" && !Array.isArray(thinking)
		? thinking as Record<string, unknown>
		: undefined;
}

function clearThinking(entry: any, reasoning?: boolean) {
	if (reasoning === undefined) delete entry.reasoning;
	else entry.reasoning = reasoning;
	delete entry.thinking;
	delete entry.thinkingLevelMap;
}

async function editOmpThinking(
	ctx: CommandContext, providerId: string, modelId: string, model: any, provider: any,
): Promise<void> {
	const effectiveApi = model.api ?? provider.api;
	const stored = asRecord(model.thinking);
	const current = model.reasoning === false ? "off"
		: model.thinking || model.thinkingLevelMap ? "custom" : model.reasoning === true ? "enabled" : "inherit";
	const actions: SelectItem[] = [
		{ value: "inherit", label: "Inherit OMP defaults", description: "Remove model-level reasoning and thinking overrides" },
		{ value: "off", label: "Disable reasoning", description: "Mark this model as non-reasoning" },
		{ value: "enabled", label: "Enable reasoning with OMP defaults", description: "Do not override the available or default levels" },
		{ value: "custom", label: "Configure thinking", description: "Choose the mode, allowed levels, and default level" },
		{ value: "ceiling", label: "Set a ceiling / provider alias", description: "Use a preset ladder or map xhigh/max to a provider-specific value" },
	];
	const action = await selectOne(ctx, `Reasoning for ${modelId}`, actions, {
		initialIndex: Math.max(0, actions.findIndex((item) => item.value === current)),
	});
	if (!action) return;
	if (action === "ceiling") {
		await editReasoningCeiling(ctx, providerId, modelId, model);
		return;
	}
	if (action !== "custom") {
		await mutateModel(ctx, providerId, modelId, (entry) => {
			clearThinking(entry, action === "inherit" ? undefined : action === "enabled");
		});
		return;
	}

	const registered = ctx.modelRegistry.find(providerId, modelId) as { thinking?: unknown } | undefined;
	const effective = registered?.thinking;
	const resolved = asRecord(effective);
	const preferredMode = THINKING_MODES.find((item) => item === stored?.mode)
		?? THINKING_MODES.find((item) => item === resolved?.mode)
		?? suggestedThinkingMode(effectiveApi);
	const mode = await selectOne(ctx, "Thinking mode", [...THINKING_MODES], {
		initialIndex: THINKING_MODES.indexOf(preferredMode),
	});
	if (!mode) return;

	const selected = await pickMany(ctx, "Allowed thinking levels", THINKING_EFFORTS.map((level) => ({
		value: level, label: level,
	})), { itemName: "level", selected: thinkingEfforts(model.thinking ?? effective) });
	if (!selected) return;
	const efforts = THINKING_EFFORTS.filter((level) => selected.includes(level));
	const defaults: SelectItem[] = [
		{ value: "", label: "Use OMP's default level" },
		...efforts.map((level) => ({ value: level, label: level })),
	];
	const defaultHint = stored ? stored.defaultLevel : resolved?.defaultLevel;
	const defaultLevel = await selectOne(ctx, "Default thinking level", defaults, {
		initialIndex: Math.max(0, defaults.findIndex((item) => item.value === defaultHint)),
	});
	if (defaultLevel === null) return;

	await mutateModel(ctx, providerId, modelId, (entry) => {
		entry.reasoning = true;
		entry.thinking = { ...asRecord(entry.thinking), mode, efforts };
		if (defaultLevel) entry.thinking.defaultLevel = defaultLevel;
		else delete entry.thinking.defaultLevel;
	});
}

async function editReasoningCeiling(ctx: CommandContext, providerId: string, modelId: string, model: any) {
	const reasoning = await promptReasoning(ctx, readReasoningCeiling(model));
	if (reasoning === null) return;
	let wireOverride: string | undefined;
	if (reasoning === "xhigh" || reasoning === "max") {
		const value = await promptReasoningProviderString(ctx, reasoning, readReasoningProviderString(model, reasoning));
		if (value === null) return;
		wireOverride = value;
	}
	await mutateModel(ctx, providerId, modelId, (entry, provider) => {
		if (IS_OMP && reasoning === "off") {
			clearThinking(entry, false);
			return;
		}
		applyReasoning(entry, reasoning, wireOverride, entry.api ?? provider?.api);
	});
}

function reasoningLabel(level: ReasoningCeiling): string {
	if (level === "off") return "Off - no reasoning";
	if (level === "max") return "max - maximum reasoning (only if the model supports it)";
	if (level === "xhigh") return "xhigh - extra high reasoning";
	return `${level} - cap reasoning at ${level}`;
}

// Prompts for a reasoning ceiling. Returns null if cancelled.
async function promptReasoning(ctx: CommandContext, current?: ReasoningCeiling): Promise<ReasoningCeiling | null> {
	const items: SelectItem[] = REASONING_LEVELS.map((level) => ({
		value: level,
		label: reasoningLabel(level),
	}));
	const initialIndex = current ? REASONING_LEVELS.indexOf(current) : 0;
	const choice = await selectOne(ctx, "Reasoning", items, { initialIndex: Math.max(0, initialIndex) });
	return (choice as ReasoningCeiling | null) ?? null;
}

// When a model is capped at xhigh or max, some providers name that level differently
// (e.g. "max" for xhigh, or "maximum" for max). Offer an optional override for the
// provider-facing wire string.
async function promptReasoningProviderString(
	ctx: CommandContext,
	level: "xhigh" | "max",
	current?: string,
): Promise<string | null | undefined> {
	const value = await ctx.ui.input(
		`${level} provider value (blank = keep, "-" = use ${level})`,
		current ?? `e.g. ${level === "xhigh" ? "max" : "maximum"}`,
	);
	if (value === undefined) return null;
	const trimmed = value.trim();
	return trimmed === "-" ? undefined : trimmed || current;
}


async function promptVision(ctx: CommandContext, current?: boolean): Promise<boolean | null> {
	const choice = await selectOne(ctx, "Image input (vision)", [
		{ value: "yes", label: "Yes - send text + images", description: "Sets input: [text, image]" },
		{ value: "no", label: "No - text only", description: "Sets input: [text]" },
	], { initialIndex: current === false ? 1 : 0 });
	if (!choice) return null;
	return choice === "yes";
}

// Prompts for a context window size in tokens. Returns:
//   number  -> set/replace contextWindow
//   0       -> clear contextWindow (user typed 0)
//   null    -> cancelled, leave unchanged
async function promptContextWindow(ctx: CommandContext, current?: number): Promise<number | null> {
	const value = await ctx.ui.input(
		"Context window (tokens)",
		current ? `current: ${current} (blank = keep, 0 = clear)` : "e.g. 128000 (blank = unset)",
	);
	if (value === undefined) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	const parsed = Number.parseInt(trimmed.replace(/[_,]/g, ""), 10);
	if (!Number.isFinite(parsed) || parsed < 0) {
		ctx.ui.notify("Enter a whole number of tokens (0 to clear).", "warning");
		return null;
	}
	return parsed;
}

// Prompts for max output tokens. Same return contract as promptContextWindow:
// number to set, 0 to clear, null to leave unchanged.
async function promptMaxTokens(ctx: CommandContext, current?: number): Promise<number | null> {
	const value = await ctx.ui.input(
		"Max output tokens",
		current ? `current: ${current} (blank = keep, 0 = clear)` : "e.g. 8192 (blank = unset)",
	);
	if (value === undefined) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	const parsed = Number.parseInt(trimmed.replace(/[_,]/g, ""), 10);
	if (!Number.isFinite(parsed) || parsed < 0) {
		ctx.ui.notify("Enter a whole number of tokens (0 to clear).", "warning");
		return null;
	}
	return parsed;
}

// Read the existing limit for the Pi and ceiling editors.
function readReasoningCeiling(model: any): ReasoningCeiling {
	if (
		!model ||
		model.reasoning === false ||
		(model.reasoning !== true && !model.thinking) ||
		model.thinking?.mode === "none" ||
		model.thinking?.mode === "off" ||
		model.thinking?.defaultLevel === "off"
	) {
		return "off";
	}

	// 1. Native OMP thinking.efforts metadata: highest recognized effort determines ceiling.
	// Recognizes native max before xhigh when modern metadata has it.
	const efforts = Array.isArray(model?.thinking?.efforts)
		? model.thinking.efforts
		: Array.isArray(model?.thinking)
			? model.thinking
			: undefined;
	if (efforts && efforts.length > 0) {
		for (let i = REASONING_LEVELS.length - 1; i >= 1; i--) {
			const level = REASONING_LEVELS[i];
			if (efforts.includes(level)) {
				return level;
			}
		}
	}

	// 1b. Fall back to thinking.defaultLevel if efforts is absent.
	if (
		typeof model?.thinking?.defaultLevel === "string" &&
		(REASONING_LEVELS as readonly string[]).includes(model.thinking.defaultLevel)
	) {
		return model.thinking.defaultLevel as ReasoningCeiling;
	}

	// 2. Fall back to legacy thinkingLevelMap.
	// Existing {xhigh: "max"} must still read as ceiling xhigh (provider alias, not native max).
	const map = model?.thinkingLevelMap;
	let ceiling: ReasoningCeiling = "high";
	if (map && typeof map === "object") {
		if (map.max !== undefined && map.max !== null) {
			ceiling = "max";
		} else if (map.xhigh !== undefined && map.xhigh !== null) {
			ceiling = "xhigh";
		} else {
			let found = false;
			for (let i = REASONING_LEVELS.indexOf("high"); i >= 1; i--) {
				const level = REASONING_LEVELS[i];
				if (map[level] === null) continue;
				ceiling = level;
				found = true;
				break;
			}
			if (!found) ceiling = "off";
		}
	}
	return ceiling;
}

function readReasoningProviderString(model: any, level: "xhigh" | "max"): string | undefined {
	const compatVal = model?.compat?.reasoningEffortMap?.[level];
	if (typeof compatVal === "string" && compatVal.trim()) return compatVal.trim();
	const mapVal = model?.thinkingLevelMap?.[level];
	if (typeof mapVal === "string" && mapVal.trim()) return mapVal.trim();
	return undefined;
}

async function promptManualModels(
	ctx: CommandContext,
	style: ProviderStyle,
): Promise<ModelCandidate[] | null> {
	const modelIds: string[] = [];
	const firstPlaceholder =
		style === "anthropic"
			? "e.g. claude-sonnet-4-5 (blank to finish)"
			: style === "ollama"
				? "e.g. llama3.1:8b or qwen2.5-coder:7b (blank to finish)"
				: style === "openai"
					? "e.g. gpt-4o-mini or qwen/qwen3-coder (blank to finish)"
					: "Enter the model ID used by the provider";

	while (true) {
		const first = modelIds.length === 0;
		const value = await ctx.ui.input(first ? "Model id" : "Add another model id", first ? firstPlaceholder : "Blank to finish");
		if (value === undefined) return null;
		const trimmed = value.trim();
		if (!trimmed) {
			if (modelIds.length === 0) {
				ctx.ui.notify("Add at least one model.", "warning");
				continue;
			}
			return modelIds.map((id) => ({ id }));
		}
		if (modelIds.includes(trimmed)) {
			ctx.ui.notify(`Model already added: ${trimmed}`, "warning");
			continue;
		}
		modelIds.push(trimmed);
	}
}

// Apply a reasoning ceiling to an entry in place, preserving other fields.
// - Native OMP reasoning requires thinking: { mode, efforts: [...] }.
//   thinking.efforts contains every canonical level up to the ceiling (native max is exposed here).
// - thinkingLevelMap is preserved for pi / backwards compatibility.
//   Legacy {xhigh: "max"} remains ceiling xhigh with wire override "max".
// - compat.reasoningEffortMap is populated only for non-default wire values, preserving unrelated compat fields.
// - off cleans up reasoning, thinking, thinkingLevelMap, and xhigh/max entries in compat.reasoningEffortMap.
function applyReasoning(entry: any, ceiling: ReasoningCeiling, providerStringOverride?: string, api?: string) {
	const override = providerStringOverride?.trim();
	const compat = entry.compat && typeof entry.compat === "object" ? entry.compat : undefined;
	const effortMap = compat?.reasoningEffortMap && typeof compat.reasoningEffortMap === "object"
		? compat.reasoningEffortMap
		: undefined;
	const existingThinking = entry.thinking && typeof entry.thinking === "object" && !Array.isArray(entry.thinking)
		? entry.thinking
		: undefined;

	if (ceiling === "off") {
		delete entry.reasoning;
		if (existingThinking) {
			delete existingThinking.mode;
			delete existingThinking.efforts;
			delete existingThinking.requiresEffort;
			delete existingThinking.defaultLevel;
			if (Object.keys(existingThinking).length === 0) {
				delete entry.thinking;
			}
		} else {
			delete entry.thinking;
		}
		if (entry.thinkingLevelMap && typeof entry.thinkingLevelMap === "object") {
			for (const level of REASONING_LEVELS) {
				delete entry.thinkingLevelMap[level];
			}
			if (Object.keys(entry.thinkingLevelMap).length === 0) {
				delete entry.thinkingLevelMap;
			}
		} else {
			delete entry.thinkingLevelMap;
		}
		if (effortMap) {
			delete effortMap.xhigh;
			delete effortMap.max;
			if (Object.keys(effortMap).length === 0) {
				delete compat?.reasoningEffortMap;
			}
			if (compat && Object.keys(compat).length === 0) {
				delete entry.compat;
			}
		}
		return;
	}

	entry.reasoning = true;

	// OMP-native metadata: mode depends on provider API (openai-completions => effort, anthropic-messages => anthropic-adaptive).
	// Preserves unrelated thinking metadata (e.g. effortMap, effortBudgets, effortRouting).
	const canonicalEfforts = REASONING_LEVELS.filter((l): l is Exclude<ReasoningCeiling, "off"> => l !== "off");
	const ceilingIndex = canonicalEfforts.indexOf(ceiling as Exclude<ReasoningCeiling, "off">);
	const resolvedApi = api ?? entry.api;
	const mode = existingThinking?.mode ?? (resolvedApi === "anthropic-messages" ? "anthropic-adaptive" : suggestedThinkingMode(resolvedApi));
	entry.thinking = {
		...(existingThinking ?? {}),
		mode,
		efforts: canonicalEfforts.slice(0, ceilingIndex + 1),
		defaultLevel: ceiling,
	};
	delete entry.thinking.requiresEffort;

	// Legacy thinkingLevelMap for pi / backcompat
	// Preserve unrelated custom keys in thinkingLevelMap if any exist
	const existingMap = entry.thinkingLevelMap && typeof entry.thinkingLevelMap === "object"
		? { ...entry.thinkingLevelMap }
		: undefined;
	if (existingMap) {
		for (const level of REASONING_LEVELS) {
			delete existingMap[level];
		}
	}

	const map: Record<string, string | null> = { ...(existingMap ?? {}) };
	if (ceiling === "max") {
		map.xhigh = "xhigh";
		map.max = override || "max";
	} else if (ceiling === "xhigh") {
		map.xhigh = override || "xhigh";
	} else {
		for (const level of ["minimal", "low", "medium", "high"] as const) {
			if (REASONING_LEVELS.indexOf(level) > REASONING_LEVELS.indexOf(ceiling)) {
				map[level] = null;
			}
		}
	}
	if (Object.keys(map).length > 0) entry.thinkingLevelMap = map;
	else delete entry.thinkingLevelMap;
	// Wire-value override in compat.reasoningEffortMap for non-default wire values
	if (effortMap) {
		delete effortMap.xhigh;
		delete effortMap.max;
	}

	const nonDefaultOverride =
		ceiling === "xhigh" && override && override !== "xhigh"
			? { level: "xhigh", value: override }
			: ceiling === "max" && override && override !== "max"
				? { level: "max", value: override }
				: null;

	if (nonDefaultOverride) {
		const activeCompat = compat ?? (entry.compat = {} as Record<string, unknown>);
		const activeEffortMap =
			(activeCompat.reasoningEffortMap && typeof activeCompat.reasoningEffortMap === "object"
				? activeCompat.reasoningEffortMap
				: (activeCompat.reasoningEffortMap = {})) as Record<string, string>;
		activeEffortMap[nonDefaultOverride.level] = nonDefaultOverride.value;
	} else if (effortMap) {
		if (Object.keys(effortMap).length === 0) {
			delete compat?.reasoningEffortMap;
		}
		if (compat && Object.keys(compat).length === 0) {
			delete entry.compat;
		}
	}
}

function buildModelEntry(model: ModelCandidate, api?: string): Record<string, unknown> {
	const entry: Record<string, unknown> = { id: model.id, input: model.input ?? ["text", "image"] };
	if (model.name !== undefined) entry.name = model.name;
	if (model.contextWindow !== undefined) entry.contextWindow = model.contextWindow;
	if (model.maxTokens !== undefined) entry.maxTokens = model.maxTokens;
	if (model.reasoning !== undefined) entry.reasoning = model.reasoning;
	if (IS_OMP && model.efforts) {
		entry.thinking = { mode: suggestedThinkingMode(api), efforts: model.efforts };
	} else if (!IS_OMP && model.reasoning === undefined) {
		applyReasoning(entry, "xhigh", undefined, api);
	}
	return entry;
}

function buildProviderConfig(
	style: ProviderStyle,
	api: string,
	baseUrl: string,
	apiKey: { mode: ApiKeyMode; value?: string },
	models: ModelCandidate[],
) {
	const serializedApiKey = serializeApiKey(apiKey.mode, apiKey.value, style);
	const config: any = {
		baseUrl,
		api,
		...(serializedApiKey ? { apiKey: serializedApiKey } : {}),
		models: models.map((model) => buildModelEntry(model, api)),
	};

	if (style === "ollama") {
		if (!config.apiKey) config.apiKey = "ollama";
		config.compat = {
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
		};
	}

	return config;
}

function describeProvider(providerId: string, provider: any): string {
	const modelCount = Array.isArray(provider?.models) ? provider.models.length : 0;
	const endpoint = typeof provider?.baseUrl === "string" ? provider.baseUrl : "(no baseUrl)";
	const api = typeof provider?.api === "string" ? provider.api : "(no api)";
	return `${providerId}\n${api} • ${modelCount} model${modelCount === 1 ? "" : "s"}\n${endpoint}`;
}

function describeProviderInline(providerId: string, provider: any): { label: string; suffix: string; searchText: string } {
	const modelCount = Array.isArray(provider?.models) ? provider.models.length : 0;
	const endpoint = typeof provider?.baseUrl === "string" ? provider.baseUrl : "(no baseUrl)";
	const api = typeof provider?.api === "string" ? provider.api : "(no api)";
	const suffix = ` • ${api} • ${endpoint} • ${modelCount} model${modelCount === 1 ? "" : "s"}`;
	return {
		label: providerId,
		suffix,
		searchText: `${providerId} ${api} ${endpoint} ${modelCount}`,
	};
}

function providerModelItems(provider: any): SelectItem[] {
	const models = Array.isArray(provider?.models) ? provider.models : [];
	return models
		.map((model: any) => {
			const id = modelIdOf(model);
			if (!id) return null;
			const label = modelLabel(id, typeof model?.name === "string" ? model.name : undefined);

			const details: string[] = [];
			if (model && typeof model === "object") {
				const reasoning = describeModelReasoning(model);
				if (reasoning !== "off" && reasoning !== "inherited") details.push(`reasoning:${reasoning}`);
				if (Array.isArray(model.input) && model.input.includes("image")) details.push("vision");
				if (typeof model.contextWindow === "number") details.push(`context ${model.contextWindow}`);
				if (typeof model.maxTokens === "number") details.push(`max ${model.maxTokens}`);
			}

			return {
				value: id,
				label,
				suffix: details.length > 0 ? ` • ${details.join(" • ")}` : "",
				searchText: `${id} ${details.join(" ")}`,
			};
		})
		.filter((item): item is SelectItem => item !== null);
}

function describeModelReasoning(model: any): string {
	if (!IS_OMP) return readReasoningCeiling(model);
	if (model?.reasoning === false) return "off";
	const efforts = thinkingEfforts(model?.thinking);
	if (efforts.length) {
		const thinking = asRecord(model.thinking);
		return `${efforts.join("/")}${thinking?.defaultLevel ? ` (default: ${thinking.defaultLevel})` : ""}`;
	}
	if (model?.thinkingLevelMap) return readReasoningCeiling(model);
	return model?.reasoning === true ? "enabled (OMP defaults)" : "inherited";
}

function normalizeStoredEndpoint(provider: any): string {
	const endpoint = typeof provider?.baseUrl === "string" ? provider.baseUrl.trim() : "";
	if (!endpoint) return "";
	try {
		return normalizeEndpoint(endpoint, provider?.api ?? "openai-completions");
	} catch {
		return endpoint.replace(/\/+$/, "");
	}
}

function findProvidersByEndpoint(config: ModelsConfig, endpoint: string): string[] {
	return Object.entries(config.providers ?? {})
		.filter(([, provider]) => normalizeStoredEndpoint(provider) === endpoint)
		.map(([providerId]) => providerId)
		.sort((a, b) => a.localeCompare(b));
}

async function editProviderFlow(ctx: CommandContext) {
	let cursor = 0;

	while (true) {
		let config: ModelsConfig;
		try {
			config = loadModelsConfig();
		} catch (error) {
			ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}

		config.providers ||= {};
		const providerIds = Object.keys(config.providers).sort((a, b) => a.localeCompare(b));
		if (providerIds.length === 0) {
			ctx.ui.notify(`No providers found in ${MODELS_JSON_PATH}`, "warning");
			return;
		}

		const choice = await selectOne(
			ctx,
			"Edit provider",
			providerIds.map((providerId) => {
				const inline = describeProviderInline(providerId, config.providers?.[providerId]);
				return {
					value: providerId,
					label: inline.label,
					suffix: inline.suffix,
					searchText: inline.searchText,
				};
			}),
			{ initialIndex: Math.min(cursor, providerIds.length - 1) },
		);
		if (!choice) return;

		cursor = providerIds.indexOf(choice);
		await editSingleProvider(ctx, choice);
	}
}

// Per-provider action menu. Returns when the user backs out to the provider list.
async function editSingleProvider(ctx: CommandContext, providerId: string) {
	while (true) {
		let config: ModelsConfig;
		try {
			config = loadModelsConfig();
		} catch (error) {
			ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}
		const provider = config.providers?.[providerId];
		if (!provider) {
			ctx.ui.notify(`Provider "${providerId}" no longer exists.`, "warning");
			return;
		}

		const modelCount = Array.isArray(provider.models) ? provider.models.length : 0;
		const action = await selectOne(ctx, `Edit ${providerId}`, [
			{ value: "probe", label: "Re-probe for new models", description: "Query /models again and add ones not already configured" },
			{ value: "context", label: "Set context window (all models)", description: `Apply one contextWindow to all ${modelCount} model${modelCount === 1 ? "" : "s"}` },
			{ value: "models", label: "Edit per model", description: `${modelCount} model${modelCount === 1 ? "" : "s"} — API, base URL, reasoning, and other model settings` },
			{ value: "api", label: "API protocol", suffix: ` • ${provider.api ?? "unset"}`, description: "Set the default protocol for models without an override" },
			{ value: "baseUrl", label: "Base URL", suffix: ` • ${provider.baseUrl ?? "unset"}`, description: "Set the default endpoint for models without an override" },
			{ value: "add", label: "Add models manually", description: "Type model ids to add" },
			{ value: "rename", label: "Rename provider", description: "Change the provider name in the models config" },
			{ value: "back", label: "Back", description: "Return to the provider list" },
		]);
		if (!action || action === "back") return;

		if (action === "models") {
			await editProviderModels(ctx, providerId);
		} else if (action === "probe") {
			await reprobeProvider(ctx, providerId);
		} else if (action === "context") {
			await setProviderContextWindow(ctx, providerId);
		} else if (action === "api") {
			const api = await selectApi(ctx, { current: provider.api });
			if (api && api !== provider.api && await mutateProvider(ctx, providerId, (entry) => { entry.api = api; return true; })) {
				ctx.ui.notify(`Updated the API protocol for "${providerId}".`, "info");
			}
		} else if (action === "baseUrl") {
			const baseUrl = await promptBaseUrl(ctx, provider.baseUrl, provider.api);
			if (baseUrl && baseUrl !== provider.baseUrl && await mutateProvider(ctx, providerId, (entry) => { entry.baseUrl = baseUrl; return true; })) {
				ctx.ui.notify(`Updated the Base URL for "${providerId}".`, "info");
			}
		} else if (action === "add") {
			await addModelsToProvider(ctx, providerId);
		} else if (action === "rename") {
			// Reassign so the menu keeps editing the same provider under its new name.
			const renamed = await renameProvider(ctx, providerId);
			if (renamed) providerId = renamed;
		}
	}
}

// Rename a provider's key in the models config, preserving its config and original
// position in the file. Returns the new id on success, or null if cancelled,
// unchanged, or rejected. Only touches the models config — a currently-selected model
// pinned to the old provider id must be reselected via /model afterwards.
async function renameProvider(ctx: CommandContext, providerId: string): Promise<string | null> {
	let config: ModelsConfig;
	try {
		config = loadModelsConfig();
	} catch (error) {
		ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return null;
	}
	config.providers ||= {};
	if (!config.providers[providerId]) {
		ctx.ui.notify(`Provider "${providerId}" no longer exists.`, "warning");
		return null;
	}

	const input = await ctx.ui.input("Rename provider", `current: ${providerId}`);
	if (input === undefined) return null;
	// Slugify so names stay consistent with the Add flow.
	const newId = slugify(input.trim());
	if (!newId || newId === providerId) return null;

	if (config.providers[newId]) {
		ctx.ui.notify(`Provider "${newId}" already exists. Choose a different name.`, "warning");
		return null;
	}

	if (BUILTIN_PROVIDER_IDS.has(newId)) {
		const ok = await ctx.ui.confirm(
			"Override built-in provider?",
			`"${newId}" matches a built-in provider id. Saving this will override that provider in the active models config. Continue?`,
		);
		if (!ok) return null;
	}

	// Rebuild key-by-key so the renamed entry keeps its position rather than
	// jumping to the bottom (a naive delete + reassign would reorder it).
	const rebuilt: Record<string, any> = {};
	for (const [key, value] of Object.entries(config.providers)) {
		rebuilt[key === providerId ? newId : key] = value;
	}
	config.providers = rebuilt;

	try {
		saveModelsConfig(config);
	} catch (error) {
		ctx.ui.notify(`Could not write ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return null;
	}

	ctx.ui.notify(`Renamed "${providerId}" → "${newId}".`, "info");
	return newId;
}

// Apply a single contextWindow value to every model in the provider, preserving
// each model's reasoning/vision config. A value of 0 clears it from all models.
async function setProviderContextWindow(ctx: CommandContext, providerId: string) {
	let provider: any;
	try {
		provider = loadModelsConfig().providers?.[providerId];
	} catch (error) {
		ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	const models = Array.isArray(provider?.models) ? provider.models : [];
	if (models.length === 0) {
		ctx.ui.notify(`Provider "${providerId}" has no models.`, "warning");
		return;
	}

	// Prefill with the shared value if every model already agrees, else blank.
	const windows = models.map((m: any) => (typeof m?.contextWindow === "number" ? m.contextWindow : undefined));
	const shared = windows.every((w: number | undefined) => w === windows[0]) ? windows[0] : undefined;

	const result = await promptContextWindow(ctx, shared);
	if (result === null) return;

	const saved = await mutateProvider(ctx, providerId, (p) => {
		const list = Array.isArray(p.models) ? p.models : [];
		for (let i = 0; i < list.length; i++) {
			const model = list[i];
			if (typeof model === "string") {
				if (result !== 0) list[i] = { id: model, contextWindow: result };
			} else if (model && typeof model === "object") {
				if (result === 0) delete model.contextWindow;
				else model.contextWindow = result;
			}
		}
		return true;
	});
	if (saved) {
		ctx.ui.notify(
			result === 0
				? `Cleared context window on all ${models.length} model${models.length === 1 ? "" : "s"}.`
				: `Set context window ${result} on all ${models.length} model${models.length === 1 ? "" : "s"}.`,
			"info",
		);
	}
}

// Load config, hand the provider to a mutator, and save if it returns true.
async function mutateProvider(
	ctx: CommandContext,
	providerId: string,
	mutate: (provider: any) => boolean | Promise<boolean>,
): Promise<boolean> {
	let config: ModelsConfig;
	try {
		config = loadModelsConfig();
	} catch (error) {
		ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	}
	const provider = config.providers?.[providerId];
	if (!provider) {
		ctx.ui.notify(`Provider "${providerId}" no longer exists.`, "warning");
		return false;
	}

	const changed = await mutate(provider);
	if (!changed) return false;

	try {
		saveModelsConfig(config);
	} catch (error) {
		ctx.ui.notify(`Could not write ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	}
	return true;
}

// Pick a model, then a field to edit. Each edit mutates one field in place so
// other fields (headers, overrides, cost) are preserved.
async function editProviderModels(ctx: CommandContext, providerId: string) {
	let cursor = 0;
	while (true) {
		let provider: any;
		try {
			provider = loadModelsConfig().providers?.[providerId];
		} catch (error) {
			ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}
		const modelItems = providerModelItems(provider);
		if (modelItems.length === 0) {
			ctx.ui.notify(`Provider "${providerId}" has no models.`, "warning");
			return;
		}

		const choice = await selectOne(ctx, `Edit model in ${providerId}`, modelItems, {
			initialIndex: Math.min(cursor, modelItems.length - 1),
		});
		if (!choice) return;
		cursor = modelItems.findIndex((item) => item.value === choice);

		const deleted = await editSingleModel(ctx, providerId, choice);
		if (deleted) cursor = Math.max(0, cursor - 1);
	}
}

// Field-picker for one model. Returns true if the model was deleted (so the
// caller can adjust its cursor).
async function editSingleModel(ctx: CommandContext, providerId: string, modelId: string): Promise<boolean> {
	while (true) {
		let provider: any;
		let model: any;
		try {
			provider = loadModelsConfig().providers?.[providerId];
			model = findModel(provider, modelId);
		} catch (error) {
			ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
			return false;
		}
		if (!model) {
			ctx.ui.notify(`Model "${modelId}" no longer exists.`, "warning");
			return false;
		}

		const ctxWin = typeof model.contextWindow === "number" ? model.contextWindow : "unset";
		const maxTok = typeof model.maxTokens === "number" ? model.maxTokens : "unset";
		const hasHeaders = model.headers && Object.keys(model.headers).length > 0;
		const visionEnabled = !Array.isArray(model.input) || model.input.includes("image");

		const field = await selectOne(ctx, `Edit ${modelId}`, [
			{ value: "reasoning", label: "Reasoning", suffix: ` • ${describeModelReasoning(model)}`, description: IS_OMP ? "Inherit OMP defaults or choose mode, allowed levels and default" : "Set the reasoning ceiling (off → max)" },
			{ value: "api", label: "API protocol", suffix: ` • ${model.api ?? "inherited"}`, description: "Override the provider protocol for this model" },
			{ value: "baseUrl", label: "Base URL", suffix: ` • ${model.baseUrl ?? "inherited"}`, description: "Override the provider endpoint for this model" },
			{ value: "vision", label: "Vision", suffix: ` • ${visionEnabled ? "on" : "off"}`, description: "Toggle image input (text+image vs text-only)" },
			{ value: "context", label: "Context window", suffix: ` • ${ctxWin}`, description: "Max context tokens for this model" },
			{ value: "maxtokens", label: "Max output tokens", suffix: ` • ${maxTok}`, description: "Max tokens this model may generate" },
			{ value: "headers", label: "HTTP headers", suffix: ` • ${hasHeaders ? "set" : "unset"}`, description: "Set headers for this model as JSON" },
			{ value: "delete", label: "Delete this model", description: "Remove this model from the provider" },
			{ value: "back", label: "Back", description: "Return to the model list" },
		]);
		if (!field || field === "back") return false;

		if (field === "reasoning") {
			if (IS_OMP) await editOmpThinking(ctx, providerId, modelId, model, provider);
			else await editReasoningCeiling(ctx, providerId, modelId, model);
		} else if (field === "api") {
			const api = await selectApi(ctx, { current: model.api, inheritedApi: provider.api });
			if (api === null || api === (model.api ?? "")) continue;
			await mutateModel(ctx, providerId, modelId, (entry) => {
				if (api) entry.api = api;
				else delete entry.api;
			});
		} else if (field === "baseUrl") {
			const baseUrl = await promptBaseUrl(ctx, model.baseUrl, model.api ?? provider.api, true);
			if (baseUrl === null || baseUrl === (model.baseUrl ?? "")) continue;
			await mutateModel(ctx, providerId, modelId, (entry) => {
				if (baseUrl) entry.baseUrl = baseUrl;
				else delete entry.baseUrl;
			});
		} else if (field === "vision") {
			const vision = await promptVision(ctx, visionEnabled);
			if (vision === null) continue;
			await mutateModel(ctx, providerId, modelId, (m) => { m.input = vision ? ["text", "image"] : ["text"]; });
		} else if (field === "context") {
			const result = await promptContextWindow(ctx, typeof model.contextWindow === "number" ? model.contextWindow : undefined);
			if (result === null) continue;
			await mutateModel(ctx, providerId, modelId, (m) => { if (result === 0) delete m.contextWindow; else m.contextWindow = result; });
		} else if (field === "maxtokens") {
			const result = await promptMaxTokens(ctx, typeof model.maxTokens === "number" ? model.maxTokens : undefined);
			if (result === null) continue;
			await mutateModel(ctx, providerId, modelId, (m) => { if (result === 0) delete m.maxTokens; else m.maxTokens = result; });
		} else if (field === "headers") {
			await editModelHeaders(ctx, providerId, modelId, model.headers);
		} else if (field === "delete") {
			const ok = await ctx.ui.confirm("Delete model?", `Remove "${modelId}" from "${providerId}"?`);
			if (!ok) continue;
			const saved = await mutateProvider(ctx, providerId, (p) => {
				const models = Array.isArray(p.models) ? p.models : [];
				const index = models.findIndex((m: any) => modelIdOf(m) === modelId);
				if (index === -1) return false;
				models.splice(index, 1);
				return true;
			});
			if (saved) ctx.ui.notify(`Deleted "${modelId}".`, "info");
			return true;
		}
	}
}

// Mutate a single model entry in place and save.
async function mutateModel(ctx: CommandContext, providerId: string, modelId: string, mutate: (model: any, provider?: any) => void): Promise<boolean> {
	return mutateProvider(ctx, providerId, (p) => {
		const models = Array.isArray(p.models) ? p.models : [];
		const index = models.findIndex((m: any) => modelIdOf(m) === modelId);
		if (index === -1) return false;
		if (typeof models[index] === "string") models[index] = { id: modelId };
		mutate(models[index], p);
		return true;
	}).then((saved) => {
		if (saved) ctx.ui.notify(`Updated "${modelId}".`, "info");
		return saved;
	});
}

async function promptBaseUrl(ctx: CommandContext, current: string | undefined, api: string | undefined, canInherit = false): Promise<string | null> {
	const title = canInherit ? 'Model Base URL (blank = keep, "-" = inherit provider)' : "Provider Base URL (blank = keep)";
	const input = await ctx.ui.input(title, current || "e.g. https://api.example.com/v1");
	if (input === undefined) return null;
	const value = input.trim();
	if (!value) return current ?? "";
	if (canInherit && value === "-") return "";
	try {
		return canInherit ? parseEndpoint(value).href : normalizeEndpoint(value, api ?? "");
	} catch (error) {
		ctx.ui.notify(`Invalid endpoint: ${error instanceof Error ? error.message : String(error)}`, "error");
		return null;
	}
}

async function editModelHeaders(ctx: CommandContext, providerId: string, modelId: string, current: unknown) {
	const headers = await ctx.ui.input('Headers as JSON (blank = keep, "-" = clear)',
		current && typeof current === "object" ? JSON.stringify(current) : 'e.g. {"x-api-version":"2024-01"}');
	const value = headers?.trim();
	if (!value) return;
	if (value === "-") {
		await mutateModel(ctx, providerId, modelId, (entry) => { delete entry.headers; });
		return;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.values(parsed).some((item) => typeof item !== "string")) {
			throw new Error("expected an object with string values");
		}
	} catch (error) {
		ctx.ui.notify(`Invalid headers JSON: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	await mutateModel(ctx, providerId, modelId, (entry) => { entry.headers = parsed; });
}

function modelIdOf(model: any): string {
	return typeof model === "string" ? model.trim() : typeof model?.id === "string" ? model.id.trim() : "";
}

function findModel(provider: any, id: string): any {
	const models = Array.isArray(provider?.models) ? provider.models : [];
	return models.find((m: any) => modelIdOf(m) === id);
}

// Resolve a stored provider's apiKey reference back into mode+value so we can
// reuse it for probing. Anything other than $VAR or !cmd is treated as literal.
function apiKeyFromProvider(provider: any): { mode: ApiKeyMode; value?: string } {
	const raw = typeof provider?.apiKey === "string" ? provider.apiKey : "";
	if (!raw || raw === "dummy" || raw === "ollama") return { mode: "none" };
	if (raw.startsWith("!")) return { mode: "shell", value: raw.slice(1) };
	if (raw.startsWith("$")) return { mode: "env", value: raw.slice(1) };
	return { mode: "literal", value: raw };
}

async function addModelEntriesToProvider(ctx: CommandContext, providerId: string, candidates: ModelCandidate[]) {
	let added = 0;
	const saved = await mutateProvider(ctx, providerId, (p) => {
		const models = Array.isArray(p.models) ? p.models : [];
		const existing = new Set(models.map(modelIdOf));
		for (const model of candidates) {
			if (existing.has(model.id)) continue;
			existing.add(model.id);
			models.push(buildModelEntry(model, p.api));
			added++;
		}
		if (added === 0) {
			ctx.ui.notify("Nothing to add — all selected models already exist.", "info");
			return false;
		}
		p.models = models;
		return true;
	});
	if (saved) ctx.ui.notify(`Added ${added} model${added === 1 ? "" : "s"} to "${providerId}".`, "info");
}

async function reprobeProvider(ctx: CommandContext, providerId: string) {
	let provider: any;
	try {
		provider = loadModelsConfig().providers?.[providerId];
	} catch (error) {
		ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	if (!supportsModelProbe(provider?.api)) {
		ctx.ui.notify("This wizard only probes OpenAI-compatible model lists. Use 'Add models manually'.", "warning");
		return;
	}
	const baseUrl = typeof provider?.baseUrl === "string" ? provider.baseUrl : "";
	if (!baseUrl) {
		ctx.ui.notify(`Provider "${providerId}" has no baseUrl to probe.`, "error");
		return;
	}

	const apiKey = apiKeyFromProvider(provider);
	let probed: ModelCandidate[];
	try {
		ctx.ui.notify(`Probing ${buildProbeUrl(baseUrl)} ...`, "info");
		probed = await probeOpenAIModels(baseUrl, apiKey.mode, apiKey.value);
	} catch (error) {
		ctx.ui.notify(`Probe failed: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}

	const existing = new Set((Array.isArray(provider.models) ? provider.models : []).map(modelIdOf));
	const novel = probed.filter((model) => !existing.has(model.id));
	if (novel.length === 0) {
		ctx.ui.notify("No new models — everything the endpoint returned is already configured.", "info");
		return;
	}

	const picked = await pickModels(ctx, `New models for ${providerId}`, novel);
	if (!picked || picked.length === 0) return;
	await addModelEntriesToProvider(ctx, providerId, picked);
}

async function addModelsToProvider(ctx: CommandContext, providerId: string) {
	let provider: any;
	try {
		provider = loadModelsConfig().providers?.[providerId];
	} catch (error) {
		ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	const style: ProviderStyle =
		provider?.api === "anthropic-messages" ? "anthropic" : provider?.compat ? "ollama" : "openai";
	const models = await promptManualModels(ctx, style);
	if (!models || models.length === 0) return;
	await addModelEntriesToProvider(ctx, providerId, models);
}

async function deleteProviderFlow(ctx: CommandContext) {
	let cursor = 0;
	let deletedAny = false;

	while (true) {
		let config: ModelsConfig;
		try {
			config = loadModelsConfig();
		} catch (error) {
			ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}

		config.providers ||= {};
		const providerIds = Object.keys(config.providers).sort((a, b) => a.localeCompare(b));
		if (providerIds.length === 0) {
			ctx.ui.notify(
				deletedAny ? `No providers left in ${MODELS_JSON_PATH}` : `No providers found in ${MODELS_JSON_PATH}`,
				deletedAny ? "info" : "warning",
			);
			return;
		}

		const choice = await selectOne(
			ctx,
			"Delete provider",
			providerIds.map((providerId) => {
				const inline = describeProviderInline(providerId, config.providers?.[providerId]);
				return {
					value: providerId,
					label: inline.label,
					suffix: inline.suffix,
					searchText: inline.searchText,
				};
			}),
			{ initialIndex: Math.min(cursor, providerIds.length - 1) },
		);
		if (!choice) return;

		const provider = config.providers[choice];
		const confirmed = await ctx.ui.confirm("Delete provider?", describeProvider(choice, provider));
		const selectedIndex = providerIds.indexOf(choice);
		cursor = selectedIndex;
		if (!confirmed) continue;

		cursor = selectedIndex + 1;
		delete config.providers[choice];

		try {
			saveModelsConfig(config);
		} catch (error) {
			ctx.ui.notify(`Could not write ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}

		deletedAny = true;
		ctx.ui.notify(`Deleted provider \"${choice}\" from ${MODELS_JSON_PATH}`, "info");
	}
}

async function promptProviderStyle(ctx: CommandContext): Promise<{ style: ProviderStyle; api: string } | null> {
	const choice = await selectApi(ctx, { includeOllama: true });
	if (!choice) return null;
	if (choice === "ollama") return { style: "ollama", api: "openai-completions" };
	const style = choice === "anthropic-messages" ? "anthropic" : supportsModelProbe(choice) ? "openai" : "other";
	return { style, api: choice };
}

async function promptEndpoint(
	ctx: CommandContext,
	style: ProviderStyle,
	api: string,
): Promise<{ normalized: string; raw: string } | null> {
	const endpointInput = await ctx.ui.input(
		"Endpoint",
		style === "anthropic"
			? "e.g. https://api.anthropic-proxy.com/v1"
			: style === "ollama"
				? "e.g. http://localhost:11434/v1"
				: "e.g. https://api.example.com/v1 or http://localhost:11434/v1",
	);
	if (endpointInput === undefined) return null;
	const raw = endpointInput.trim();
	if (!raw) {
		ctx.ui.notify("Endpoint is required.", "error");
		return null;
	}

	try {
		return { normalized: normalizeEndpoint(raw, api), raw };
	} catch (error) {
		ctx.ui.notify(`Invalid endpoint: ${error instanceof Error ? error.message : String(error)}`, "error");
		return null;
	}
}

async function confirmEndpointReuse(ctx: CommandContext, normalizedEndpoint: string): Promise<boolean> {
	let config: ModelsConfig;
	try {
		config = loadModelsConfig();
	} catch (error) {
		ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	}

	const providersWithSameEndpoint = findProvidersByEndpoint(config, normalizedEndpoint);
	if (providersWithSameEndpoint.length === 0) return true;

	return ctx.ui.confirm(
		"Endpoint already exists",
		`This endpoint is already used by:\n${providersWithSameEndpoint.map((id) => `- ${id}`).join("\n")}\n\nAdd another provider with the same endpoint?`,
	);
}

async function promptProviderId(ctx: CommandContext, normalizedEndpoint: string): Promise<string | null> {
	let existingIds = new Set<string>();
	try {
		existingIds = new Set(Object.keys(loadModelsConfig().providers ?? {}));
	} catch {
		// If config can't be read, persistProvider surfaces the error later.
	}

	const providerIdSuggestion = suggestProviderId(normalizedEndpoint);
	const suggestionTaken = existingIds.has(providerIdSuggestion);

	while (true) {
		const providerNameInput = await ctx.ui.input(
			suggestionTaken ? "Provider name (must be unique)" : `Provider name (blank = ${providerIdSuggestion})`,
			"e.g. custom-example-com",
		);
		if (providerNameInput === undefined) return null;
		const providerId = slugify(providerNameInput.trim() || providerIdSuggestion);
		if (!providerId) {
			ctx.ui.notify("Provider name is required.", "error");
			continue;
		}

		// Provider names must be unique — never silently overwrite an existing one.
		if (existingIds.has(providerId)) {
			ctx.ui.notify(`Provider "${providerId}" already exists. Choose a different name.`, "warning");
			continue;
		}

		if (BUILTIN_PROVIDER_IDS.has(providerId)) {
			const ok = await ctx.ui.confirm(
				"Override built-in provider?",
				`"${providerId}" matches a built-in provider id. Saving this will override that provider in the active models config. Continue?`,
			);
			if (!ok) continue;
		}
		return providerId;
	}
}

async function persistProvider(ctx: CommandContext, providerId: string, providerConfig: any): Promise<boolean> {
	let config: ModelsConfig;
	try {
		config = loadModelsConfig();
	} catch (error) {
		ctx.ui.notify(`Could not read ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	}

	config.providers ||= {};
	if (config.providers[providerId]) {
		// Names are validated unique at prompt time; this only triggers if the
		// config changed underneath us. Refuse rather than overwrite.
		ctx.ui.notify(`Provider "${providerId}" already exists. Not overwriting.`, "error");
		return false;
	}

	config.providers[providerId] = providerConfig;
	try {
		saveModelsConfig(config);
	} catch (error) {
		ctx.ui.notify(`Could not write ${MODELS_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	}
	return true;
}

async function addProviderFlow(ctx: CommandContext) {
	const styleChoice = await promptProviderStyle(ctx);
	if (!styleChoice) return;
	const { style, api } = styleChoice;

	const endpoint = await promptEndpoint(ctx, style, api);
	if (!endpoint) return;
	if (!(await confirmEndpointReuse(ctx, endpoint.normalized))) return;

	const providerId = await promptProviderId(ctx, endpoint.normalized);
	if (!providerId) return;

	const apiKey = await promptApiKey(ctx);
	if (!apiKey) return;
	if (apiKey.mode === "none") {
		ctx.ui.notify(
			style === "ollama"
				? 'No API key selected. Using "ollama" automatically in the models config.'
				: 'No API key selected. Using "dummy" automatically in the models config.',
			"info",
		);
	}

	const models = await collectModels(ctx, style, api, apiKey, endpoint.normalized, endpoint.raw);
	if (!models || models.length === 0) return;

	const providerConfig = buildProviderConfig(style, api, endpoint.normalized, apiKey, models);
	if (!(await persistProvider(ctx, providerId, providerConfig))) return;

	ctx.ui.notify(`Saved provider \"${providerId}\" to ${MODELS_JSON_PATH}`, "info");
	ctx.ui.notify("Open /model to use your new provider.", "info");
}

async function collectModels(
	ctx: CommandContext,
	style: ProviderStyle,
	api: string,
	apiKey: { mode: ApiKeyMode; value?: string },
	normalizedEndpoint: string,
	trimmedEndpointInput: string,
): Promise<ModelCandidate[] | null> {
	if (!supportsModelProbe(api)) {
		return promptManualModels(ctx, style);
	}

	const modelMode = await selectOne(ctx, "Models", ["Auto probe from /models", "Add manually"]);
	if (!modelMode) return null;
	if (modelMode !== "Auto probe from /models") {
		return promptManualModels(ctx, style);
	}

	try {
		ctx.ui.notify(`Probing ${buildProbeUrl(normalizedEndpoint)} ...`, "info");
		const probedModels = await probeOpenAIModels(normalizedEndpoint, apiKey.mode, apiKey.value);
		if (probedModels.length === 0) {
			ctx.ui.notify("Probe succeeded but returned no models. Switching to manual entry.", "warning");
			return promptManualModels(ctx, style);
		}
		return pickModels(ctx, "Select models", probedModels);
	} catch (error) {
		const schemeHint = hasExplicitScheme(trimmedEndpointInput) ? "" : "\n\nNo http:// or https:// was provided.";
		ctx.ui.notify(
			`Auto probe failed: ${error instanceof Error ? error.message : String(error)}.${schemeHint}\n\nSwitching to manual entry.`,
			"warning",
		);
		return promptManualModels(ctx, style);
	}
}

// Pi's input dialog has no mask option. Keep passwords out of rendered rows on both hosts.
function promptMaskedInput(ctx: CommandContext, title: string): Promise<string | null> {
	return ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
		let value = "";
		return {
			render(width: number) {
				return [
					truncateToWidth(theme.fg("accent", title), width),
					truncateToWidth(`> ${"•".repeat(Math.min(width, [...value].length))}`, width),
					truncateToWidth(theme.fg("dim", "Enter confirm • Esc cancel"), width),
				];
			},
			handleInput(data: string) {
				const key = pickerKey(data);
				if (key === "enter") return done(value);
				if (key === "escape" || data === "\x03") return done(null);
				if (key === "backspace") value = [...value].slice(0, -1).join("");
				else {
					const kitty = /^\x1b\[([0-9]+)(?::[0-9]+){0,2}(?:;([0-9:]*))?(?:;[0-9:]*)?u$/.exec(data);
					const kittyMask = kitty ? kittyModifiers(kitty[2]) : undefined;
					const code = kitty && (kittyMask === 0 || kittyMask === 1) ? Number(kitty[1]) : undefined;
					if (code !== undefined && (code > 0x10ffff || (code >= 57344 && code <= 63743))) return;
					const text = key === "space" ? " " : code === undefined
						? data.replace(/^\x1b\[200~([^]*)\x1b\[201~$/, "$1") : String.fromCodePoint(code);
					if (/[\x00-\x1f\x7f-\x9f]/.test(text) || value.length + text.length > 4096) return;
					value += text;
				}
				tui.requestRender();
			},
		};
	});
}

async function promptBackupPath(ctx: CommandContext, title: string): Promise<string | null> {
	const filename = await ctx.ui.input(title, "models-backup.json");
	if (filename === undefined) return null;
	const value = filename.trim() || "models-backup.json";
	return value.startsWith("~/") || value.startsWith("~\\")
		? resolve(homedir(), value.slice(2)) : resolve(ctx.cwd, value);
}

function readBackupFile(filename: string): string {
	const fd = openSync(filename, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Error("Choose a regular backup file.");
		if (stat.size > MAX_BACKUP_BYTES) throw new Error("Backup exceeds the 8 MiB limit.");
		const bytes = Buffer.alloc(Math.min(stat.size + 1, MAX_BACKUP_BYTES + 1));
		let offset = 0;
		while (offset < bytes.length) {
			const length = readSync(fd, bytes, offset, bytes.length - offset, null);
			if (length === 0) break;
			offset += length;
		}
		if (offset !== stat.size) throw new Error("The backup changed while being read. Try again.");
		return bytes.toString("utf8", 0, offset);
	} finally {
		closeSync(fd);
	}
}

async function exportConfigFlow(ctx: CommandContext) {
	const config = loadModelsConfig();
	if (!Object.keys(config.providers ?? {}).length) {
		ctx.ui.notify("There are no configured providers to export.", "warning");
		return;
	}
	const filename = await promptBackupPath(ctx, "Export to a new backup file (blank = models-backup.json)");
	if (filename === null) return;
	const protection = await selectOne(ctx, "Backup protection", ["No password", "Encrypt with a password"]);
	if (protection === null) return;
	let password: string | undefined;
	if (protection === "Encrypt with a password") {
		const proposed = await promptMaskedInput(ctx, "Backup password");
		if (proposed === null) return;
		if (!proposed.trim()) throw new Error("The password must not be blank.");
		const confirmation = await promptMaskedInput(ctx, "Confirm backup password");
		if (confirmation === null) return;
		if (proposed !== confirmation) throw new Error("Passwords do not match. No backup was written.");
		password = proposed;
	}
	const backup = createConfigBackup(config.providers, password);
	writeFileSync(filename, backup, { encoding: "utf8", flag: "wx", mode: 0o600 });
	ctx.ui.notify(`Exported a backup to ${filename}. No API keys or headers were exported.`, "info");
}

async function importConfigFlow(ctx: CommandContext) {
	const filename = await promptBackupPath(ctx, "Import backup file (blank = models-backup.json)");
	if (filename === null) return;
	const backup = parseConfigBackup(readBackupFile(filename));
	let password: string | undefined;
	if ("encryption" in backup) {
		const input = await promptMaskedInput(ctx, "Backup password");
		if (input === null) return;
		password = input;
	}
	const imported = readBackupProviders(backup, password);
	const current = loadModelsConfig().providers ?? {};
	const additions: BackupProviders = Object.create(null);
	const skipped: string[] = [];
	for (const [id, provider] of Object.entries(imported)) {
		if (Object.hasOwn(current, id)) skipped.push(id);
		else additions[id] = provider;
	}
	const ids = Object.keys(additions);
	if (!ids.length) {
		ctx.ui.notify(skipped.length ? "No providers added: all provider IDs already exist." : "The backup contains no providers.", "info");
		return;
	}
	const reserved = ids.filter((id) => BUILTIN_PROVIDER_IDS.has(id));
	const details = [
		"Add these providers?",
		...ids.map((id) => `- ${id}${additions[id].baseUrl ? ` — ${additions[id].baseUrl}` : ""}`),
		...(skipped.length ? [`Skip existing providers: ${skipped.join(", ")}.`] : []),
		...(reserved.length ? [`These IDs can override built-in providers: ${reserved.join(", ")}.`] : []),
		"API keys and headers are not restored. Add credentials to the active models config if required.",
	];
	if (!(await ctx.ui.confirm("Import providers?", details.join("\n")))) return;

	const latest = loadModelsConfig();
	const merged = mergeBackupProviders(latest.providers ?? {}, additions, IS_OMP);
	if (!merged.added) {
		ctx.ui.notify("No providers added: all provider IDs already exist.", "info");
		return;
	}
	saveModelsConfig({ ...latest, providers: merged.providers });
	ctx.ui.notify(`Imported ${merged.added} provider(s); skipped ${skipped.length + merged.skipped}.`, "info");
}

export default function customEndpointWizard(pi: ExtensionAPI) {
	let web: Promise<WebConfigSession> | undefined;
	function closeWeb() {
		const session = web;
		web = undefined;
		void session?.then((server) => server.close(), () => {});
	}
	pi.on("session_shutdown", closeWeb);
	pi.registerCommand("endpoint-custom-web", {
		description: "Open the local browser editor (use 'stop' to close it)",
		handler: async (args, ctx) => {
			if (args.trim() === "stop") {
				closeWeb();
				ctx.ui.notify("Local configuration editor stopped.", "info");
				return;
			}
			if (args.trim()) {
				ctx.ui.notify("Use /endpoint-custom-web or /endpoint-custom-web stop.", "warning");
				return;
			}
			if (!ctx.hasUI) return;
			const starting = web ??= startWebConfig({
				load: loadModelsConfig, save: saveModelsConfig,
				loadPreferences: loadWebPreferences, savePreferences: saveWebPreferences,
				isOmp: IS_OMP, builtins: BUILTIN_PROVIDER_IDS,
			});
			try {
				const session = await starting;
				if (web === starting) {
					ctx.ui.notify(`Open in your browser: ${session.url}`, "info");
					if (session.portFallback) ctx.ui.notify(`Port ${session.preferredPort} is unavailable; using ${session.port} for this session.`, "warning");
				}
			} catch {
				if (web === starting) {
					web = undefined;
					ctx.ui.notify("Could not start the local configuration editor. Check the installed assets and loopback access.", "error");
				}
			}
		},
	});
	pi.registerCommand("endpoint-custom", {
		description: "Manage custom providers and configuration backups",
		handler: async (_args, ctx) => {
			const action = await selectOne(ctx, "Custom Endpoints", ["Add provider", "Edit provider", "Delete provider", "Export configuration", "Import configuration"]);
			if (action === "Export configuration" || action === "Import configuration") {
				try {
					if (action === "Export configuration") await exportConfigFlow(ctx);
					else await importConfigFlow(ctx);
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}
			if (!action) return;
			if (action === "Edit provider") {
				await editProviderFlow(ctx);
				return;
			}
			if (action === "Delete provider") {
				await deleteProviderFlow(ctx);
				return;
			}
			await addProviderFlow(ctx);
		},
	});
}
