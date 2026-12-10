export const THINKING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const THINKING_MODES = ["effort", "budget", "google-level", "anthropic-adaptive", "anthropic-budget-effort"] as const;
export type ThinkingLevel = (typeof THINKING_EFFORTS)[number];
export type ReasoningCeiling = "off" | ThinkingLevel;
export const REASONING_LEVELS: ReasoningCeiling[] = ["off", ...THINKING_EFFORTS];

type ReasoningEntry = {
	reasoning?: unknown;
	thinking?: unknown;
	thinkingLevelMap?: unknown;
	compat?: unknown;
	api?: unknown;
	[key: string]: unknown;
};

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function entry(value: unknown): ReasoningEntry | undefined {
	const data = record(value);
	return data ? data as ReasoningEntry : undefined;
}

export function suggestedThinkingMode(api?: string): (typeof THINKING_MODES)[number] {
	if (api?.startsWith("google")) return "google-level";
	if (api?.startsWith("anthropic") || api === "bedrock-converse-stream") return "budget";
	return "effort";
}

// Read the existing limit for the Pi and ceiling editors.
export function readReasoningCeiling(value: unknown): ReasoningCeiling {
	const model = record(value);
	if (!model) return "off";
	const thinking = record(model.thinking);
	if (
		model.reasoning === false ||
		(model.reasoning !== true && !model.thinking) ||
		thinking?.mode === "none" ||
		thinking?.mode === "off" ||
		thinking?.defaultLevel === "off"
	) {
		return "off";
	}

	// 1. Native OMP thinking.efforts metadata: highest recognized effort determines ceiling.
	// Recognizes native max before xhigh when modern metadata has it.
	const efforts = Array.isArray(thinking?.efforts)
		? thinking.efforts
		: Array.isArray(model.thinking)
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
		typeof thinking?.defaultLevel === "string" &&
		(REASONING_LEVELS as readonly string[]).includes(thinking.defaultLevel)
	) {
		return thinking.defaultLevel as ReasoningCeiling;
	}

	// 2. Fall back to legacy thinkingLevelMap.
	// Existing {xhigh: "max"} must still read as ceiling xhigh (provider alias, not native max).
	const map = record(model.thinkingLevelMap);
	let ceiling: ReasoningCeiling = "high";
	if (map) {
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

export function readReasoningProviderString(value: unknown, level: "xhigh" | "max"): string | undefined {
	const model = record(value);
	const compat = record(model?.compat);
	const effortMap = record(compat?.reasoningEffortMap);
	const compatVal = effortMap?.[level];
	if (typeof compatVal === "string" && compatVal.trim()) return compatVal.trim();
	const map = record(model?.thinkingLevelMap);
	const mapVal = map?.[level];
	if (typeof mapVal === "string" && mapVal.trim()) return mapVal.trim();
	return undefined;
}

// Apply a reasoning ceiling to an entry in place, preserving other fields.
// - Native OMP reasoning requires thinking: { mode, efforts: [...] }.
//   thinking.efforts contains every canonical level up to the ceiling (native max is exposed here).
// - thinkingLevelMap is preserved for pi / backwards compatibility.
//   Legacy {xhigh: "max"} remains ceiling xhigh with wire override "max".
// - compat.reasoningEffortMap is populated only for non-default wire values, preserving unrelated compat fields.
// - off cleans up reasoning, thinking, thinkingLevelMap, and xhigh/max entries in compat.reasoningEffortMap.
export function applyReasoning(value: unknown, ceiling: ReasoningCeiling, providerStringOverride?: string, api?: string) {
	const target = entry(value);
	if (!target) return;
	const override = providerStringOverride?.trim();
	const compat = record(target.compat);
	const effortMap = record(compat?.reasoningEffortMap);
	const existingThinking = record(target.thinking);

	if (ceiling === "off") {
		delete target.reasoning;
		if (existingThinking) {
			delete existingThinking.mode;
			delete existingThinking.efforts;
			delete existingThinking.requiresEffort;
			delete existingThinking.defaultLevel;
			if (Object.keys(existingThinking).length === 0) {
				delete target.thinking;
			}
		} else {
			delete target.thinking;
		}
		const map = record(target.thinkingLevelMap);
		if (map) {
			for (const level of REASONING_LEVELS) {
				delete map[level];
			}
			if (Object.keys(map).length === 0) {
				delete target.thinkingLevelMap;
			}
		} else {
			delete target.thinkingLevelMap;
		}
		if (effortMap) {
			delete effortMap.xhigh;
			delete effortMap.max;
			if (Object.keys(effortMap).length === 0) {
				delete compat?.reasoningEffortMap;
			}
			if (compat && Object.keys(compat).length === 0) {
				delete target.compat;
			}
		}
		return;
	}

	target.reasoning = true;

	// OMP-native metadata: mode depends on provider API (openai-completions => effort, anthropic-messages => anthropic-adaptive).
	// Preserves unrelated thinking metadata (e.g. effortMap, effortBudgets, effortRouting).
	const canonicalEfforts = REASONING_LEVELS.filter((level): level is Exclude<ReasoningCeiling, "off"> => level !== "off");
	const ceilingIndex = canonicalEfforts.indexOf(ceiling as Exclude<ReasoningCeiling, "off">);
	const resolvedApi = typeof target.api === "string" ? target.api : api;
	const mode = typeof existingThinking?.mode === "string"
		? existingThinking.mode
		: resolvedApi === "anthropic-messages" ? "anthropic-adaptive" : suggestedThinkingMode(resolvedApi);
	target.thinking = {
		...(existingThinking ?? {}),
		mode,
		efforts: canonicalEfforts.slice(0, ceilingIndex + 1),
		defaultLevel: ceiling,
	};
	delete (target.thinking as Record<string, unknown>).requiresEffort;

	// Legacy thinkingLevelMap for pi / backcompat
	// Preserve unrelated custom keys in thinkingLevelMap if any exist
	const existingMap = record(target.thinkingLevelMap);
	const map: Record<string, string | null> = {};
	if (existingMap) {
		for (const [key, value] of Object.entries(existingMap)) {
			if (typeof value === "string" || value === null) map[key] = value;
		}
	}
	for (const level of REASONING_LEVELS) {
		delete map[level];
	}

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
	if (Object.keys(map).length > 0) target.thinkingLevelMap = map;
	else delete target.thinkingLevelMap;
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
		const activeCompat = compat ?? (target.compat = {});
		const activeEffortMap = record(activeCompat.reasoningEffortMap) ?? {};
		activeCompat.reasoningEffortMap = activeEffortMap;
		activeEffortMap[nonDefaultOverride.level] = nonDefaultOverride.value;
	} else if (effortMap) {
		if (Object.keys(effortMap).length === 0) {
			delete compat?.reasoningEffortMap;
		}
		if (compat && Object.keys(compat).length === 0) {
			delete target.compat;
		}
	}
}
