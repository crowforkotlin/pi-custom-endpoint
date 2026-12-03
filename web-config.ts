import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createConfigBackup, MAX_BACKUP_BYTES, mergeBackupProviders, parseConfigBackup, readBackupProviders } from "./config-backup.ts";
import type { BackupProviders } from "./config-backup.ts";

type Fields = Record<string, unknown>;
type Config = { providers?: Record<string, unknown> };
export type DisplayPreferences = { language: "system" | "zh" | "en"; appearance: "system" | "light" | "dark" };
type Options = {
	load: () => Config;
	save: (config: Config) => void;
	loadPreferences: () => unknown;
	savePreferences: (preferences: DisplayPreferences) => void;
	isOmp: boolean;
	builtins: ReadonlySet<string>;
};
export type WebConfigSession = { url: string; close: () => void };
const HOST = "127.0.0.1";
const MAX_BODY_BYTES = MAX_BACKUP_BYTES * 2 + 65536;
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const MODES = ["effort", "budget", "google-level", "anthropic-adaptive", "anthropic-budget-effort"];
const BASIC_APIS = ["openai-completions", "openai-responses", "anthropic-messages"];
const OMP_APIS = [...BASIC_APIS, "openai-codex-responses", "azure-openai-responses", "bedrock-converse-stream",
	"google-generative-ai", "google-vertex", "openrouter-decisions", "typesafe"];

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

function readDisplayPreferences(value: unknown): DisplayPreferences | undefined {
	const preferences = object(value);
	const language = preferences?.language;
	const appearance = preferences?.appearance;
	if ((language === "system" || language === "zh" || language === "en")
		&& (appearance === "system" || appearance === "light" || appearance === "dark")) {
		return { language, appearance };
	}
	return undefined;
}

function modelEntry(value: unknown): Fields {
	return typeof value === "string" ? { id: value } : object(value) ?? {};
}

function publicText(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function publicModel(value: unknown) {
	const model = modelEntry(value);
	const thinking = object(model.thinking);
	return {
		id: publicText(model.id), name: publicText(model.name), api: publicText(model.api),
		baseUrl: publicUrl(model.baseUrl),
		reasoning: typeof model.reasoning === "boolean" ? model.reasoning : undefined,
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

function providerView(id: string, value: unknown) {
	const provider = object(value) ?? {};
	return {
		id,
		api: publicText(provider.api),
		baseUrl: publicUrl(provider.baseUrl),
		hasKey: typeof provider.apiKey === "string" && !!provider.apiKey && provider.apiKey !== "dummy" && provider.apiKey !== "ollama",
		models: Array.isArray(provider.models) ? provider.models.map(publicModel).filter((model) => model.id !== undefined) : [],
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

function configureModel(model: Fields, body: Fields, apis: string[], isOmp: boolean) {
	configureEndpoint(model, body, apis, true);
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

function updateConfig(config: Config, body: Fields, options: Options, apis: string[]) {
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
			const key = text(body.apiKey, "API key", 8192).trim();
			if (/^[!$]/.test(key)) throw new RequestError("Set command or environment key references outside the Web UI.");
			provider.apiKey = key || "dummy";
		}
		providers[id] = provider;
		return;
	}
	if (!existing) throw new RequestError("Provider no longer exists.", 409);
	if (body.action === "delete-provider") { delete providers[id]; return; }
	const models = Array.isArray(existing.models) ? existing.models : [];
	const modelId = text(body.model, "model ID", 2048);
	if (!modelId.trim()) throw new RequestError("Enter the model ID.");
	const index = models.findIndex((item) => modelEntry(item).id === modelId);
	if (body.action === "delete-model" && index >= 0) { models.splice(index, 1); return; }
	if (body.action === "add-model" && index < 0) {
		const model = { id: modelId, input: ["text", "image"] };
		configureModel(model, body, apis, options.isOmp);
		existing.models = [...models, model];
		return;
	}
	if (body.action === "save-model" && index >= 0) {
		const model = modelEntry(models[index]);
		configureModel(model, body, apis, options.isOmp);
		models[index] = model;
		return;
	}
	throw new RequestError("The model list changed or the ID is already in use.", 409);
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
	]);
	const token = randomBytes(32).toString("base64url");
	const secret = Buffer.from(`Bearer ${token}`);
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
		res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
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
			const auth = Buffer.from(req.headers.authorization ?? "");
			if (auth.length !== secret.length || !timingSafeEqual(auth, secret)) throw new RequestError("Open the current link from /endpoint-custom-web.", 401);
			if (req.method === "GET" && path === "/api/preferences") {
				send(res, 200, readDisplayPreferences(options.loadPreferences()) ?? { language: "system", appearance: "system" });
				return;
			}
			if (req.method === "GET" && path === "/api/state") {
				const config = options.load();
				send(res, 200, { revision: revision(config), isOmp: options.isOmp, apis, modes: MODES, efforts: EFFORTS, builtins: [...options.builtins],
					providers: Object.entries(config.providers ?? {}).map(([id, value]) => providerView(id, value)) });
				return;
			}
			if (req.method !== "POST" || !["/api/preferences", "/api/update", "/api/export", "/api/preview", "/api/import"].includes(path)) throw new RequestError("Not found.", 404);
			if (req.headers.origin !== `http://${address}`) throw new RequestError("This request is not allowed.", 403);
			const body = await readJson(req);
			if (!active) throw new RequestError("The Web UI session has ended.", 403);
			if (path === "/api/preferences") {
				const preferences = readDisplayPreferences(body);
				if (!preferences) throw new RequestError("Invalid display preferences.");
				try { options.savePreferences(preferences); }
				catch { throw new RequestError("Could not save display preferences.", 500); }
				send(res, 200, preferences);
				return;
			}
			const config = options.load();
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
			updateConfig(config, body, options, apis);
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
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, HOST, () => { server.off("error", reject); resolve(); });
	});
	const listening = server.address();
	if (!listening || typeof listening === "string") { server.close(); throw new Error("Could not start the local configuration server."); }
	address = `${HOST}:${listening.port}`;
	server.unref();
	return {
		url: `http://${address}/#${token}`,
		close() {
			if (!active) return;
			active = false;
			pending = undefined;
			server.close();
			server.closeAllConnections?.();
		},
	};
}
