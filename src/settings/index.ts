import type { EngineSelection } from "../engines/selection";
import type { SkipPattern } from "../text/skipPatterns";
import { isStorableColour } from "../ui/highlightColour";

export interface Settings {
	/**
	 * Which engine produces audio, or "auto" to let the plugin pick by
	 * confirmed quality (docs/adr/0010). "auto" is resolved to a concrete
	 * EngineId in exactly two places, both in main.ts: `activeEngine()`
	 * (sync, cached) and `rankedCandidates()`/`resolveAutomaticChoice()`
	 * (async, authoritative). Nothing outside main.ts and settingsTab.ts
	 * ever sees `"auto"`.
	 */
	engine: EngineSelection;
	/** Voice id, scoped to the engine (`espeak:en-us`, `kokoro:af_heart`). */
	voiceId: string;
	/**
	 * The last voice chosen for each engine, by engine id. `voiceId` is the one
	 * in use; this is what lets switching engines back and forth restore each
	 * engine's own choice instead of losing it.
	 */
	voiceByEngine: Record<string, string>;
	/** Playback rate multiplier. */
	rate: number;
	/** Pitch offset, -50..50. */
	pitch: number;
	/** Sleep timer preset. */
	timerPreset: "off" | "5m" | "10m" | "15m" | "30m" | "60m";

	highlight: {
		enabled: boolean;
		/** Highlight sentence boundaries. */
		sentence: boolean;
		/** Highlight individual words. */
		word: boolean;
		/**
		 * Hex colour for the active word, or "" to follow the theme
		 * (--text-highlight-bg). See docs/adr/0005.
		 */
		color: string;
	};

	/*
	 * Content exclusions. The names follow srs.md R-M13, which mixes polarity:
	 * `skipX` for content read by default, `speakX` for content dropped by
	 * default. See docs/adr/0001 for why the mix is kept rather than
	 * normalised.
	 *
	 * All ten content keys are read by `extractChunks` and have their own
	 * toggle as of NRL-21 (docs/adr/0008). `offlinePreferred` is the one key
	 * still reserved: stored and migrated, but not yet read by anything and so
	 * deliberately without a toggle. A toggle appears when its behaviour does,
	 * never before.
	 */
	/** Skip fenced and indented code blocks. */
	skipCodeBlocks: boolean;
	/** Skip `inline code`. Its own toggle since NRL-21. */
	skipInlineCode: boolean;
	/** Read bare URLs aloud. Link labels are read regardless. */
	speakUrls: boolean;
	skipTags: boolean;
	skipTables: boolean;
	skipHeadings: boolean;
	/** Skip the YAML properties block (docs/adr/0002 decides what one is). */
	skipFrontmatter: boolean;
	/** Read an image's alt text. Its destination is never read. */
	speakImageAlt: boolean;
	/** Read an `![[embed]]` as a label for its local reference, not its target file. */
	speakEmbeds: boolean;
	/**
	 * Regular expressions whose matches in the raw note are not spoken
	 * (docs/adr/0041). An invalid one is stored as typed and ignored on a read,
	 * so a half-typed pattern is neither lost nor fatal.
	 */
	skipPatterns: SkipPattern[];
	/** Prefer voices that need no download. Reserved for voice metadata. */
	offlinePreferred: boolean;

	/** Sentences synthesised ahead of the one being spoken. */
	bufferAhead: number;
	/** Path to the Kokoro model directory, relative to the vault root. */
	kokoroModelPath: string;
	/**
	 * Which backend Kokoro should ask for.
	 *
	 * `auto` takes the GPU when there is a real adapter behind `navigator.gpu`
	 * and the CPU otherwise. The explicit values exist because "the GPU is
	 * present" and "the GPU is faster here" are different questions, and only
	 * the user can settle the second one on their own hardware.
	 */
	kokoroDevice: "auto" | "wasm" | "webgpu";
	/**
	 * Upper bound on CPU threads for Kokoro.
	 *
	 * Only an upper bound: onnxruntime spawns its thread pool from inside our
	 * worker, and some runtimes refuse to nest workers, in which case the
	 * engine falls back to one thread and says so in the settings tab.
	 */
	kokoroThreads: number;
	/**
	 * Which Kokoro weights build to use.
	 *
	 * `auto` means the fast build on desktop and the small one on mobile,
	 * which is where the trade actually differs: a phone cares about 60MB of
	 * download and a memory ceiling, a desktop cares about keeping up with
	 * playback.
	 */
	kokoroWeights: "auto" | "gpu" | "fp16" | "fast" | "small" | "q4" | "uint8";
	/**
	 * Loopback port of Read Me Offline's bridge (NRL-130). The host is fixed
	 * at 127.0.0.1 in the engine and is deliberately not a setting. The
	 * pairing token is NOT here: plugin data is vault-synced, and the token
	 * belongs to one device's bridge, so it lives in that device's local
	 * storage instead (docs/adr/0036).
	 */
	bridgePort: number;
	/**
	 * Loopback port of the user-run Piper server (NRL-148, docs/adr/0040).
	 * Like `bridgePort`, only the port is a setting: the host is fixed at
	 * 127.0.0.1 in the engine, so no setting can send note text off the device.
	 */
	piperPort: number;
}

