import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createConfigBackup, MAX_BACKUP_BYTES, mergeBackupProviders, parseConfigBackup, readBackupProviders } from "./config-backup.ts";
import type { BackupProviders } from "./config-backup.ts";
import { applyReasoning, readReasoningCeiling, THINKING_EFFORTS, THINKING_MODES } from "./reasoning.ts";
import type { ReasoningCeiling } from "./reasoning.ts";

type Fields = Record<string, unknown>;
type Config = { providers?: Record<string, unknown> };
export type WebPreferences = {
	language: "system" | "zh" | "en";
	appearance: "system" | "light" | "dark";
	port: number;
	tokenRequired: boolean;
	saveApiKey: boolean;
	saveHeaders: boolean;
};
type Options = {
	load: () => Config;
	save: (config: Config) => void;
	loadPreferences: () => unknown;
	savePreferences: (preferences: WebPreferences) => void;
	isOmp: boolean;
	builtins: ReadonlySet<string>;
};
export type WebConfigSession = {
	url: string;
	close: () => void;
	port: number;
	preferredPort: number;
	portFallback: boolean;
	tokenRequired: boolean;
};
const HOST = "127.0.0.1";
const MAX_BODY_BYTES = MAX_BACKUP_BYTES * 2 + 65536;
const MAX_PROBED_MODELS = 500;
const PROBE_TIMEOUT_MS = 12000;
const EFFORTS: readonly string[] = THINKING_EFFORTS;
const MODES: readonly string[] = THINKING_MODES;
const BASIC_APIS = ["openai-completions", "openai-responses", "anthropic-messages"];
const OMP_APIS = [...BASIC_APIS, "openai-codex-responses", "azure-openai-responses", "bedrock-converse-stream",
	"google-generative-ai", "google-vertex", "openrouter-decisions", "typesafe"];
const PROBE_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];

class RequestError extends Error {
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
	readonly status: number;
}

function object(value: unknown): Fields | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

function readPreferences(value: unknown): WebPreferences {
	const preferences = object(value);
	const language = preferences?.language;
	const appearance = preferences?.appearance;
	const port = preferences?.port;
	const tokenRequired = preferences?.tokenRequired;
	const saveApiKey = preferences?.saveApiKey;
	const saveHeaders = preferences?.saveHeaders;
	return {
		language: language === "zh" || language === "en" ? language : "system",
		appearance: appearance === "light" || appearance === "dark" ? appearance : "system",
		port: typeof port === "number" && Number.isSafeInteger(port) && (port === 0 || (port >= 1024 && port <= 65535)) ? port : 0,
		tokenRequired: typeof tokenRequired === "boolean" ? tokenRequired : true,
		saveApiKey: typeof saveApiKey === "boolean" ? saveApiKey : false,
		saveHeaders: typeof saveHeaders === "boolean" ? saveHeaders : false,
	};
}

function updatePreferences(current: WebPreferences, body: Fields): WebPreferences {
	const next = { ...current };
	if (Object.hasOwn(body, "language")) {
		if (body.language !== "system" && body.language !== "zh" && body.language !== "en") throw new RequestError("Invalid display preferences.");
		next.language = body.language;
	}
	if (Object.hasOwn(body, "appearance")) {
		if (body.appearance !== "system" && body.appearance !== "light" && body.appearance !== "dark") throw new RequestError("Invalid display preferences.");
		next.appearance = body.appearance;
	}
	if (Object.hasOwn(body, "port")) {
		const port = body.port;
		if (typeof port !== "number" || !Number.isSafeInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) {
			throw new RequestError("Enter a port between 1024 and 65535, or 0 for automatic.");
		}
		next.port = port;
	}
	if (Object.hasOwn(body, "tokenRequired")) {
		if (typeof body.tokenRequired !== "boolean") throw new RequestError("Invalid access setting.");
		next.tokenRequired = body.tokenRequired;
	}
	if (Object.hasOwn(body, "saveApiKey")) {
		if (typeof body.saveApiKey !== "boolean") throw new RequestError("Invalid API key saving setting.");
		next.saveApiKey = body.saveApiKey;
	}
	if (Object.hasOwn(body, "saveHeaders")) {
		if (typeof body.saveHeaders !== "boolean") throw new RequestError("Invalid HTTP header saving setting.");
		next.saveHeaders = body.saveHeaders;
	}
	if (!["language", "appearance", "port", "tokenRequired", "saveApiKey", "saveHeaders"].some((key) => Object.hasOwn(body, key))) {
		throw new RequestError("Invalid display preferences.");
	}
	return next;
}

