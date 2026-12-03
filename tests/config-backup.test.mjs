import assert from "node:assert/strict";
import test from "node:test";
import { createConfigBackup, parseConfigBackup, readBackupProviders } from "../config-backup.ts";

const providers = {
	gateway: {
		api: "openai-completions",
		baseUrl: "https://api.example.test/v1",
		apiKey: "test-only-excluded-key",
		headers: { Authorization: "test-only-excluded-header" },
		models: [{
			id: "group/example",
			name: "Example route",
			reasoning: true,
			thinking: { mode: "effort", efforts: ["low", "max"], defaultLevel: "low" },
			headers: { "X-API-Key": "test-only-excluded-model-header" },
		}],
		modelOverrides: { existing: { headers: { Authorization: "test-only-excluded-override" }, maxTokens: 8192 } },
		auth: "oauth",
		requestMetadata: { private: "test-only-excluded-metadata" },
	},
};

const read = (text, password) => readBackupProviders(parseConfigBackup(text), password);

test("plaintext backups round-trip supported settings without credentials", () => {
	const text = createConfigBackup(providers);
	assert.doesNotMatch(text, /apiKey|headers|test-only-excluded/);
	const result = read(text).gateway;
	assert.equal(result.baseUrl, providers.gateway.baseUrl);
	assert.equal(Object.hasOwn(result, "auth"), false);
	assert.equal(read(createConfigBackup({ local: { auth: "none" } })).local.auth, "none");
	assert.equal(result.models[0].id, "group/example");
	assert.deepEqual(result.models[0].thinking, providers.gateway.models[0].thinking);
	assert.deepEqual(result.modelOverrides.existing, { maxTokens: 8192 });
});

test("encrypted backups require the correct password and reject tampering", () => {
	const password = "fixture passphrase";
	const text = createConfigBackup(providers, password);
	assert.doesNotMatch(text, /api\.example|Example route|fixture passphrase/);
	assert.notEqual(text, createConfigBackup(providers, password));
	assert.throws(() => read(text), /password is required/);
	assert.throws(() => read(text, "wrong"), /Wrong password or damaged backup/);
	assert.deepEqual(read(text, password), read(createConfigBackup(providers)));
	const modified = JSON.parse(text);
	const ciphertext = Buffer.from(modified.encryption.ciphertext, "base64");
	ciphertext[0] ^= 1;
	modified.encryption.ciphertext = ciphertext.toString("base64");
	assert.throws(() => read(JSON.stringify(modified), password), /Wrong password or damaged backup/);
});

test("import ignores extra credential fields and rejects unsafe identifiers and URLs", () => {
	const text = createConfigBackup(providers);
	const modified = JSON.parse(text);
	modified.providers.gateway.apiKey = "not-imported";
	modified.providers.gateway.models[0].headers = { Authorization: "not-imported" };
	assert.deepEqual(read(JSON.stringify(modified)), read(text));
	assert.throws(() => createConfigBackup({ gateway: { baseUrl: "https://example.test/v1?key=fixture" } }), /without credentials/);
	const url = new URL("https://example.test/v1");
	url.username = "fixture-user";
	url.password = "fixture-only";
	assert.throws(() => createConfigBackup({ gateway: { baseUrl: url.href } }), /without credentials/);
	assert.throws(() => read(text.replace('"gateway"', '"constructor"')), /provider ID is invalid/);
	assert.throws(() => read(text.replace('"version": 1', '"version": 2')), /Unsupported configuration backup format/);
});