export const DEFAULT_SETTINGS: Settings = {
	// A deliberate first-run behaviour change (docs/adr/0010), the same shape
	// as speakImageAlt's default flip in NRL-21/ADR 0008: anyone who has
	// genuinely never touched the engine dropdown now gets Automatic instead
	// of a doomed default of unavailable Kokoro on a fresh install.
	engine: "auto",
	voiceId: "kokoro:af_heart",
	// The default voice, filed under its own engine, as normalisation would.
	voiceByEngine: { kokoro: "kokoro:af_heart" },
	rate: 1,
	pitch: 0,
	timerPreset: "off",
	highlight: {
		enabled: true,
		sentence: true,
		word: true,
		// Follow the theme: one fixed hex cannot suit light and dark themes.
		color: "",
	},
	// The first six reproduce what the pre-v1 defaults did, so nobody's reading
	// changes on upgrade. The rest take their srs.md R-M09 defaults. One of
	// those, speakImageAlt, is now read by extraction and so does change what an
	// existing user hears: that is deliberate, and docs/adr/0008 records why.
	skipCodeBlocks: true,
	skipInlineCode: true,
	speakUrls: false,
	skipTags: true,
	skipTables: true,
	skipHeadings: false,
	skipFrontmatter: true,
	speakImageAlt: true,
	speakEmbeds: false,
	skipPatterns: [],
	offlinePreferred: false,
	bufferAhead: 2,
	// Empty means the default location, `local-tts/kokoro` inside the vault's
	// configuration folder, resolved at runtime by `resolveKokoroModelPath`
	// because that folder is user-configurable (`Vault#configDir`) and is not
	// necessarily `.obsidian`. A non-empty saved path is used as-is, which is
	// what every install that predates this default stored.
	kokoroModelPath: "",
	kokoroDevice: "auto",
	// Four is a deliberate default rather than "all cores": Kokoro stops
	// scaling well before that, and the rest of the machine still has to feel
	// responsive while a note is being read.
	kokoroThreads: 4,
	kokoroWeights: "auto",
	bridgePort: 8787,
	piperPort: 5011,
};

/**
 * Vault path of the Kokoro model directory.
 *
 * Kept outside the plugin folder so a plugin update does not discard the
 * downloaded weights, and inside the configuration folder so 90MB of blobs is
 * hidden from the file tree. `configDir` is `Vault#configDir`, passed in so
 * this stays free of any Obsidian import.
 */
export function resolveKokoroModelPath(saved: string, configDir: string): string {
	return saved.length > 0 ? saved : `${configDir}/local-tts/kokoro`;
}

const RATE_MIN = 0.5;
const RATE_MAX = 2;

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
	const n = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(min, Math.min(max, n));
}

