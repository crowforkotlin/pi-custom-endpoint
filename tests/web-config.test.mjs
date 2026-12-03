import assert from "node:assert/strict";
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

async function editor(t) {
	let config = { providers: { gateway: structuredClone(fixtureProvider) } };
	let preferences;
	const server = await startWebConfig({
		isOmp: true, builtins: new Set(["openai"]),
		load: () => structuredClone(config),
		save: (next) => { config = next; },
		loadPreferences: () => preferences,
		savePreferences: (next) => { preferences = next; },
	});
	t.after(server.close);
	const url = new URL(server.url);
	assert.equal(url.hostname, "127.0.0.1");
	const auth = { Authorization: `Bearer ${url.hash.slice(1)}` };
	const get = (path, headers = auth) => fetch(new URL(path, url), { headers });
	const post = (path, value, origin = url.origin) => fetch(new URL(path, url), {
		method: "POST",
		headers: { ...auth, Origin: origin, "Content-Type": "application/json" },
		body: JSON.stringify(value),
	});
	return { get, post, get config() { return config; } };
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
	const { get, post } = await editor(t);
	const page = await get("/", {});
	assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
	assert.match(await expectStatus(page, 200), /Custom Endpoints/);
	for (const [path, contentType] of [["/styles.css", /text\/css/], ["/app.js", /text\/javascript/], ["/i18n.js", /text\/javascript/], ["/controls.js", /text\/javascript/]]) {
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
	const { revision } = await json(await session.get("/api/state"));
	assert.deepEqual(await json(await session.get("/api/preferences")), { language: "system", appearance: "system" });
	await expectStatus(await session.get("/api/preferences", {}), 401);
	await expectStatus(await session.post("/api/preferences", { language: "zh", appearance: "other" }), 400);
	const preference = { language: "zh", appearance: "dark" };
	assert.deepEqual(await json(await session.post("/api/preferences", { ...preference, extra: "not stored" })), preference);
	assert.deepEqual(await json(await session.get("/api/preferences")), preference);
	assert.equal((await json(await session.get("/api/state"))).revision, revision);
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
