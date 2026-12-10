import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { createConfigBackup } from "../config-backup.ts";
import { startWebConfig } from "../web-config.ts";
import { systemLanguage } from "../web/i18n.js";

test("choose the first supported browser language, falling back to English", () => {
	assert.equal(systemLanguage(["zh-TW", "en-US"]), "zh");
	assert.equal(systemLanguage(["ja-JP", "zh-CN"]), "zh");
	assert.equal(systemLanguage(["en-GB", "zh-CN"]), "en");
	assert.equal(systemLanguage(["de-DE"]), "en");
});

const fixtureProvider = {
	api: "openai-completions",
	baseUrl: "https://api.example.test/v1",
	apiKey: "test-only-provider-key",
	headers: { Authorization: "test-only-provider-header" },
	models: [{ id: "group/example", headers: { "X-API-Key": "test-only-model-header" }, cost: { input: 1 } }],
};

async function editor(t, initialPreferences, isOmp = true) {
	let config = { providers: { gateway: structuredClone(fixtureProvider) } };
	let preferences = initialPreferences;
	const session = await startWebConfig({
		isOmp, builtins: new Set(["openai"]),
		load: () => structuredClone(config),
		save: (next) => { config = next; },
		loadPreferences: () => preferences,
		savePreferences: (next) => { preferences = next; },
	});
	t.after(session.close);
	const url = new URL(session.url);
	const token = url.hash.slice(1);
	const auth = token ? { Authorization: `Bearer ${token}` } : {};
	const get = (path, headers = auth) => fetch(new URL(path, url), { headers });
	const post = (path, value, origin = url.origin) => fetch(new URL(path, url), {
		method: "POST",
		headers: { ...auth, Origin: origin, "Content-Type": "application/json" },
		body: JSON.stringify(value),
	});
	return { get, post, session, url, get config() { return config; }, get preferences() { return preferences; } };
}

function listen(server) {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve(server.address().port);
		});
	});
}

async function expectStatus(response, status) {
	const body = await response.text();
	assert.equal(response.status, status, body);
	return body;
}

async function json(response, status = 200) {
	return JSON.parse(await expectStatus(response, status));
}

test("serve bundled assets and restrict configuration access to the local session", async (t) => {
	const { get, post, url } = await editor(t);
	assert.equal(url.hostname, "127.0.0.1");
	const page = await get("/", {});
	assert.match(page.headers.get("content-security-policy"), /img-src 'self'/);
	assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
	assert.match(await expectStatus(page, 200), /Pi Custom Providers/);
	for (const [path, contentType] of [["/styles.css", /text\/css/], ["/app.js", /text\/javascript/], ["/i18n.js", /text\/javascript/], ["/controls.js", /text\/javascript/], ["/favicon.svg", /image\/svg\+xml/]]) {
		const asset = await get(path, {});
		assert.match(asset.headers.get("content-type"), contentType);
		assert.ok(await expectStatus(asset, 200));
	}
	await expectStatus(await get("/api/state", {}), 401);
	await expectStatus(await post("/api/export", {}, "https://other.example.test"), 403);
	const response = await get("/api/state");
	assert.equal(response.headers.get("cache-control"), "no-store");
	const text = await expectStatus(response, 200);
	assert.doesNotMatch(text, /test-only|apiKey|headers/);
	const { providers } = JSON.parse(text);
	assert.equal(providers[0].hasKey, true);
	assert.equal(providers[0].models[0].id, "group/example");
});

test("store only supported display preferences without changing model settings", async (t) => {
	const session = await editor(t);
	const defaults = { language: "system", appearance: "system", port: 0, tokenRequired: true, saveApiKey: false, saveHeaders: false };
	const { revision } = await json(await session.get("/api/state"));
	assert.deepEqual(await json(await session.get("/api/preferences")), defaults);
	await expectStatus(await session.get("/api/preferences", {}), 401);
	await expectStatus(await session.post("/api/preferences", { language: "zh", appearance: "other" }), 400);
	const preference = { language: "zh", appearance: "dark" };
	assert.deepEqual(await json(await session.post("/api/preferences", { ...preference, extra: "not stored" })), { ...defaults, ...preference });
	assert.deepEqual(await json(await session.get("/api/preferences")), { ...defaults, ...preference });
	assert.equal((await json(await session.get("/api/state"))).revision, revision);
});