function bool(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

/**
 * Always a fresh array, so no caller can end up editing the defaults' own.
 * Entries are spread for the reason the whole object is (non-negotiable 10).
 */
function normaliseSkipPatterns(value: unknown): SkipPattern[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((v): v is Record<string, unknown> & { pattern: string } => isRecord(v) && typeof v.pattern === "string")
		.map((v) => ({ ...v, pattern: v.pattern, enabled: bool(v.enabled, true) }));
}

/**
 * Every value `Settings.engine` is allowed to hold.
 *
 * Kept in sync with `EngineId` by hand rather than derived, the same as the
 * kokoroDevice/kokoroWeights checks below: there is no runtime list of
 * `EngineId`'s members to iterate, since it is a type, not a value.
 */
const VALID_ENGINE_SELECTIONS: EngineSelection[] = [
	"auto",
	"kokoro",
	"espeak",
	"speechd",
	"webspeech",
	"readme",
	"piper",
];

/**
 * The per-engine voice map: string values only, plus the voice in use filed
 * under its own engine if the map does not have one yet, so a save from before
 * this key existed does not forget the current choice.
 */
function normaliseVoiceByEngine(raw: unknown, current: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (isRecord(raw)) {
		for (const [engine, voice] of Object.entries(raw)) {
			if (typeof voice === "string" && voice !== "") out[engine] = voice;
		}
	}
	const engine = typeof current === "string" ? /^([^:]+):/.exec(current)?.[1] : undefined;
	if (engine && typeof current === "string" && out[engine] === undefined) out[engine] = current;
	return out;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Merge stored settings over defaults.
 *
 * Obsidian hands back whatever was last written, which may predate a field or
 * come from a hand-edited file, so every known key is validated rather than
 * trusted.
 *
 * Keys this version does not recognise are carried through untouched. The
 * result is what gets saved, so a whitelist rebuild here would erase anything
 * a newer version (or another part of the plugin) stored, on the next rate
 * nudge.
 */
export function normaliseSettings(raw: unknown): Settings {
	const data = (isRecord(raw) ? raw : {}) as Partial<Settings> & Record<string, unknown>;
	const highlight = (isRecord(data.highlight) ? data.highlight : {}) as Partial<
		Settings["highlight"]
	> &
		Record<string, unknown>;

	const voiceId = typeof data.voiceId === "string" ? data.voiceId : DEFAULT_SETTINGS.voiceId;

	return {
		...data,
		// Previously an unvalidated cast that let anything through data.json
		// masquerade as an EngineId. Now validated the same way as
		// kokoroDevice/kokoroWeights below - and a manual pin a user actually
		// saved (e.g. "kokoro") is one of these valid values, so it round-trips
		// unchanged rather than being coerced to "auto" (non-negotiable 10).
		engine: VALID_ENGINE_SELECTIONS.includes(data.engine as EngineSelection)
			? (data.engine as EngineSelection)
			: DEFAULT_SETTINGS.engine,
		voiceId,
		voiceByEngine: normaliseVoiceByEngine(data.voiceByEngine, voiceId),
		rate: clampNumber(data.rate, RATE_MIN, RATE_MAX, DEFAULT_SETTINGS.rate),
		pitch: clampNumber(data.pitch, -50, 50, DEFAULT_SETTINGS.pitch),
		timerPreset:
			data.timerPreset === "off" ||
			data.timerPreset === "5m" ||
			data.timerPreset === "10m" ||
			data.timerPreset === "15m" ||
			data.timerPreset === "30m" ||
			data.timerPreset === "60m"
				? data.timerPreset
				: DEFAULT_SETTINGS.timerPreset,
		highlight: {
			...highlight,
			enabled: bool(highlight.enabled, DEFAULT_SETTINGS.highlight.enabled),
			sentence: bool(highlight.sentence, DEFAULT_SETTINGS.highlight.sentence),
			word: bool(highlight.word, DEFAULT_SETTINGS.highlight.word),
			color: isStorableColour(highlight.color) ? highlight.color : DEFAULT_SETTINGS.highlight.color,
		},
		skipCodeBlocks: bool(data.skipCodeBlocks, DEFAULT_SETTINGS.skipCodeBlocks),
		skipInlineCode: bool(data.skipInlineCode, DEFAULT_SETTINGS.skipInlineCode),
		speakUrls: bool(data.speakUrls, DEFAULT_SETTINGS.speakUrls),
		skipTags: bool(data.skipTags, DEFAULT_SETTINGS.skipTags),
		skipTables: bool(data.skipTables, DEFAULT_SETTINGS.skipTables),
		skipHeadings: bool(data.skipHeadings, DEFAULT_SETTINGS.skipHeadings),
		skipFrontmatter: bool(data.skipFrontmatter, DEFAULT_SETTINGS.skipFrontmatter),
		speakImageAlt: bool(data.speakImageAlt, DEFAULT_SETTINGS.speakImageAlt),
		speakEmbeds: bool(data.speakEmbeds, DEFAULT_SETTINGS.speakEmbeds),
		skipPatterns: normaliseSkipPatterns(data.skipPatterns),
		offlinePreferred: bool(data.offlinePreferred, DEFAULT_SETTINGS.offlinePreferred),
		bufferAhead: Math.round(
			clampNumber(data.bufferAhead, 0, 8, DEFAULT_SETTINGS.bufferAhead),
		),
		kokoroModelPath:
			typeof data.kokoroModelPath === "string" && data.kokoroModelPath.length > 0
				? data.kokoroModelPath
				: DEFAULT_SETTINGS.kokoroModelPath,
		kokoroDevice:
			data.kokoroDevice === "wasm" || data.kokoroDevice === "webgpu"
				? data.kokoroDevice
				: DEFAULT_SETTINGS.kokoroDevice,
		// No upper bound: how many threads make sense is a question about the
		// machine, not the file, and a high-core-count CPU is a legitimate reason
		// to ask for many. The Kokoro worker takes the smaller of this and the
		// cores it actually sees.
		kokoroThreads: Math.round(
			clampNumber(data.kokoroThreads, 1, Number.MAX_SAFE_INTEGER, DEFAULT_SETTINGS.kokoroThreads),
		),
		kokoroWeights:
			data.kokoroWeights === "fast" ||
			data.kokoroWeights === "small" ||
			data.kokoroWeights === "gpu" ||
			data.kokoroWeights === "fp16" ||
			data.kokoroWeights === "q4" ||
			data.kokoroWeights === "uint8"
				? data.kokoroWeights
				: DEFAULT_SETTINGS.kokoroWeights,
		bridgePort: Math.round(clampNumber(data.bridgePort, 1, 65535, DEFAULT_SETTINGS.bridgePort)),
		piperPort: Math.round(clampNumber(data.piperPort, 1, 65535, DEFAULT_SETTINGS.piperPort)),
	};
}