function modelEntry(value: unknown): Fields {
	return typeof value === "string" ? { id: value } : object(value) ?? {};
}

function publicText(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function publicModel(value: unknown, showHeaders: boolean) {
	const model = modelEntry(value);
	const thinking = object(model.thinking);
	return {
		id: publicText(model.id), name: publicText(model.name), api: publicText(model.api),
		baseUrl: publicUrl(model.baseUrl),
		headers: showHeaders ? object(model.headers) : undefined,
		reasoning: typeof model.reasoning === "boolean" ? model.reasoning : undefined,
		reasoningCeiling: model.thinking === undefined && model.thinkingLevelMap === undefined
			? undefined
			: readReasoningCeiling(model),
		contextWindow: typeof model.contextWindow === "number" ? model.contextWindow : undefined,
		maxTokens: typeof model.maxTokens === "number" ? model.maxTokens : undefined,
		image: Array.isArray(model.input) ? model.input.includes("image") : undefined,
		thinking: {
			mode: publicText(thinking?.mode), defaultLevel: publicText(thinking?.defaultLevel),
			efforts: Array.isArray(thinking?.efforts) ? thinking.efforts.filter((level): level is string => typeof level === "string") : [],
		},
	};
}

function endpoint(value: string): URL {
	let parsed: URL;
	try { parsed = new URL(value); } catch { throw new RequestError("Enter a full HTTP(S) Base URL."); }
	if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || /[?#]/.test(value)) {
		throw new RequestError("Base URLs must use HTTP(S) without credentials, queries, or fragments.");
	}
	return parsed;
}

function publicUrl(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	try { endpoint(value); return value; } catch { return undefined; }
}

function providerView(id: string, value: unknown, showHeaders: boolean) {
	const provider = object(value) ?? {};
	return {
		id,
		api: publicText(provider.api),
		baseUrl: publicUrl(provider.baseUrl),
		hasKey: typeof provider.apiKey === "string" && !!provider.apiKey && provider.apiKey !== "dummy" && provider.apiKey !== "ollama",
		headers: showHeaders ? object(provider.headers) : undefined,
		models: Array.isArray(provider.models) ? provider.models.map((model) => publicModel(model, showHeaders)).filter((model) => model.id !== undefined) : [],
	};
}

function text(value: unknown, label: string, max = 2048): string {
	if (typeof value !== "string" || value.length > max || /[\x00-\x1f\x7f-\x9f]/.test(value)) {
		throw new RequestError(`Invalid ${label}.`);
	}
	return value;
}

function password(value: unknown): string | undefined {
	if (value === undefined || value === "") return undefined;
	const result = text(value, "password", 4096);
	if (!result.trim()) throw new RequestError("The password must not be blank.");
	return result;
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function configureHeaders(entry: Fields, value: unknown) {
	if (value === null) { delete entry.headers; return; }
	const headers = object(value);
	if (!headers) throw new RequestError("HTTP headers must be a JSON object.");
	const next: Fields = {};
	for (const [name, header] of Object.entries(headers)) {
		if (!HEADER_NAME.test(name)) throw new RequestError("Invalid HTTP header name.");
		if (typeof header !== "string" || /[\r\n\x00]/.test(header)) throw new RequestError("Invalid HTTP header value.");
		next[name] = header;
	}
	if (JSON.stringify(next).length > 16384) throw new RequestError("HTTP headers are too large.");
	if (Object.keys(next).length) entry.headers = next;
	else delete entry.headers;
}

function configureEndpoint(entry: Fields, body: Fields, apis: string[], model: boolean) {
	if (Object.hasOwn(body, "api")) {
		const api = text(body.api, "API protocol", 100).trim();
		if (!api && model) delete entry.api;
		else if (api === entry.api || apis.includes(api)) entry.api = api;
		else throw new RequestError("Select a supported API protocol.");
	}
	if (Object.hasOwn(body, "baseUrl")) {
		const url = text(body.baseUrl, "Base URL").trim();
		if (!url && model) delete entry.baseUrl;
		else { endpoint(url); entry.baseUrl = url; }
	}
}

function configureModel(model: Fields, body: Fields, apis: string[], isOmp: boolean, saveHeaders: boolean) {
	configureEndpoint(model, body, apis, true);
	if (Object.hasOwn(body, "headers")) {
		if (!saveHeaders) throw new RequestError("Enable HTTP header saving in Settings first.");
		configureHeaders(model, body.headers);
	}
	if (Object.hasOwn(body, "name")) {
		const name = text(body.name, "display name", 200).trim();
		if (name) model.name = name;
		else delete model.name;
	}
	for (const key of ["contextWindow", "maxTokens"]) {
		if (!Object.hasOwn(body, key)) continue;
		const count = body[key];
		if (count === null) delete model[key];
		else if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) model[key] = count;
		else throw new RequestError("Token limits must be positive whole numbers.");
	}
	if (Object.hasOwn(body, "image")) {
		if (typeof body.image !== "boolean") throw new RequestError("Invalid image input setting.");
		const input = Array.isArray(model.input) ? model.input.filter((type) => type !== "image") : ["text"];
		model.input = body.image ? [...input, "image"] : input;
	}
	if (!Object.hasOwn(body, "reasoning")) return;
	if (!isOmp && typeof body.reasoning === "string" && (EFFORTS as readonly string[]).includes(body.reasoning)) {
		applyReasoning(model, body.reasoning as ReasoningCeiling);
		return;
	}
	if (body.reasoning === "custom") {
		const thinking = object(body.thinking);
		if (!isOmp || !thinking || typeof thinking.mode !== "string" || !MODES.includes(thinking.mode)
			|| !Array.isArray(thinking.efforts) || !thinking.efforts.length
			|| thinking.efforts.some((effort) => typeof effort !== "string" || !EFFORTS.includes(effort))) {
			throw new RequestError("Select a thinking mode and at least one supported level.");
		}
		const efforts = thinking.efforts;
		const next: Fields = { ...object(model.thinking), mode: thinking.mode, efforts: EFFORTS.filter((effort) => efforts.includes(effort)) };
		if (thinking.defaultLevel === "") delete next.defaultLevel;
		else if (efforts.includes(thinking.defaultLevel)) next.defaultLevel = thinking.defaultLevel;
		else throw new RequestError("The default thinking level must be one of the allowed levels.");
		model.thinking = next;
		model.reasoning = true;
		return;
	}
	if (body.reasoning !== "inherit" && body.reasoning !== "on" && body.reasoning !== "off") throw new RequestError("Invalid reasoning setting.");
	if (body.reasoning === "inherit") delete model.reasoning;
	else model.reasoning = body.reasoning === "on";
	delete model.thinking;
	delete model.thinkingLevelMap;
}

function updateConfig(config: Config, body: Fields, options: Options, apis: string[], preferences: WebPreferences) {
	const providers = config.providers ??= {};
	const id = text(body.provider, "provider ID", 120);
	if (!id || Object.hasOwn(Object.prototype, id)) throw new RequestError("Invalid provider ID.");
	const existing = Object.hasOwn(providers, id) ? object(providers[id]) : undefined;
	if (body.action === "add-provider" || body.action === "save-provider") {
		const adding = body.action === "add-provider";
		if (adding && (Object.hasOwn(providers, id) || !/^[a-z\d][a-z\d_.-]*$/i.test(id))) throw new RequestError("Choose a valid, unused provider ID.");
		if (adding && options.builtins.has(id) && body.overrideBuiltin !== true) throw new RequestError("Confirm the built-in provider override first.");
		if (!adding && !existing) throw new RequestError("Provider no longer exists.", 409);
		const provider = existing ?? { apiKey: "dummy", models: [] };
		configureEndpoint(provider, body, apis, false);
		if (adding) {
			if (!provider.api || !provider.baseUrl) throw new RequestError("Set the provider API protocol and Base URL.");
			const modelId = text(body.model, "model ID").trim();
			if (!modelId) throw new RequestError("Enter the first model ID.");
			provider.models = [{ id: modelId, input: ["text", "image"] }];
		}
		if (Object.hasOwn(body, "apiKey")) {
			if (!preferences.saveApiKey) throw new RequestError("Enable API key saving in Settings first.");
			const key = text(body.apiKey, "API key", 8192).trim();
			if (/^[!$]/.test(key)) throw new RequestError("Set command or environment key references outside the Web UI.");
			provider.apiKey = key || "dummy";
		}
		if (Object.hasOwn(body, "headers")) {
			if (!preferences.saveHeaders) throw new RequestError("Enable HTTP header saving in Settings first.");
			configureHeaders(provider, body.headers);
		}
		providers[id] = provider;
		return;
	}
	if (!existing) throw new RequestError("Provider no longer exists.", 409);
	if (body.action === "delete-provider") { delete providers[id]; return; }
	if (body.action === "add-models") {
		if (!Array.isArray(body.models)) throw new RequestError("Choose the models to add.");
		const current = Array.isArray(existing.models) ? existing.models : [];
		const ids = new Set(current.map((item) => modelEntry(item).id));
		const additions: Fields[] = [];
		for (const value of body.models) {
			const item = object(value);
			if (!item || typeof item.id !== "string") throw new RequestError("Invalid model ID.");
			const modelId = item.id.trim();
			if (!modelId || ids.has(modelId)) continue;
			if (modelId.length > 2048 || /[\x00-\x1f\x7f-\x9f]/.test(modelId)) throw new RequestError("Invalid model ID.");
			const model: Fields = { id: modelId, input: ["text", "image"] };
			configureModel(model, item, apis, options.isOmp, preferences.saveHeaders);
			ids.add(modelId);
			additions.push(model);
		}
		if (!additions.length) throw new RequestError("Those models are already configured.", 409);
		existing.models = [...current, ...additions];
		return;
	}
	const models = Array.isArray(existing.models) ? existing.models : [];
	const modelId = text(body.model, "model ID", 2048);
	if (!modelId.trim()) throw new RequestError("Enter the model ID.");
	const index = models.findIndex((item) => modelEntry(item).id === modelId);
	if (body.action === "delete-model" && index >= 0) { models.splice(index, 1); return; }
	if (body.action === "add-model" && index < 0) {
		const model = { id: modelId, input: ["text", "image"] };
		configureModel(model, body, apis, options.isOmp, preferences.saveHeaders);
		existing.models = [...models, model];
		return;
	}
	if (body.action === "save-model" && index >= 0) {
		const model = modelEntry(models[index]);
		if (Object.hasOwn(body, "id")) {
			const nextId = text(body.id, "model ID", 2048).trim();
			if (!nextId) throw new RequestError("Enter the model ID.");
			if (nextId !== modelId) {
				if (models.some((item, at) => at !== index && modelEntry(item).id === nextId)) {
					throw new RequestError("The model list changed or the ID is already in use.", 409);
				}
				model.id = nextId;
			}
		}
		configureModel(model, body, apis, options.isOmp, preferences.saveHeaders);
		models[index] = model;
		return;
	}
	throw new RequestError("The model list changed or the ID is already in use.", 409);
}

type ProbedModel = { id: string; name?: string; contextWindow?: number; maxTokens?: number; image?: boolean; reasoning?: boolean };

function positiveCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function probeEndpoint(baseUrl: string, api: string): URL {
	const url = endpoint(baseUrl);
	const path = url.pathname.replace(/\/+$/, "").replace(/\/(?:chat\/completions|responses|completions|messages|models)$/, "");
	// omp-ctl probes versioned bases at /models and bare hosts at /v1/models.
	// Google Generative AI keeps its configured version segment (for example /v1beta).
	if (api === "google-generative-ai" || path.endsWith("/v1")) return new URL(`${path}/models`, url.origin);
	return new URL(`${path}/v1/models`, url.origin);
}

function probeKey(provider: Fields, override: unknown): string | undefined {
	if (typeof override === "string" && override.trim()) return override.trim();
	const stored = provider.apiKey;
	if (typeof stored !== "string") return undefined;
	// Environment references resolve in this process; shell references are never run from the web editor.
	if (stored.startsWith("$")) return process.env[stored.slice(1)]?.trim() || undefined;
	if (stored.startsWith("!")) return undefined;
	if (stored === "dummy" || stored === "ollama") return undefined;
	return stored || undefined;
}

function parseProbedModels(value: unknown): ProbedModel[] {
	const body = object(value);
	const list = Array.isArray(value) ? value : Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
	const models: ProbedModel[] = [];
	const seen = new Set<string>();
	for (const value of list) {
		const entry = object(value);
		if (!entry) continue;
		const raw = typeof entry.id === "string" ? entry.id : typeof entry.name === "string" ? entry.name : undefined;
		const id = raw?.trim().replace(/^models\//, "");
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const model: ProbedModel = { id };
		const name = publicText(entry.displayName) ?? publicText(entry.display_name) ?? (typeof entry.id === "string" ? publicText(entry.name) : undefined);
		if (name?.trim() && name.trim().length <= 200) model.name = name.trim();
		const contextWindow = positiveCount(entry.context_length) ?? positiveCount(entry.contextWindow) ?? positiveCount(entry.inputTokenLimit);
		if (contextWindow) model.contextWindow = contextWindow;
		const top = object(entry.top_provider);
		const maxTokens = positiveCount(entry.max_completion_tokens) ?? positiveCount(entry.max_output_tokens)
			?? positiveCount(entry.outputTokenLimit) ?? positiveCount(top?.max_completion_tokens);
		if (maxTokens) model.maxTokens = maxTokens;
		const architecture = object(entry.architecture);
		const modalities = Array.isArray(architecture?.input_modalities) ? architecture.input_modalities : [];
		if (modalities.length) model.image = modalities.includes("image");
		if (typeof entry.supports_reasoning === "boolean") model.reasoning = entry.supports_reasoning;
		else if (Array.isArray(entry.supported_parameters)) model.reasoning = entry.supported_parameters.includes("reasoning");
		models.push(model);
		if (models.length >= MAX_PROBED_MODELS) break;
	}
	return models.sort((left, right) => left.id.localeCompare(right.id));
}

async function probeModels(provider: Fields, body: Fields): Promise<ProbedModel[]> {
	const api = typeof body.api === "string" && body.api ? text(body.api, "API protocol", 100) : typeof provider.api === "string" ? provider.api : "";
	if (!api) throw new RequestError("Set the API protocol before fetching models.");
	if (!PROBE_APIS.includes(api)) throw new RequestError("Model discovery is not supported for this API protocol.");
	const baseUrl = typeof body.baseUrl === "string" && body.baseUrl.trim()
		? text(body.baseUrl, "Base URL").trim() : typeof provider.baseUrl === "string" ? provider.baseUrl : "";
	if (!baseUrl) throw new RequestError("Set the Base URL before fetching models.");
	const url = probeEndpoint(baseUrl, api);
	const key = probeKey(provider, body.apiKey);
	const headers: Record<string, string> = { accept: "application/json", "accept-encoding": "identity" };
	if (api === "anthropic-messages") {
		if (key) headers["x-api-key"] = key;
		headers["anthropic-version"] = "2023-06-01";
	} else if (api === "google-generative-ai") {
		if (key) headers["x-goog-api-key"] = key;
	} else if (key) {
		headers.authorization = `Bearer ${key}`;
	}
	let response: Response;
	try {
		response = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
	} catch {
		throw new RequestError("Could not reach the endpoint's model list.", 502);
	}
	if (!response.ok) {
		const detail = (await response.text().catch(() => "")).slice(0, 200).trim();
		throw new RequestError(`The endpoint returned HTTP ${response.status}${detail ? `: ${detail}` : "."}`, 502);
	}
	let json: unknown;
	try { json = await response.json(); } catch { throw new RequestError("The endpoint did not return a model list.", 502); }
	return parseProbedModels(json);
}

async function readJson(req: IncomingMessage): Promise<Fields> {
	if (req.headers["content-type"]?.split(";", 1)[0].trim() !== "application/json") throw new RequestError("Expected a JSON request.", 415);
	const chunks: Buffer[] = [];
	let length = 0;
	for await (const chunk of req) {
		const buffer = Buffer.from(chunk);
		length += buffer.length;
		if (length > MAX_BODY_BYTES) throw new RequestError("Request too large.", 413);
		chunks.push(buffer);
	}
	let body: unknown;
	try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new RequestError("Invalid JSON request."); }
	const result = object(body);
	if (!result) throw new RequestError("Expected a JSON object.");
	return result;
}

function send(res: ServerResponse, status: number, value: unknown) {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(value));
}