test("save editor port and access preferences with validation", async (t) => {
	const session = await editor(t);
	await expectStatus(await session.post("/api/preferences", { port: 80 }), 400);
	await expectStatus(await session.post("/api/preferences", { port: 8787.5 }), 400);
	await expectStatus(await session.post("/api/preferences", { port: "8787" }), 400);
	await expectStatus(await session.post("/api/preferences", { tokenRequired: "yes" }), 400);
	const saved = await json(await session.post("/api/preferences", { port: 8787, tokenRequired: false }));
	assert.deepEqual(saved, { language: "system", appearance: "system", port: 8787, tokenRequired: false, saveApiKey: false, saveHeaders: false });
	assert.deepEqual(session.preferences, saved);
	assert.deepEqual(await json(await session.get("/api/preferences")), saved);
});

test("gate API keys and HTTP headers behind the saved switches", async (t) => {
	const session = await editor(t);
	await expectStatus(await session.post("/api/preferences", { saveApiKey: "yes" }), 400);
	await expectStatus(await session.post("/api/preferences", { saveHeaders: 1 }), 400);
	let state = await json(await session.get("/api/state"));
	assert.equal(state.providers[0].headers, undefined);
	assert.equal(state.providers[0].models[0].headers, undefined);
	assert.doesNotMatch(JSON.stringify(state), /test-only/);
	await expectStatus(await session.post("/api/update", {
		action: "save-provider", provider: "gateway", revision: state.revision, apiKey: "typed",
	}), 400);
	await expectStatus(await session.post("/api/update", {
		action: "save-provider", provider: "gateway", revision: state.revision, headers: { "X-Test": "yes" },
	}), 400);
	await expectStatus(await session.post("/api/update", {
		action: "save-model", provider: "gateway", model: "group/example", revision: state.revision, headers: { "X-Model": "yes" },
	}), 400);

	const saved = await json(await session.post("/api/preferences", { saveApiKey: true, saveHeaders: true }));
	assert.equal(saved.saveApiKey, true);
	assert.equal(saved.saveHeaders, true);
	state = await json(await session.get("/api/state"));
	assert.deepEqual(state.providers[0].headers, fixtureProvider.headers);
	assert.deepEqual(state.providers[0].models[0].headers, fixtureProvider.models[0].headers);
	assert.equal(state.providers[0].apiKey, undefined);
	assert.equal(state.providers[0].models[0].apiKey, undefined);

	await json(await session.post("/api/update", {
		action: "save-provider", provider: "gateway", revision: state.revision,
		apiKey: "new-provider-key", headers: { "X-Test": "yes" },
	}));
	assert.equal(session.config.providers.gateway.apiKey, "new-provider-key");
	assert.deepEqual(session.config.providers.gateway.headers, { "X-Test": "yes" });

	state = await json(await session.get("/api/state"));
	await json(await session.post("/api/update", {
		action: "save-model", provider: "gateway", model: "group/example", revision: state.revision,
		headers: { "X-Model": "yes" },
	}));
	assert.deepEqual(session.config.providers.gateway.models[0].headers, { "X-Model": "yes" });

	for (const headers of ["nope", [], { "Bad Header": "x" }, { "X-Test": 1 }, { "X-Test": "a\nb" }]) {
		state = await json(await session.get("/api/state"));
		await expectStatus(await session.post("/api/update", {
			action: "save-provider", provider: "gateway", revision: state.revision, headers,
		}), 400);
	}

	state = await json(await session.get("/api/state"));
	await json(await session.post("/api/update", {
		action: "save-provider", provider: "gateway", revision: state.revision, headers: null,
	}));
	assert.equal(session.config.providers.gateway.headers, undefined);
});

test("listen on the configured port and fall back when it is busy", async (t) => {
	const blocker = createServer();
	const busy = await listen(blocker);
	t.after(() => blocker.close());

	const fallback = await editor(t, { language: "system", appearance: "system", port: busy, tokenRequired: true });
	assert.equal(fallback.session.preferredPort, busy);
	assert.equal(fallback.session.portFallback, true);
	assert.notEqual(fallback.session.port, busy);
	assert.equal(fallback.url.port, String(fallback.session.port));
	assert.equal((await json(await fallback.get("/api/state"))).providers.length, 1);

	const free = createServer();
	const preferred = await listen(free);
	await new Promise((resolve) => free.close(resolve));
	const stable = await editor(t, { language: "system", appearance: "system", port: preferred, tokenRequired: true });
	assert.equal(stable.session.preferredPort, preferred);
	assert.equal(stable.session.port, preferred);
	assert.equal(stable.session.portFallback, false);
	assert.equal(stable.url.port, String(preferred));
});

