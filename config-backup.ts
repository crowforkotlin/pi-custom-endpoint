import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

const FORMAT = "pi-custom-endpoint-backup";
const VERSION = 1;
const AAD = Buffer.from(`${FORMAT}:${VERSION}`);
const KDF_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const MAX_BACKUP_BYTES = 8 * 1024 * 1024;

type BackupRecord = Record<string, unknown>;
export type BackupProviders = Record<string, BackupRecord>;
export function mergeBackupProviders(current: Record<string, unknown>, imported: BackupProviders, isOmp: boolean) {
	const providers = { ...current };
	let added = 0;
	let skipped = 0;
	for (const [id, entry] of Object.entries(imported)) {
		if (Object.hasOwn(providers, id)) { skipped++; continue; }
		const provider = { ...entry };
		if (provider.baseUrl && (!isOmp || provider.auth !== "none")) provider.apiKey = "dummy";
		providers[id] = provider;
		added++;
	}
	return { providers, added, skipped };
}

type Encryption = { salt: Buffer; iv: Buffer; tag: Buffer; ciphertext: Buffer };
type Backup = { providers: unknown } | { encryption: Encryption };

function record(value: unknown): BackupRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Invalid backup object.");
	}
	return value as BackupRecord;
}

function safeString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && !/[\x00-\x1f\x7f-\x9f]/.test(value);
}

function copyStrings(target: BackupRecord, source: BackupRecord, keys: string[]) {
	for (const key of keys) if (safeString(source[key])) target[key] = source[key];
}

function copyFlags(target: BackupRecord, source: BackupRecord, keys: string[]) {
	for (const key of keys) if (typeof source[key] === "boolean") target[key] = source[key];
}

function copyNumbers(target: BackupRecord, source: BackupRecord, keys: string[]) {
	for (const key of keys) {
		const value = source[key];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) target[key] = value;
	}
}

function copyUrl(target: BackupRecord, source: BackupRecord) {
	const value = source.baseUrl;
	if (value === undefined) return;
	if (!safeString(value)) throw new Error("A Base URL is invalid.");
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("A Base URL is invalid.");
	}
	if (!["http:", "https:"].includes(url.protocol) || /[?#]/.test(value) || url.username || url.password) {
		throw new Error("Backups require HTTP(S) Base URLs without credentials, query strings, or fragments.");
	}
	target.baseUrl = value;
}

function copyEffortMap(value: unknown): BackupRecord {
	const source = record(value);
	const result: BackupRecord = {};
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
		if (source[level] === null || safeString(source[level])) result[level] = source[level];
	}
	return result;
}

function copyCompat(source: BackupRecord, target: BackupRecord) {
	if (source.compat === undefined) return;
	const from = record(source.compat);
	const compat: BackupRecord = {};
	copyFlags(compat, from, ["supportsDeveloperRole", "supportsReasoningEffort"]);
	copyStrings(compat, from, ["thinkingFormat", "maxTokensField"]);
	if (from.reasoningEffortMap !== undefined) compat.reasoningEffortMap = copyEffortMap(from.reasoningEffortMap);
	if (Object.keys(compat).length) target.compat = compat;
}

function copyModel(value: unknown, requireId: boolean): BackupRecord | string {
	if (requireId && safeString(value)) return value;
	const source = record(value);
	const target: BackupRecord = {};
	if (requireId) {
		if (!safeString(source.id)) throw new Error("A model is missing its ID.");
		target.id = source.id;
	}
	copyUrl(target, source);
	copyStrings(target, source, ["name", "api", "kind"]);
	copyFlags(target, source, ["reasoning"]);
	copyNumbers(target, source, ["contextWindow", "maxContextWindow", "maxTokens"]);
	if (Array.isArray(source.input)) target.input = source.input.filter((item) => item === "text" || item === "image");
	if (source.cost !== undefined) {
		const cost: BackupRecord = {};
		copyNumbers(cost, record(source.cost), ["input", "output", "cacheRead", "cacheWrite"]);
		target.cost = cost;
	}
	if (source.thinking !== undefined) {
		const thinking = record(source.thinking);
		const result: BackupRecord = {};
		copyStrings(result, thinking, ["mode", "defaultLevel"]);
		copyFlags(result, thinking, ["requiresEffort", "supportsDisplay"]);
		if (Array.isArray(thinking.efforts)) result.efforts = thinking.efforts.filter(safeString);
		if (thinking.effortMap !== undefined) result.effortMap = copyEffortMap(thinking.effortMap);
		if (typeof result.mode === "string" && Array.isArray(result.efforts) && result.efforts.length) target.thinking = result;
	}
	if (source.thinkingLevelMap !== undefined) target.thinkingLevelMap = copyEffortMap(source.thinkingLevelMap);
	copyCompat(source, target);
	return target;
}