function backupOperation<T>(operation: () => T): T {
	try { return operation(); } catch (error) {
		throw new RequestError(error instanceof Error ? error.message : "Could not process the backup.");
	}
}

export async function startWebConfig(options: Options): Promise<WebConfigSession> {
	const assets = new Map<string, readonly [string, Buffer]>([
		["/", ["text/html", readFileSync(new URL("./web/index.html", import.meta.url))]],
		["/app.js", ["text/javascript", readFileSync(new URL("./web/app.js", import.meta.url))]],
		["/i18n.js", ["text/javascript", readFileSync(new URL("./web/i18n.js", import.meta.url))]],
		["/controls.js", ["text/javascript", readFileSync(new URL("./web/controls.js", import.meta.url))]],
		["/styles.css", ["text/css", readFileSync(new URL("./web/styles.css", import.meta.url))]],
		["/favicon.svg", ["image/svg+xml", readFileSync(new URL("./web/favicon.svg", import.meta.url))]],
	]);
	const preferences = readPreferences(options.loadPreferences());
	const token = preferences.tokenRequired ? randomBytes(32).toString("base64url") : undefined;
	const secret = token ? Buffer.from(`Bearer ${token}`) : undefined;
	const revisionKey = randomBytes(32);
	const apis = options.isOmp ? OMP_APIS : BASIC_APIS;
	const revision = (config: Config) => createHmac("sha256", revisionKey).update(JSON.stringify(config)).digest("hex");
	let address = "";
	let active = true;
	let pending: { id: string; expires: number; revision: string; providers: BackupProviders } | undefined;
	const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
		try {
			if (!active || req.headers.host !== address || (req.headers.origin && req.headers.origin !== `http://${address}`)) {
				throw new RequestError("This request is not allowed.", 403);
			}
			const path = req.url ?? "";
			const asset = assets.get(path);
			if (req.method === "GET" && asset) {
				res.writeHead(200, { "Content-Type": `${asset[0]}; charset=utf-8` });
				res.end(asset[1]);
				return;
			}
			if (secret) {
				const auth = Buffer.from(req.headers.authorization ?? "");
				if (auth.length !== secret.length || !timingSafeEqual(auth, secret)) throw new RequestError("Open the current link from /endpoint-custom-web.", 401);
			}
			if (req.method === "GET" && path === "/api/preferences") {
				send(res, 200, readPreferences(options.loadPreferences()));
				return;
			}
			if (req.method === "GET" && path === "/api/state") {
				const config = options.load();
				const current = readPreferences(options.loadPreferences());
				send(res, 200, { revision: revision(config), isOmp: options.isOmp, apis, modes: MODES, efforts: EFFORTS, builtins: [...options.builtins],
					providers: Object.entries(config.providers ?? {}).map(([id, value]) => providerView(id, value, current.saveHeaders)) });
				return;
			}
			if (req.method !== "POST" || !["/api/preferences", "/api/update", "/api/export", "/api/preview", "/api/import", "/api/probe"].includes(path)) throw new RequestError("Not found.", 404);
			if (req.headers.origin !== `http://${address}`) throw new RequestError("This request is not allowed.", 403);
			const body = await readJson(req);
			if (!active) throw new RequestError("The Web UI session has ended.", 403);
			if (path === "/api/preferences") {
				const preferences = updatePreferences(readPreferences(options.loadPreferences()), body);
				try { options.savePreferences(preferences); }
				catch { throw new RequestError("Could not save display preferences.", 500); }
				send(res, 200, preferences);
				return;
			}
			const config = options.load();
			if (path === "/api/probe") {
				const providerId = body.provider === undefined || body.provider === "" ? "" : text(body.provider, "provider ID", 120);
				let provider: Fields = {};
				if (providerId) {
					const found = object((config.providers ?? {})[providerId]);
					if (!found) throw new RequestError("Provider no longer exists.", 409);
					provider = found;
				}
				send(res, 200, { models: await probeModels(provider, body) });
				return;
			}
			if (path === "/api/export") {
				const backup = backupOperation(() => createConfigBackup(config.providers ?? {}, password(body.password)));
				res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": "attachment; filename=models-backup.json" });
				res.end(backup);
				return;
			}
			if (path === "/api/preview") {
				pending = undefined;
				if (typeof body.backup !== "string") throw new RequestError("Choose a backup file.");
				const source = body.backup;
				const backup = backupOperation(() => parseConfigBackup(source));
				if ("encryption" in backup && !body.password) { send(res, 200, { passwordRequired: true }); return; }
				const providers = backupOperation(() => readBackupProviders(backup, password(body.password)));
				const rows = Object.entries(providers).map(([id, provider]) => ({ id, baseUrl: provider.baseUrl,
					existing: Object.hasOwn(config.providers ?? {}, id), builtin: options.builtins.has(id) }));
				pending = { id: randomBytes(18).toString("base64url"), expires: Date.now() + 5 * 60 * 1000, revision: revision(config), providers };
				send(res, 200, { id: pending.id, rows });
				return;
			}
			if (path === "/api/import") {
				if (!pending || pending.id !== body.id) throw new RequestError("Preview the backup again before importing.", 409);
				const preview = pending;
				pending = undefined;
				if (preview.expires <= Date.now() || preview.revision !== revision(config)) {
					throw new RequestError("The preview expired or the configuration changed. Preview the backup again before importing.", 409);
				}
				const { providers, added, skipped } = mergeBackupProviders(config.providers ?? {}, preview.providers, options.isOmp);
				if (added) options.save({ ...config, providers });
				send(res, 200, { added, skipped });
				return;
			}
			if (body.revision !== revision(config)) throw new RequestError("The configuration changed. Reload the page data before saving.", 409);
			updateConfig(config, body, options, apis, readPreferences(options.loadPreferences()));
			options.save(config);
			send(res, 200, { ok: true });
		} catch (error) {
			if (!res.headersSent && !res.destroyed) {
				send(res, error instanceof RequestError ? error.status : 500, {
					error: error instanceof RequestError ? error.message : "Could not read or save the active models configuration. Check the file and its permissions.",
				});
			}
		}
	});
	const listen = (port: number) => new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => { server.off("listening", onListening); reject(error); };
		const onListening = () => { server.off("error", onError); resolve(); };
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(port, HOST);
	});
	let portFallback = false;
	try {
		await listen(preferences.port);
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
		if (!preferences.port || (code !== "EADDRINUSE" && code !== "EACCES")) throw error;
		portFallback = true;
		await listen(0);
	}
	const listening = server.address();
	if (!listening || typeof listening === "string") { server.close(); throw new Error("Could not start the local configuration server."); }
	address = `${HOST}:${listening.port}`;
	server.unref();
	return {
		url: token ? `http://${address}/#${token}` : `http://${address}/`,
		port: listening.port,
		preferredPort: preferences.port,
		portFallback,
		tokenRequired: preferences.tokenRequired,
		close() {
			if (!active) return;
			active = false;
			pending = undefined;
			server.close();
			server.closeAllConnections?.();
		},
	};
}