test("skip the access token when protection is disabled", async (t) => {
	const session = await editor(t, { language: "system", appearance: "system", port: 0, tokenRequired: false });
	assert.equal(session.url.hash, "");
	assert.equal(session.session.tokenRequired, false);
	assert.equal((await json(await session.get("/api/state", {}))).isOmp, true);
	await expectStatus(await session.post("/api/preferences", { appearance: "dark" }, "https://other.example.test"), 403);
	assert.equal((await json(await session.post("/api/preferences", { appearance: "dark" }))).appearance, "dark");
});

test("probe model lists and bulk add models with discovered defaults", async (t) => {
	let upstreamRequest;
	const upstream = createServer((req, res) => {
		upstreamRequest = { url: req.url, authorization: req.headers.authorization };
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ data: [
			{ id: "alpha", name: "Alpha", context_length: 32000 },
			{ id: "beta", architecture: { input_modalities: ["text", "image"] }, supported_parameters: ["reasoning"], top_provider: { max_completion_tokens: 4096 } },
		] }));
	});
	const port = await listen(upstream);
	t.after(() => upstream.close());
	const session = await editor(t);
	const probed = await json(await session.post("/api/probe", { provider: "gateway", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "typed-key" }));
	assert.deepEqual(probed.models, [
		{ id: "alpha", name: "Alpha", contextWindow: 32000 },
		{ id: "beta", maxTokens: 4096, image: true, reasoning: true },
	]);
	assert.deepEqual(upstreamRequest, { url: "/v1/models", authorization: "Bearer typed-key" });
	await json(await session.post("/api/probe", { provider: "gateway", baseUrl: `http://127.0.0.1:${port}`, apiKey: "typed-key" }));
	assert.deepEqual(upstreamRequest, { url: "/v1/models", authorization: "Bearer typed-key" });

	const { revision } = await json(await session.get("/api/state"));
	await expectStatus(await session.post("/api/update", {
		action: "add-models", provider: "gateway", revision,
		models: [probed.models[0], { ...probed.models[1], reasoning: "on" }],
	}), 200);
	assert.deepEqual(session.config.providers.gateway.models.slice(1), [
		{ id: "alpha", name: "Alpha", input: ["text", "image"], contextWindow: 32000 },
		{ id: "beta", input: ["text", "image"], maxTokens: 4096, reasoning: true },
	]);
	await expectStatus(await session.post("/api/update", {
		action: "add-models", provider: "gateway", revision: (await json(await session.get("/api/state"))).revision,
		models: [{ id: "alpha" }],
	}), 409);
});

test("rename a model id while keeping settings and reject collisions", async (t) => {
	const session = await editor(t);
	let { revision } = await json(await session.get("/api/state"));
	await expectStatus(await session.post("/api/update", {
		action: "save-model", provider: "gateway", model: "group/example", id: "group/renamed", revision,
	}), 200);
	assert.equal(session.config.providers.gateway.models[0].id, "group/renamed");
	assert.deepEqual(session.config.providers.gateway.models[0].headers, fixtureProvider.models[0].headers);
	assert.deepEqual(session.config.providers.gateway.models[0].cost, { input: 1 });

	({ revision } = await json(await session.get("/api/state")));
	await expectStatus(await session.post("/api/update", {
		action: "add-models", provider: "gateway", revision, models: [{ id: "second" }],
	}), 200);
	({ revision } = await json(await session.get("/api/state")));
	await expectStatus(await session.post("/api/update", {
		action: "save-model", provider: "gateway", model: "group/renamed", id: "second", revision,
	}), 409);
	assert.ok(session.config.providers.gateway.models.some((model) => model.id === "group/renamed"));
	await expectStatus(await session.post("/api/update", {
		action: "save-model", provider: "gateway", model: "group/renamed", id: "  ", revision,
	}), 400);
	assert.ok(session.config.providers.gateway.models.some((model) => model.id === "group/renamed"));
});