// Project the same allowlist on export and import. Credentials, headers, and unknown fields never pass through.
function portableProviders(value: unknown): BackupProviders {
	const providers: BackupProviders = Object.create(null);
	for (const [id, entry] of Object.entries(record(value))) {
		if (!/^[a-z\d][a-z\d_.-]*$/i.test(id) || Object.hasOwn(Object.prototype, id)) {
			throw new Error("A provider ID is invalid.");
		}
		const source = record(entry);
		const target: BackupRecord = {};
		copyUrl(target, source);
		copyStrings(target, source, ["api"]);
		copyFlags(target, source, ["authHeader", "disableStrictTools"]);
		if (source.auth === "none") target.auth = "none";
		if (source.models !== undefined) {
			if (!Array.isArray(source.models)) throw new Error("A provider's models must be a list.");
			target.models = source.models.map((model) => copyModel(model, true));
		}
		if (source.modelOverrides !== undefined) {
			const overrides: BackupRecord = Object.create(null);
			for (const [modelId, override] of Object.entries(record(source.modelOverrides))) {
				if (!safeString(modelId) || Object.hasOwn(Object.prototype, modelId)) throw new Error("A model override ID is invalid.");
				overrides[modelId] = copyModel(override, false);
			}
			target.modelOverrides = overrides;
		}
		copyCompat(source, target);
		if (!Object.keys(target).length) throw new Error("A provider has no portable settings.");
		providers[id] = target;
	}
	return providers;
}

function decodeBytes(value: unknown, length?: number): Buffer {
	if (typeof value !== "string") throw new Error("Invalid encrypted backup.");
	const bytes = Buffer.from(value, "base64");
	if (!bytes.length || (length !== undefined && bytes.length !== length) || bytes.toString("base64") !== value) {
		throw new Error("Invalid encrypted backup.");
	}
	return bytes;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new Error("Invalid backup JSON.");
	}
}

export function parseConfigBackup(text: string): Backup {
	if (Buffer.byteLength(text) > MAX_BACKUP_BYTES) throw new Error("Backup exceeds the 8 MiB limit.");
	const envelope = record(parseJson(text));
	if (envelope.format !== FORMAT || envelope.version !== VERSION) throw new Error("Unsupported configuration backup format.");
	if (Object.hasOwn(envelope, "encryption")) {
		if (Object.hasOwn(envelope, "providers")) throw new Error("Invalid encrypted backup.");
		const from = record(envelope.encryption);
		return { encryption: { salt: decodeBytes(from.salt, 16), iv: decodeBytes(from.iv, 12),
			tag: decodeBytes(from.tag, 16), ciphertext: decodeBytes(from.ciphertext) } };
	}
	return { providers: envelope.providers };
}

export function readBackupProviders(backup: Backup, password?: string): BackupProviders {
	if (!("encryption" in backup)) return portableProviders(backup.providers);
	if (!password) throw new Error("A password is required for this backup.");
	const { salt, iv, tag, ciphertext } = backup.encryption;
	const key = scryptSync(password, salt, 32, KDF_OPTIONS);
	let text: string;
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, iv);
		decipher.setAAD(AAD);
		decipher.setAuthTag(tag);
		text = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
	} catch {
		throw new Error("Wrong password or damaged backup. No settings were imported.");
	} finally {
		key.fill(0);
	}
	return portableProviders(parseJson(text));
}

export function createConfigBackup(value: unknown, password?: string): string {
	const providers = portableProviders(value);
	let body: BackupRecord = { providers };
	if (password) {
		const salt = randomBytes(16);
		const iv = randomBytes(12);
		const key = scryptSync(password, salt, 32, KDF_OPTIONS);
		try {
			const cipher = createCipheriv("aes-256-gcm", key, iv);
			cipher.setAAD(AAD);
			const ciphertext = Buffer.concat([cipher.update(JSON.stringify(providers), "utf8"), cipher.final()]);
			body = { encryption: { salt: salt.toString("base64"), iv: iv.toString("base64"),
				tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") } };
		} finally {
			key.fill(0);
		}
	}
	const output = `${JSON.stringify({ format: FORMAT, version: VERSION, ...body }, null, 2)}\n`;
	if (Buffer.byteLength(output) > MAX_BACKUP_BYTES) throw new Error("Backup exceeds the 8 MiB limit.");
	return output;
}