test("save model settings without replacing unrelated settings and reject stale saves", async (t) => {
	const session = await editor(t);
	const { revision } = await json(await session.get("/api/state"));
	const change = {
		action: "save-model", provider: "gateway", model: "group/example", revision,
		api: "openai-responses", baseUrl: "https://model.example.test/v1", reasoning: "custom",
		thinking: { mode: "effort", efforts: ["low", "max"], defaultLevel: "max" },
	};
	await expectStatus(await session.post("/api/update", change), 200);
	const { gateway } = session.config.providers;
	assert.equal(gateway.apiKey, fixtureProvider.apiKey);
	assert.deepEqual(gateway.headers, fixtureProvider.headers);
	assert.deepEqual(gateway.models[0], {
		...fixtureProvider.models[0], api: change.api, baseUrl: change.baseUrl, reasoning: true, thinking: change.thinking,
	});
	await expectStatus(await session.post("/api/update", { ...change, name: "Stale change" }), 409);
	assert.equal(session.config.providers.gateway.models[0].name, undefined);
});

test("configure Pi reasoning ceilings from the web editor", async (t) => {
	const session = await editor(t, undefined, false);
	let state = await json(await session.get("/api/state"));
	assert.equal(state.isOmp, false);
	assert.equal(state.providers[0].models[0].reasoningCeiling, undefined);

	await expectStatus(await session.post("/api/update", {
		action: "save-model", provider: "gateway", model: "group/example", revision: state.revision, reasoning: "max",
	}), 200);
	let model = session.config.providers.gateway.models[0];
	assert.equal(model.reasoning, true);
	assert.deepEqual(model.thinkingLevelMap, { xhigh: "xhigh", max: "max" });
	assert.deepEqual(model.thinking.efforts, ["minimal", "low", "medium", "high", "xhigh", "max"]);
	assert.equal(model.thinking.defaultLevel, "max");
	state = await json(await session.get("/api/state"));
	assert.equal(state.providers[0].models[0].reasoningCeiling, "max");

	await expectStatus(await session.post("/api/update", {
		action: "save-model", provider: "gateway", model: "group/example", revision: state.revision, reasoning: "medium",
	}), 200);
	model = session.config.providers.gateway.models[0];
	assert.deepEqual(model.thinkingLevelMap, { high: null });
	assert.deepEqual(model.thinking.efforts, ["minimal", "low", "medium"]);
	assert.equal(model.thinking.defaultLevel, "medium");
	state = await json(await session.get("/api/state"));
	assert.equal(state.providers[0].models[0].reasoningCeiling, "medium");

	await expectStatus(await session.post("/api/update", {
		action: "save-model", provider: "gateway", model: "group/example", revision: state.revision, reasoning: "inherit",
	}), 200);
	model = session.config.providers.gateway.models[0];
	assert.equal(model.reasoning, undefined);
	assert.equal(model.thinking, undefined);
	assert.equal(model.thinkingLevelMap, undefined);
	state = await json(await session.get("/api/state"));
	assert.equal(state.providers[0].models[0].reasoningCeiling, undefined);
});

test("export without credentials and require a current, decrypted preview to import", async (t) => {
	const session = await editor(t);
	const exported = await expectStatus(await session.post("/api/export", {}), 200);
	assert.doesNotMatch(exported, /test-only|apiKey|headers/);
	const password = "fixture passphrase";
	const backup = createConfigBackup({ gateway: fixtureProvider, restored: fixtureProvider }, password);
	assert.deepEqual(await json(await session.post("/api/preview", { backup })), { passwordRequired: true });
	await expectStatus(await session.post("/api/preview", { backup, password: "wrong" }), 400);
	const preview = () => session.post("/api/preview", { backup, password }).then((response) => json(response));
	const oldPreview = await preview();
	assert.deepEqual(oldPreview.rows.map(({ id, existing }) => [id, existing]), [["gateway", true], ["restored", false]]);
	assert.equal(session.config.providers.restored, undefined);
	const { revision } = await json(await session.get("/api/state"));
	await expectStatus(await session.post("/api/update", {
		action: "save-provider", provider: "gateway", revision, baseUrl: "https://updated.example.test/v1",
	}), 200);
	await expectStatus(await session.post("/api/import", { id: oldPreview.id }), 409);
	assert.equal(session.config.providers.restored, undefined);
	const current = await preview();
	assert.deepEqual(await json(await session.post("/api/import", { id: current.id })), { added: 1, skipped: 1 });
	assert.equal(session.config.providers.gateway.baseUrl, "https://updated.example.test/v1");
	assert.equal(session.config.providers.restored.apiKey, "dummy");
	assert.equal(session.config.providers.restored.headers, undefined);
	await expectStatus(await session.post("/api/import", { id: current.id }), 409);
});
