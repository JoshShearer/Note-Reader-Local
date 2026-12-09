/**
 * Runs the real Player against a real engine, with a stubbed DOM.
 *
 * The player is where the three engine behaviours converge, so it is the part
 * most worth proving: audio is actually played, words are actually emitted in
 * order, and the timeline is honoured.
 *
 * A fake Audio element stands in for the browser. It cannot make sound, but it
 * can be stepped through time, which is exactly what the rAF loop reads.
 */

import { Player } from "../src/audio/player.ts";
import { extractChunks } from "../src/text/extract.ts";
import { platformSegmenters } from "../src/text/segment.ts";
import { allocateWordTimings } from "../src/audio/words.ts";
import { pcmToWav } from "../src/audio/wav.ts";
import type { SpeechChunk, SpeechEngine, SynthRequest, SynthResult } from "../src/audio/types.ts";
import { normaliseSettings } from "../src/settings/index.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = ""): void {
	if (cond) console.log(`  ok   ${name}`);
	else {
		failures += 1;
		console.log(`  FAIL ${name} ${detail}`);
	}
}

// --- Fake DOM ---------------------------------------------------------------

/** Stand-in for HTMLAudioElement that we can advance by hand. */
class FakeAudio {
	src = "";
	playbackRate = 1;
	currentTime = 0;
	paused = true;
	playCalls = 0;
	pauseCalls = 0;
	private listeners = new Map<string, Array<() => void>>();

	addEventListener(type: string, fn: () => void): void {
		const set = this.listeners.get(type) ?? [];
		set.push(fn);
		this.listeners.set(type, set);
	}
	removeEventListener(type: string, fn: () => void): void {
		this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
	}
	private fire(type: string): void {
		for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
	}

	/** Test hook: make the next play() reject, the way a real element does. */
	failNextPlay = false;

	play(): Promise<void> {
		this.playCalls += 1;
		if (this.failNextPlay) {
			this.failNextPlay = false;
			return Promise.reject(new Error("no supported source"));
		}
		this.paused = false;
		return Promise.resolve();
	}
	pause(): void {
		this.pauseCalls += 1;
		this.paused = true;
	}
	removeAttribute(): void {
		this.src = "";
	}

	/** Test hook: run the clock forward and fire `ended` at the end. */
	advance(to: number, endAt?: number): void {
		const from = this.currentTime;
		const steps = 20;
		for (let i = 1; i <= steps; i++) {
			this.currentTime = from + ((to - from) * i) / steps;
			frameCallbacks.forEach((cb) => cb());
		}
		if (endAt !== undefined && to >= endAt) this.fire("ended");
	}
}

let fakeAudio!: FakeAudio;
let frameCallbacks: Array<() => void> = [];
let objectUrls = 0;
let revokedUrls = 0;

(globalThis as Record<string, unknown>).Audio = class {
	constructor() {
		fakeAudio = new FakeAudio();
		return fakeAudio as unknown as object;
	}
} as unknown as typeof Audio;
(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void): number => {
	frameCallbacks.push(cb);
	return frameCallbacks.length;
};
(globalThis as Record<string, unknown>).cancelAnimationFrame = (): void => {
	frameCallbacks = [];
};
(globalThis as Record<string, unknown>).Blob = class {
	constructor(public parts: unknown[]) {}
};
(globalThis as Record<string, unknown>).URL = {
	createObjectURL: (): string => `blob:${++objectUrls}`,
	revokeObjectURL: (): void => {
		revokedUrls += 1;
	},
};
(globalThis as Record<string, unknown>).DOMException = class extends Error {
	constructor(message: string, name: string) {
		super(message);
		this.name = name;
	}
};

// --- Fake engine ------------------------------------------------------------

/** Produces a real WAV and a real word timeline, sized per chunk. */
function makeEngine(opts: { durationPerChunk?: number; failOn?: number } = {}): {
	engine: SpeechEngine;
	calls: string[];
} {
	const calls: string[] = [];
	let n = 0;

	const engine: SpeechEngine = {
		id: "espeak",
		label: "fake",
		capabilities: {
			voices: false,
			timing: "measured",
			rate: true,
			pitch: true,
			desktopOnly: true,
			// espeak-shaped: a buffer engine, so the player can pause it.
			pause: true,
			resume: true,
			sentenceBoundary: false,
			offlineStatus: true,
			ownsPlayback: false,
		},
		async isAvailable() {
			return { available: true };
		},
		async listVoices() {
			return [];
		},
		async selectVoice() {},
		async synthesize(req: SynthRequest): Promise<SynthResult> {
			const index = n++;
			calls.push(req.chunk.text);
			if (opts.failOn === index) throw new Error("engine exploded");
			const duration = opts.durationPerChunk ?? 1000;
			return {
				kind: "buffer",
				audio: pcmToWav(new Int16Array(2400 * (duration / 1000)).buffer, 24000),
				sampleRate: 24000,
				durationMs: duration,
				words: allocateWordTimings(req.chunk, duration, req.rate),
			};
		},
		async dispose() {},
	};
	return { engine, calls };
}

/**
 * Long enough to actually split into several chunks. Three short sentences get
 * merged back into one chunk, which would make the queue tests vacuous.
 */
const SRC = Array.from(
	{ length: 5 },
	(_, i) => `This is sentence number ${i} and it goes on for a little while to be sure.`,
).join(" ");

function chunksOf(src: string): SpeechChunk[] {
	return extractChunks(src, {
		stripTags: true,
		speakUrls: false,
		skipCodeBlocks: true,
		skipInlineCode: true,
		skipTables: true,
		skipHeadings: false,
		skipFrontmatter: true,
		speakImageAlt: true,
		speakEmbeds: false,
		skipPatterns: [],
		locale: "en",
	});
}

// --- Tests ------------------------------------------------------------------

console.log("player exposes the file it is reading and the chunks it holds (NRL-50)");
{
	const { engine } = makeEngine();
	const player = new Player({ bufferAhead: 1 });
	const chunks = extractChunks(
		SRC,
		{
			stripTags: true,
			speakUrls: false,
			skipCodeBlocks: true,
			skipInlineCode: true,
			skipTables: true,
			skipHeadings: false,
			skipFrontmatter: true,
			speakImageAlt: true,
			speakEmbeds: false,
			skipPatterns: [],
			locale: "en",
		},
		platformSegmenters,
		"Notes/a.md",
	);
	check("NRL-50 the fixture really produced several chunks", chunks.length > 2, String(chunks.length));

	// Before play() there is no file, and that has to be an empty path rather
	// than a throw: a position save can race the first play().
	check("NRL-50 no file before play()", player.getFilePath() === "");
	check("NRL-50 no chunk before play()", player.getChunk(0) === undefined);

	const playing = player.play(engine, chunks, 1, 0);

	check("NRL-50 the player reports the file it was given", player.getFilePath() === "Notes/a.md", player.getFilePath());
	check("NRL-50 chunk 0 is the first chunk", player.getChunk(0)?.text === chunks[0]?.text);
	check("NRL-50 a middle chunk is reachable by index", player.getChunk(2)?.text === chunks[2]?.text);
	check("NRL-50 an out-of-range index is undefined, not a throw", player.getChunk(chunks.length + 10) === undefined);

	for (let i = 0; i < chunks.length; i++) {
		await tick();
		fakeAudio.advance(fakeAudio.currentTime + 1.2, 1.0);
		await tick();
	}
	await playing;

	/*
	 * stop() must not drop the queue: these accessors are what main.ts's
	 * savePosition reads, so they keep answering for the last reading handed to
	 * the player.
	 *
	 * Deliberate, but not forced. The trailing save this comment used to claim
	 * does not happen: main.ts's position gate is leading-edge, so every save
	 * rides a progress event, and stop() emits none. Clearing chunks would not
	 * lose a position today.
	 */
	player.stop();
	check("NRL-50 stop() keeps the file", player.getFilePath() === "Notes/a.md", player.getFilePath());
	check("NRL-50 stop() keeps the chunks", player.getChunk(0)?.text === chunks[0]?.text);

	// A second read replaces the file, so a stale path cannot outlive its note.
	const otherChunks = extractChunks(
		SRC,
		{
			stripTags: true,
			speakUrls: false,
			skipCodeBlocks: true,
			skipInlineCode: true,
			skipTables: true,
			skipHeadings: false,
			skipFrontmatter: true,
			speakImageAlt: true,
			speakEmbeds: false,
			skipPatterns: [],
			locale: "en",
		},
		platformSegmenters,
		"Notes/b.md",
	);
	const playingB = player.play(engine, otherChunks, 1, 0);
	check("NRL-50 a new read replaces the file", player.getFilePath() === "Notes/b.md", player.getFilePath());
	for (let i = 0; i < otherChunks.length; i++) {
		await tick();
		fakeAudio.advance(fakeAudio.currentTime + 1.2, 1.0);
		await tick();
	}
	await playingB;
	player.dispose();
}

console.log("stop() is synchronous and leaves the queue readable (NRL-51)");
{
	/*
	 * The two facts the vault rename and delete handlers in main.ts are built on,
	 * and neither can be exercised through main.ts because obsidian has no
	 * runtime. Both are properties of Player alone, so they are pinned here
	 * rather than left as a claim in a comment.
	 *
	 * (1) stop() sets state to "idle" with no await on the way, so main.ts's
	 *     state subscription has already run PositionThrottle.flush() by the
	 *     time stopReading() returns. The handlers depend on that order: they
	 *     stop first, so the stop's own savePosition has written the final
	 *     position under the OLD path, and the re-key that follows moves that
	 *     exact value. If stop() ever became async, the re-key would run first
	 *     and the stop's save would recreate the old key a moment later.
	 * (2) getFilePath() still answers after stop(). That is why the handlers
	 *     compare against oldPath: the queue is not retargeted on a rename, so
	 *     the accessor keeps reporting the pre-rename name, and a handler
	 *     comparing newPath === getFilePath() could never fire.
	 */
	const { engine } = makeEngine();
	const player = new Player({ bufferAhead: 1 });
	const chunks = extractChunks(
		SRC,
		{
			stripTags: true,
			speakUrls: false,
			skipCodeBlocks: true,
			skipInlineCode: true,
			skipTables: true,
			skipHeadings: false,
			skipFrontmatter: true,
			speakImageAlt: true,
			speakEmbeds: false,
			skipPatterns: [],
			locale: "en",
		},
		platformSegmenters,
		"Notes/a.md",
	);

	const states: string[] = [];
	player.on("state", (s) => states.push(s));
	const playing = player.play(engine, chunks, 1, 1);
	await tick();
	check("NRL-51 the read is under way before the stop", player.getState() === "playing", player.getState());
	check("NRL-51 the queue reports its file while reading", player.getFilePath() === "Notes/a.md", player.getFilePath());

	states.length = 0;
	player.stop();
	// Read before any await: if the emit were deferred, this array would be empty.
	check("NRL-51 stop() emits state idle with no await in between", states.join(",") === "idle", JSON.stringify(states));
	check("NRL-51 getState() answers idle the moment stop() returns", player.getState() === "idle", player.getState());
	check(
		"NRL-51 the queue still reports its file after stop(), so a rename must be matched on oldPath",
		player.getFilePath() === "Notes/a.md",
		player.getFilePath(),
	);
	check(
		"NRL-51 the chunk a pending position refers to is still there after stop()",
		player.getChunk(0)?.filePath === "Notes/a.md",
		String(player.getChunk(0)?.filePath),
	);

	player.dispose();
	await playing.catch(() => undefined);
}

/*
 * A note with a real gap in it: extraction drops the fenced code block, so
 * offsets 68..257 belong to no chunk. The next valid position for an offset in
 * that range is the chunk after the gap, which is what `sourceEnd >` finds and
 * what a `sourceStart <= off < sourceEnd` test cannot.
 */
const GAP_SRC = [
	"The first sentence runs long enough that no merge will fold it away.",
	"The second sentence runs long enough that no merge will fold it either.",
	"",
	"```js",
	"const dropped = 1;",
	"const alsoDropped = 2;",
	"```",
	"",
	"The third sentence sits after the dropped code block entirely.",
	"The fourth sentence closes the note and is long enough to stand.",
].join("\n");

console.log("an out-of-range stored offset resolves to the nearest valid chunk (NRL-51)");
{
	// Measured with this file's own chunksOf, not assumed: SRC gives 5 chunks
	// with sourceEnd [.., 359], so chunks.length - 1 is 4 and a fix landing on 0
	// is caught rather than coinciding with it.
	const { engine } = makeEngine();

	const outOfRange = new Player({ bufferAhead: 1 });
	const chunks = chunksOf(SRC);
	check("NRL-51 the out-of-range fixture has several chunks", chunks.length > 2, String(chunks.length));
	const playing = outOfRange.play(engine, chunks, 1, 1, 999999);
	check(
		"NRL-51 an offset far past the end lands on the LAST chunk, not the first",
		outOfRange.getIndex() === chunks.length - 1,
		`index ${outOfRange.getIndex()} of ${chunks.length}`,
	);
	outOfRange.stop();
	await playing.catch(() => undefined);
	outOfRange.dispose();

	// Just past the end is the same case, and it is the one a real shortened
	// note produces: a stored offset at sourceEnd, not at 999999.
	const justPast = new Player({ bufferAhead: 1 });
	const last = chunks[chunks.length - 1]!;
	const playingPast = justPast.play(engine, chunks, 1, 1, last.sourceEnd);
	check(
		"NRL-51 an offset exactly at the final sourceEnd lands on the LAST chunk",
		justPast.getIndex() === chunks.length - 1,
		`index ${justPast.getIndex()} of ${chunks.length}`,
	);
	justPast.stop();
	await playingPast.catch(() => undefined);
	justPast.dispose();

	// A valid offset must not move. This one passes against the unfixed code
	// too, and is here as the guard against the fix over-reaching, not as a
	// fail-first: a fallback that fired on every resolve would send a mid-note
	// offset to the end of the note.
	const valid = new Player({ bufferAhead: 1 });
	const target = chunks[2]!.sourceStart + 5;
	const playingValid = valid.play(engine, chunks, 1, 1, target);
	check(
		// Passes before and after: a guard against the fix over-reaching, not a
		// fail-first. A fallback that fired on every resolve would put a
		// mid-note offset at the end of the note.
		"NRL-51 a valid offset lands on the chunk that contains it, unchanged",
		valid.getIndex() === 2,
		`index ${valid.getIndex()} for offset ${target}`,
	);
	valid.stop();
	await playingValid.catch(() => undefined);
	valid.dispose();

	// A gap offset. Player already resolved this correctly before NRL-51; what
	// failed was main.ts, whose find() rewrote a gap offset to -1 and so asked
	// for the top of the note. Pinned here because it is the half of that fix
	// that lets main.ts's pre-filter go: if the search ever changes to
	// `sourceStart <=`, this fails.
	const gap = new Player({ bufferAhead: 1 });
	const gapChunks = chunksOf(GAP_SRC);
	check("NRL-51 the gap fixture has a gap", gapChunks.length === 4, String(gapChunks.length));
	check(
		"NRL-51 offset 162 belongs to no chunk",
		!gapChunks.some((c) => c.sourceStart <= 162 && c.sourceEnd > 162),
	);
	const playingGap = gap.play(engine, gapChunks, 1, 1, 162);
	check(
		"NRL-51 a gap offset resolves forward to the chunk after the gap",
		gap.getIndex() === 2,
		`index ${gap.getIndex()}`,
	);
	gap.stop();
	await playingGap.catch(() => undefined);
	gap.dispose();
}

console.log("the empty-document path is untouched by the out-of-range fallback (NRL-51)");
{
	/*
	 * Passes before AND after the fix, by design, and that is the point of it.
	 * `chunks.length - 1` evaluates to -1 for an empty queue, so this is the
	 * guard on the guard: it fails if anyone hoists the `chunks.length === 0`
	 * return above the start computation, or applies the fallback to this.index
	 * directly. Both make getIndex() answer -1 on a player holding nothing.
	 */
	const { engine } = makeEngine();
	const player = new Player({ bufferAhead: 1 });
	const states: string[] = [];
	player.on("state", (s) => states.push(s));
	const progress: number[] = [];
	player.on("progress", (p) => progress.push(p.chunkIndex));

	await player.play(engine, [], 1, 1, 999999);

	check("NRL-51 empty queue plus an out-of-range offset does not throw", true);
	check("NRL-51 empty queue reaches finished", player.getState() === "finished", player.getState());
	check(
		"NRL-51 empty queue leaves getIndex() at its initialiser, not -1",
		player.getIndex() === 0,
		String(player.getIndex()),
	);
	check(
		"NRL-51 empty queue never emits a negative chunkIndex (main.ts would swallow it)",
		progress.every((i) => i >= 0),
		JSON.stringify(progress),
	);
	check("NRL-51 empty queue emits no progress at all", progress.length === 0, JSON.stringify(progress));
	player.dispose();
}

console.log("player walks the queue and highlights in order");
{
	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 1 });
	const chunks = chunksOf(SRC);

	const words: Array<{ text: string; sourceStart: number }> = [];
	player.on("word", (p) => {
		if (p) words.push({ text: SRC.slice(p.timing.sourceStart, p.timing.sourceEnd), sourceStart: p.timing.sourceStart });
	});

	const states: string[] = [];
	player.on("state", (s) => states.push(s));
	let finished = false;
	player.on("finished", () => (finished = true));

	const playing = player.play(engine, chunks, 1, 0);

	// Each chunk: play, advance the clock to the end, let `ended` fire.
	for (let i = 0; i < chunks.length; i++) {
		await tick();
		const at = fakeAudio.currentTime;
		fakeAudio.advance(at + 1.2, 1.0);
		await tick();
	}

	await playing;

	check("all chunks spoken", calls.length === chunks.length, `${calls.length}/${chunks.length}`);
	check("reported finished", finished);
	check("reached finished state", states.at(-1) === "finished", `got ${states.at(-1)}`);
	check("words were emitted", words.length > 0, `got ${words.length}`);

	// Offsets must be non-decreasing and land on real words of the source.
	const offsets = words.map((w) => w.sourceStart);
	check(
		"word offsets never go backwards",
		offsets.every((o, i) => i === 0 || o >= offsets[i - 1]!),
	);
	// A real word, as opposed to landing mid-word or on a stray space. Digits
	// and trailing punctuation are legitimate word content here.
	const allReal = words.every((w) => /^[A-Za-z0-9][A-Za-z0-9.'’-]*[A-Za-z0-9.,!?;:]$|^[A-Za-z0-9]$/.test(w.text));
	check("every highlight landed on a real word", allReal, JSON.stringify(words.filter((w) => !/^[A-Za-z0-9]/.test(w.text)).slice(0, 4)));
	check(
		"highlights match the source text",
		words.every((w) => w.text === SRC.slice(w.sourceStart, w.sourceStart + w.text.length)),
	);
	check("object URLs were revoked", revokedUrls > 0, `revoked ${revokedUrls}`);
}

console.log("pause and resume move the audio element");
{
	const { engine } = makeEngine();
	const player = new Player({ bufferAhead: 0 });
	const chunks = chunksOf(SRC);
	const playing = player.play(engine, chunks, 1, 0);
	await tick();

	player.pause();
	check("pause called on the element", fakeAudio.pauseCalls > 0);
	check("state is paused", player.getState() === "paused", `got ${player.getState()}`);

	player.resume();
	await tick();
	check("play called again", fakeAudio.playCalls >= 2, `playCalls=${fakeAudio.playCalls}`);
	check("state is playing", player.getState() === "playing", `got ${player.getState()}`);

	player.stop();
	await playing.catch(() => undefined);
	check("stop returns to idle", player.getState() === "idle");
}

console.log("rate is applied to audio and to the timeline");
{
	const { engine } = makeEngine();
	const player = new Player({ bufferAhead: 0 });
	// play() only settles when the queue drains, and nothing advances the fake
	// clock here, so this is deliberately not awaited.
	const playing = player.play(engine, chunksOf(SRC), 1.5, 0);
	await tick();
	check("playbackRate set on the element", fakeAudio.playbackRate === 1.5, `got ${fakeAudio.playbackRate}`);
	player.stop();
	await playing.catch(() => undefined);
}

console.log("rate is applied once, not twice");
{
	// An engine that hands back a buffer must render at natural speed: the
	// player is already speeding that audio up, and an engine that also
	// obeyed the rate would multiply the two (1.5x asked for, 2.25x heard).
	const { engine } = makeEngine();
	const seen: number[] = [];
	const spy: SpeechEngine = {
		...engine,
		async synthesize(req: SynthRequest) {
			seen.push(req.rate);
			return await engine.synthesize(req, new AbortController().signal);
		},
	};

	const player = new Player({ bufferAhead: 0 });
	const playing = player.play(spy, chunksOf(SRC), 1.5, 0);
	await tick();
	check("buffer engine asked to render at natural speed", seen[0] === 1, `got ${seen[0]}`);
	check("player still plays it faster", fakeAudio.playbackRate === 1.5, `got ${fakeAudio.playbackRate}`);
	player.stop();
	await playing.catch(() => undefined);

	// An engine that makes the sound itself is the opposite case: nothing
	// downstream can change its speed, so it has to be told.
	const owning: SpeechEngine = {
		...spy,
		capabilities: { ...engine.capabilities, ownsPlayback: true },
	};
	seen.length = 0;
	const player2 = new Player({ bufferAhead: 0 });
	const playing2 = player2.play(owning, chunksOf(SRC), 1.5, 0);
	await tick();
	check("engine that owns playback is given the rate", seen[0] === 1.5, `got ${seen[0]}`);
	player2.stop();
	await playing2.catch(() => undefined);
}

console.log("an engine failure surfaces and stops playback");
{
	// Chunk 0 synthesises fine, chunk 1 blows up. The first chunk has to be
	// played through for the run loop to reach the failure.
	const { engine } = makeEngine({ failOn: 1 });
	const player = new Player({ bufferAhead: 0 });
	const errors: string[] = [];
	player.on("error", (e) => errors.push(e.message));
	let finished = false;
	player.on("finished", () => (finished = true));

	const playing = player.play(engine, chunksOf(SRC), 1, 0);
	await tick();
	fakeAudio.advance(fakeAudio.currentTime + 1.2, 1.0);
	await playing;

	check("error was reported", errors.length > 0, JSON.stringify(errors));
	check("error names the cause", errors[0]?.includes("exploded") === true, errors[0] ?? "none");
	check("did not claim success", !finished);
	check("returned to idle", player.getState() === "idle", `got ${player.getState()}`);
}

console.log("stop() mid-playback aborts cleanly");
{
	const { engine } = makeEngine();
	const player = new Player({ bufferAhead: 0 });
	const playing = player.play(engine, chunksOf(SRC), 1, 0);
	await tick();
	player.stop();
	await playing.catch(() => undefined);
	check("no error emitted on user stop", true);
	check("state idle", player.getState() === "idle");
}

console.log("prefetch synthesises ahead of the current chunk");
{
	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 3 });
	const playing = player.play(engine, chunksOf(SRC), 1, 0);
	await tick();
	check("prefetched beyond the first chunk", calls.length >= 2, `got ${calls.length} after first tick`);
	check(
		"did not prefetch the whole document",
		calls.length <= chunksOf(SRC).length,
		`got ${calls.length} of ${chunksOf(SRC).length}`,
	);
	player.stop();
	await playing.catch(() => undefined);
}

console.log("buffer engine prefetches exactly bufferAhead + 1 chunks");
{
	// Pins the look-ahead that the ownsPlayback gate must leave alone.
	const { engine, calls } = makeEngine();
	const chunks = chunksOf(SRC);
	check("fixture has enough chunks", chunks.length >= 5, `got ${chunks.length}`);
	const player = new Player({ bufferAhead: 2 });
	const playing = player.play(engine, chunks, 1, 0);
	await tick();
	check("current chunk plus two ahead", calls.length === 3, `got ${calls.length}`);
	player.stop();
	await playing.catch(() => undefined);
}

console.log("an engine that owns playback is never prefetched");
{
	// On speechd and webspeech synthesize() is the act of speaking, so a
	// prefetch is a second voice talking over the first (or, on speechd, a
	// client queued in race order). One in flight at a time, in order.
	const { engine } = makeEngine();
	let inFlight = 0;
	let peak = 0;
	const order: number[] = [];
	const chunks: SpeechChunk[] = Array.from({ length: 10 }, (_, i) => {
		const text = `Sentence ${i}.`;
		return {
			id: `chunk-${i}`,
			sequence: i,
			blockType: "paragraph" as const,
			filePath: "test.md",
			text,
			sourceIndex: Array.from(text, (_, k) => i * 100 + k),
			sourceStart: i * 100,
			sourceEnd: i * 100 + text.length,
		};
	});
	const owning: SpeechEngine = {
		...engine,
		capabilities: { ...engine.capabilities, ownsPlayback: true },
		async synthesize(req: SynthRequest): Promise<SynthResult> {
			order.push(req.chunk.sourceStart / 100);
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			await new Promise((r) => setTimeout(r, 20));
			inFlight -= 1;
			return { kind: "streamed", estimatedMs: 0, words: null };
		},
	};

	const player = new Player({ bufferAhead: 2 });
	let finished = false;
	player.on("finished", () => (finished = true));
	await player.play(owning, chunks, 1, 0);

	check("finished the queue", finished);
	check("at most one synthesize in flight", peak === 1, `peak ${peak}`);
	check("every chunk spoken exactly once", order.length === 10, `got ${order.length}`);
	check("spoken in chunk order", order.every((n, i) => n === i), order.join(","));
}

// --- Look ahead applies without a reload (NRL-40) ---------------------------
//
// The slider wrote settings.bufferAhead and saved, but the running Player had
// read the value once in its constructor, so look-ahead only changed on the
// next plugin load. These pin the live path. `numbered` and `makeEngine` are
// hoisted function declarations, so using them above their definitions is
// deliberate: these belong beside the other look-ahead tests.

console.log("raising look ahead fills the window on a running player");
{
	// The ticket's own acceptance criterion: construct with 2, set 6, play over
	// ten chunks, expect 7 synthesise calls (the current chunk plus six ahead).
	const { engine, calls } = makeEngine();
	const chunks = numbered(10);
	const player = new Player({ bufferAhead: 2 });
	const playing = player.play(engine, chunks, 1, 0);
	await tick();
	check("starts at the constructor window", calls.length === 3, `got ${calls.length}`);

	player.setBufferAhead(6);
	await tick();
	check("window widened to six ahead without a reload", calls.length === 7, `got ${calls.length}`);
	check("did not run past the end of the queue", calls.length <= chunks.length, `got ${calls.length}`);
	player.stop();
	await playing.catch(() => undefined);
}

console.log("lowering look ahead issues no further prefetch and keeps issued work");
{
	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 6 });
	const playing = player.play(engine, numbered(10), 1, 0);
	await tick();
	check("starts at six ahead", calls.length === 7, `got ${calls.length}`);

	const before = player.getIndex();
	player.setBufferAhead(1);
	await tick();
	// A shrink only stops FUTURE excess prefetch. Synthesis already issued is
	// shared with the session and must not be thrown away or aborted.
	check("no further synthesis issued", calls.length === 7, `got ${calls.length}`);
	check("index untouched by a shrink", player.getIndex() === before, `got ${player.getIndex()}`);
	check("state untouched by a shrink", player.getState() === "playing", `got ${player.getState()}`);
	player.stop();
	await playing.catch(() => undefined);
}

console.log("a raised look ahead still never reaches an engine that owns playback");
{
	// NRL-13's guard. A wider window must not start a second voice on speechd
	// or webspeech, whatever the slider says.
	const { engine } = makeEngine();
	let inFlight = 0;
	let peak = 0;
	let started = 0;
	const owning: SpeechEngine = {
		...engine,
		capabilities: { ...engine.capabilities, ownsPlayback: true },
		async synthesize(): Promise<SynthResult> {
			started += 1;
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			await new Promise((r) => setTimeout(r, 20));
			inFlight -= 1;
			return { kind: "streamed", estimatedMs: 0, words: null };
		},
	};

	const player = new Player({ bufferAhead: 0 });
	const playing = player.play(owning, numbered(10), 1, 0);
	await tick();
	player.setBufferAhead(8);
	await tick();
	check("still one utterance in flight after widening", peak === 1, `peak ${peak}`);
	check("no burst of extra utterances", started <= 2, `started ${started}`);
	await playing;
	check("at most one in flight for the whole queue", peak === 1, `peak ${peak}`);
}

console.log("look ahead set while paused fills on resume");
{
	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 2 });
	const playing = player.play(engine, numbered(10), 1, 0);
	await tick();
	check("playing before pause", player.getState() === "playing", `got ${player.getState()}`);
	check("window is three before pause", calls.length === 3, `got ${calls.length}`);

	player.pause();
	player.setBufferAhead(6);
	await tick();
	check("paused player does not prefetch", calls.length === 3, `got ${calls.length}`);
	check("value was stored while paused", player.getBufferAhead() === 6, `got ${player.getBufferAhead()}`);

	player.resume();
	await tick();
	check("resume fills the widened window", calls.length === 7, `got ${calls.length}`);
	player.stop();
	await playing.catch(() => undefined);
}

console.log("look ahead set while idle applies on the next play");
{
	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 2 });
	check("idle before play", player.getState() === "idle", `got ${player.getState()}`);
	player.setBufferAhead(5);
	check("no synthesis from a setter while idle", calls.length === 0, `got ${calls.length}`);

	const playing = player.play(engine, numbered(10), 1, 0);
	await tick();
	check("next play uses the new window", calls.length === 6, `got ${calls.length}`);
	player.stop();
	await playing.catch(() => undefined);
}

console.log("setBufferAhead normalises to an integer in 0 to 8");
{
	// Same rule normaliseSettings already applies to the stored value: a
	// non-finite input falls back to the default of 2, anything else is
	// clamped then rounded.
	const player = new Player({ bufferAhead: 2 });
	check("constructor value is readable", player.getBufferAhead() === 2, `got ${player.getBufferAhead()}`);

	player.setBufferAhead(-3);
	check("negative clamps to 0", player.getBufferAhead() === 0, `got ${player.getBufferAhead()}`);
	player.setBufferAhead(99);
	check("above the maximum clamps to 8", player.getBufferAhead() === 8, `got ${player.getBufferAhead()}`);
	player.setBufferAhead(3.7);
	check("a fraction rounds", player.getBufferAhead() === 4, `got ${player.getBufferAhead()}`);
	player.setBufferAhead(Number.NaN);
	check("NaN falls back to the default", player.getBufferAhead() === 2, `got ${player.getBufferAhead()}`);
	player.setBufferAhead(Number.POSITIVE_INFINITY);
	check("Infinity falls back to the default", player.getBufferAhead() === 2, `got ${player.getBufferAhead()}`);
	player.setBufferAhead(0);
	check("zero is a real value, not falsy-defaulted", player.getBufferAhead() === 0, `got ${player.getBufferAhead()}`);
}

console.log("a clamped look ahead is the window that is actually used");
{
	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 2 });
	const playing = player.play(engine, numbered(10), 1, 0);
	await tick();
	player.setBufferAhead(-5);
	await tick();
	// Clamped to 0, so nothing new: the current chunk plus the two already
	// prefetched stay, and no fourth is issued.
	check("a negative window issues nothing further", calls.length === 3, `got ${calls.length}`);
	player.stop();
	await playing.catch(() => undefined);
}

console.log("changing look ahead does not touch the rate");
{
	// Non-negotiable 9: the rate is applied exactly once. A look-ahead change
	// must not go anywhere near it.
	const { engine } = makeEngine();
	const player = new Player({ bufferAhead: 2 });
	const rates: number[] = [];
	player.on("rate", (r) => rates.push(r));
	const playing = player.play(engine, numbered(10), 1.5, 0);
	await tick();
	check("rate is 1.5 before", player.getRate() === 1.5, `got ${player.getRate()}`);
	player.setBufferAhead(6);
	await tick();
	check("rate unchanged by setBufferAhead", player.getRate() === 1.5, `got ${player.getRate()}`);
	check("no rate event from setBufferAhead", JSON.stringify(rates) === "[1.5]", JSON.stringify(rates));
	check("audio element rate unchanged", fakeAudio.playbackRate === 1.5, `got ${fakeAudio.playbackRate}`);
	player.stop();
	await playing.catch(() => undefined);
}

console.log("a stop while resuming does not start work on a queue that is gone");
{
	// resume() primes the buffer inside audio.play()'s callback, and a real
	// HTMLAudioElement resolves that promise asynchronously, so Stop can land
	// between the call and the callback. Without a guard the callback starts
	// synthesis for a queue stop() has already cleared and cancelPending()ed,
	// on a signal nothing can abort, because stop() has nulled the controller.
	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 2 });
	const playing = player.play(engine, numbered(10), 1, 0);
	await tick();
	check("playing before pause", player.getState() === "playing", `got ${player.getState()}`);

	player.pause();
	const realPlay = fakeAudio.play.bind(fakeAudio);
	let releasePlay = (): void => {};
	fakeAudio.play = (): Promise<void> =>
		new Promise<void>((resolve) => {
			releasePlay = () => {
				void realPlay();
				resolve();
			};
		});

	player.resume();
	player.stop();
	const atStop = calls.length;
	releasePlay();
	await tick();

	check("no synthesis issued after stop", calls.length === atStop, `issued ${calls.length - atStop}`);
	check("state not resurrected by a late resume", player.getState() === "idle", `got ${player.getState()}`);
	fakeAudio.play = realPlay;
	await playing.catch(() => undefined);
}

console.log("the player's look-ahead rule matches the stored-value rule");
{
	// `normaliseBufferAhead` in player.ts deliberately duplicates
	// `normaliseSettings`'s bufferAhead clause rather than importing it, so the
	// audio layer keeps no dependency on plugin data. The comment there says
	// "if the range moves, it moves in both places"; this is what makes that
	// true instead of hopeful. Without it the two can drift silently and the
	// window in use stops matching the window on disk.
	const player = new Player({ bufferAhead: 2 });
	const inputs = [-100, -1, -0.4, 0, 0.4, 0.5, 1, 2.5, 3.5, 7.6, 8, 8.4, 9, 1000, Number.NaN];
	const drift: string[] = [];
	for (const value of inputs) {
		player.setBufferAhead(value);
		const stored = normaliseSettings({ bufferAhead: value }).bufferAhead;
		if (player.getBufferAhead() !== stored) {
			drift.push(`${value}: player ${player.getBufferAhead()} vs settings ${stored}`);
		}
	}
	check("no input normalises differently", drift.length === 0, drift.join("; "));
}

/** Hand-built chunks, one per index, so the chunk count is exact. */
function numbered(n: number): SpeechChunk[] {
	return Array.from({ length: n }, (_, i) => {
		const text = `Sentence ${i}.`;
		return {
			id: `chunk-${i}`,
			sequence: i,
			blockType: "paragraph" as const,
			filePath: "test.md",
			text,
			sourceIndex: Array.from(text, (_, k) => i * 100 + k),
			sourceStart: i * 100,
			sourceEnd: i * 100 + text.length,
		};
	});
}

/** Buffer engine that counts synthesize() calls per chunk index. */
function makeCountingEngine(): {
	engine: SpeechEngine;
	perIndex: Map<number, number>;
	cancelPendingCalls: () => number;
} {
	const { engine } = makeEngine({ durationPerChunk: 100 });
	const perIndex = new Map<number, number>();
	let cancels = 0;
	const counting: SpeechEngine = {
		...engine,
		async synthesize(req: SynthRequest, signal: AbortSignal): Promise<SynthResult> {
			const i = req.chunk.sourceStart / 100;
			perIndex.set(i, (perIndex.get(i) ?? 0) + 1);
			return await engine.synthesize(req, signal);
		},
		cancelPending() {
			cancels += 1;
		},
	};
	return { engine: counting, perIndex, cancelPendingCalls: () => cancels };
}

/** Play `chunks`, finishing each buffer chunk until progress reaches `target`. */
async function playUntil(
	player: Player,
	engine: SpeechEngine,
	chunks: SpeechChunk[],
	target: number,
	progress: Array<{ chunkIndex: number; total: number }>,
): Promise<{ playing: Promise<void> }> {
	const playing = player.play(engine, chunks, 1, 0);
	await tick();
	while ((progress.at(-1)?.chunkIndex ?? -1) < target) {
		fakeAudio.advance(fakeAudio.currentTime + 0.2, fakeAudio.currentTime);
		await tick();
	}
	// Wrapped: returning the promise itself would make this await the whole queue.
	return { playing };
}

console.log("replayCurrent keeps the queue and the position");
{
	// Replaying sentence 42 of 186 used to replace the queue with the 145
	// chunks from there on and reset the index, so the readout jumped to
	// 1 / 145 and nothing before sentence 42 could be reached again.
	const { engine, perIndex, cancelPendingCalls } = makeCountingEngine();
	const chunks = numbered(186);
	const player = new Player({ bufferAhead: 2 });
	const progress: Array<{ chunkIndex: number; total: number }> = [];
	player.on("progress", (p) => progress.push(p));

	const { playing } = await playUntil(player, engine, chunks, 41, progress);
	check("reached chunk 41 before replay", player.getIndex() === 41, `got ${player.getIndex()}`);
	check("queue is 186 before replay", progress.at(-1)?.total === 186, JSON.stringify(progress.at(-1)));

	const mark = progress.length;
	void player.replayCurrent();
	await tick();
	const after = progress.slice(mark);
	check(
		"progress after replay is still 41 / 186",
		after.length > 0 && after.every((p) => p.chunkIndex === 41 && p.total === 186),
		JSON.stringify(after),
	);
	check("index unchanged by replay", player.getIndex() === 41, `got ${player.getIndex()}`);
	check("replay plays again", player.getState() === "playing", `got ${player.getState()}`);
	check("current chunk reuses its buffer", perIndex.get(41) === 1, `synthesised ${perIndex.get(41)} times`);
	check(
		"prefetched chunks are kept",
		perIndex.get(42) === 1 && perIndex.get(43) === 1,
		`42: ${perIndex.get(42)}, 43: ${perIndex.get(43)}`,
	);
	check("engine queue not cancelled by replay", cancelPendingCalls() === 0, `${cancelPendingCalls()} calls`);

	// The chunk after the replayed one is 42, not 1.
	fakeAudio.advance(fakeAudio.currentTime + 0.2, fakeAudio.currentTime);
	await tick();
	check(
		"playback continues at 42 / 186",
		progress.at(-1)?.chunkIndex === 42 && progress.at(-1)?.total === 186,
		JSON.stringify(progress.at(-1)),
	);

	player.stop();
	await playing.catch(() => undefined);
}

console.log("ten replays leave the same state as one");
{
	const run = async (
		replays: number,
	): Promise<{ index: number; last: string; state: string; synth41: number | undefined }> => {
		const { engine, perIndex } = makeCountingEngine();
		const player = new Player({ bufferAhead: 2 });
		const progress: Array<{ chunkIndex: number; total: number }> = [];
		player.on("progress", (p) => progress.push(p));
		const { playing } = await playUntil(player, engine, numbered(186), 41, progress);
		for (let i = 0; i < replays; i++) {
			void player.replayCurrent();
			await tick();
		}
		const out = {
			index: player.getIndex(),
			last: JSON.stringify(progress.at(-1)),
			state: player.getState(),
			synth41: perIndex.get(41),
		};
		player.stop();
		await playing.catch(() => undefined);
		return out;
	};
	const one = await run(1);
	const ten = await run(10);
	check("one replay leaves index 41 at 41 / 186", one.index === 41 && one.last === '{"chunkIndex":41,"total":186}', JSON.stringify(one));
	check("ten replays match one", JSON.stringify(ten) === JSON.stringify(one), `one ${JSON.stringify(one)} ten ${JSON.stringify(ten)}`);
}

console.log("replay on an engine that owns playback stops the utterance first");
{
	// synthesize() is the speaking on these engines, so the old utterance has
	// to be aborted before the same chunk is spoken again, or two voices talk.
	const { engine } = makeEngine();
	const events: string[] = [];
	const signals: AbortSignal[] = [];
	let inFlight = 0;
	let peak = 0;
	const owning: SpeechEngine = {
		...engine,
		capabilities: { ...engine.capabilities, ownsPlayback: true },
		async synthesize(req: SynthRequest, signal: AbortSignal): Promise<SynthResult> {
			const i = req.chunk.sourceStart / 100;
			const n = signals.push(signal) - 1;
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			events.push(`start ${i}#${n}`);
			await new Promise<void>((resolve, reject) => {
				let done = false;
				const t = setTimeout(() => {
					if (done) return;
					done = true;
					inFlight -= 1;
					resolve();
				}, 60);
				signal.addEventListener(
					"abort",
					() => {
						if (done) return;
						done = true;
						clearTimeout(t);
						inFlight -= 1;
						events.push(`abort ${i}#${n}`);
						reject(new DOMException("Aborted", "AbortError"));
					},
					{ once: true },
				);
			});
			return { kind: "streamed", estimatedMs: 0, words: null };
		},
	};

	const player = new Player({ bufferAhead: 2 });
	const progress: Array<{ chunkIndex: number; total: number }> = [];
	player.on("progress", (p) => progress.push(p));
	const errors: string[] = [];
	player.on("error", (e) => errors.push(e.message));
	const playing = player.play(owning, numbered(5), 1, 0);
	await new Promise((r) => setTimeout(r, 90)); // chunk 0 done, chunk 1 speaking
	check("speaking chunk 1 before replay", player.getIndex() === 1, `got ${player.getIndex()}`);

	void player.replayCurrent();
	await tick();
	const firstAbort = events.indexOf("abort 1#1");
	const restart = events.indexOf("start 1#2");
	check(
		"old utterance aborted before chunk 1 is spoken again",
		firstAbort !== -1 && restart !== -1 && firstAbort < restart,
		events.join(" | "),
	);
	check("never two utterances at once", peak === 1, `peak ${peak}`);
	check("index unchanged by replay", player.getIndex() === 1, `got ${player.getIndex()}`);
	check(
		"progress still 1 / 5",
		progress.at(-1)?.chunkIndex === 1 && progress.at(-1)?.total === 5,
		JSON.stringify(progress.at(-1)),
	);
	check("abort of the old utterance is not an error", errors.length === 0, JSON.stringify(errors));

	player.stop();
	await playing.catch(() => undefined);
	await tick();
	// Chunk 0 finished on its own; what matters is the one speaking at stop().
	check("stop aborts the utterance in flight", signals.at(-1)?.aborted === true && inFlight === 0, `${signals.map((s) => s.aborted).join(",")} inFlight ${inFlight}`);
}

console.log("both abort paths reach the signal an ownsPlayback engine was handed");
{
	// The channel speechd uses to cancel the daemon is the AbortSignal the
	// player already passes to synthesize(), so there is no new interface
	// member to call. That only works if BOTH abort paths abort that signal.
	const { engine } = makeEngine();
	let cancels = 0;
	const owning: SpeechEngine = {
		...engine,
		capabilities: { ...engine.capabilities, ownsPlayback: true },
		async synthesize(_req: SynthRequest, signal: AbortSignal): Promise<SynthResult> {
			await new Promise<void>((resolve) => {
				if (signal.aborted) {
					resolve();
					return;
				}
				const t = setTimeout(resolve, 5000);
				signal.addEventListener(
					"abort",
					() => {
						cancels += 1;
						clearTimeout(t);
						resolve();
					},
					{ once: true },
				);
			});
			return { kind: "streamed", estimatedMs: 0, words: null };
		},
	};

	const player = new Player({ bufferAhead: 2 });
	const playing = player.play(owning, numbered(3), 1, 0);
	await tick();
	void player.replayCurrent();
	await tick();
	check("replay aborts the utterance's own signal exactly once", cancels === 1, `${cancels}`);
	player.stop();
	await playing.catch(() => undefined);
	await tick();
	check("stop aborts the utterance's own signal too", cancels === 2, `${cancels}`);
}

console.log("stop after a replay still aborts prefetches");
{
	const { engine } = makeEngine();
	const signals: AbortSignal[] = [];
	const slow: SpeechEngine = {
		...engine,
		async synthesize(req: SynthRequest, signal: AbortSignal): Promise<SynthResult> {
			signals.push(signal);
			await new Promise((r) => setTimeout(r, 200));
			return await engine.synthesize(req, signal);
		},
	};
	const player = new Player({ bufferAhead: 2 });
	const playing = player.play(slow, numbered(6), 1, 0);
	await tick();
	void player.replayCurrent();
	await tick();
	player.stop();
	await playing.catch(() => undefined);
	check("prefetches were issued", signals.length >= 3, `got ${signals.length}`);
	check("every synthesis signal aborted by stop", signals.every((s) => s.aborted), signals.map((s) => s.aborted).join(","));
	check("state idle after stop", player.getState() === "idle", `got ${player.getState()}`);
}

console.log("replay restarts from pause and does nothing when idle");
{
	const { engine } = makeEngine({ durationPerChunk: 100 });
	const player = new Player({ bufferAhead: 0 });
	const progress: Array<{ chunkIndex: number; total: number }> = [];
	player.on("progress", (p) => progress.push(p));

	await player.replayCurrent();
	check("replay while idle is a no-op", player.getState() === "idle" && progress.length === 0, `${player.getState()} ${progress.length}`);

	const { playing } = await playUntil(player, engine, numbered(4), 2, progress);
	player.pause();
	check("paused", player.getState() === "paused", `got ${player.getState()}`);
	void player.replayCurrent();
	await tick();
	check("replay from pause plays", player.getState() === "playing", `got ${player.getState()}`);
	check("replay from pause keeps 3 / 4", player.getIndex() === 2 && progress.at(-1)?.total === 4, JSON.stringify(progress.at(-1)));

	player.stop();
	await playing.catch(() => undefined);
}

console.log("next() advances to the next chunk and replays");
{
	const { engine, perIndex } = makeCountingEngine();
	const player = new Player({ bufferAhead: 1 });
	const progress: Array<{ chunkIndex: number; total: number }> = [];
	player.on("progress", (p) => progress.push(p));

	const { playing } = await playUntil(player, engine, numbered(5), 2, progress);
	check("reached chunk 2 before next", player.getIndex() === 2, `got ${player.getIndex()}`);
	check("queue is 5 before next", progress.at(-1)?.total === 5, JSON.stringify(progress.at(-1)));

	const mark = progress.length;
	void player.next();
	await tick();
	const after = progress.slice(mark);
	check(
		"progress after next is 3 / 5",
		after.length > 0 && after.every((p) => p.chunkIndex === 3 && p.total === 5),
		JSON.stringify(after),
	);
	check("index advanced to 3", player.getIndex() === 3, `got ${player.getIndex()}`);
	check("next plays again", player.getState() === "playing", `got ${player.getState()}`);
	check("chunk 3 was synthesised", perIndex.get(3) === 1, `synthesised ${perIndex.get(3)} times`);

	player.stop();
	await playing.catch(() => undefined);
}

console.log("next() at the last chunk is a no-op");
{
	const { engine } = makeEngine({ durationPerChunk: 100 });
	const player = new Player({ bufferAhead: 0 });
	const progress: Array<{ chunkIndex: number; total: number }> = [];
	player.on("progress", (p) => progress.push(p));

	const { playing } = await playUntil(player, engine, numbered(3), 2, progress);
	check("reached chunk 2 before next", player.getIndex() === 2, `got ${player.getIndex()}`);

	const mark = progress.length;
	void player.next();
	await tick();
	const after = progress.slice(mark);
	check("no new progress events after next at last chunk", after.length === 0, JSON.stringify(after));
	check("index stays at 2", player.getIndex() === 2, `got ${player.getIndex()}`);
	check("still playing chunk 2", progress.at(-1)?.chunkIndex === 2, JSON.stringify(progress.at(-1)));

	player.stop();
	await playing.catch(() => undefined);
}

console.log("previous() goes back to the previous chunk and replays");
{
	const { engine, perIndex } = makeCountingEngine();
	const player = new Player({ bufferAhead: 1 });
	const progress: Array<{ chunkIndex: number; total: number }> = [];
	player.on("progress", (p) => progress.push(p));

	const { playing } = await playUntil(player, engine, numbered(5), 2, progress);
	check("reached chunk 2 before previous", player.getIndex() === 2, `got ${player.getIndex()}`);
	check("queue is 5 before previous", progress.at(-1)?.total === 5, JSON.stringify(progress.at(-1)));

	const mark = progress.length;
	void player.previous();
	await tick();
	const after = progress.slice(mark);
	check(
		"progress after previous is 1 / 5",
		after.length > 0 && after.every((p) => p.chunkIndex === 1 && p.total === 5),
		JSON.stringify(after),
	);
	check("index went back to 1", player.getIndex() === 1, `got ${player.getIndex()}`);
	check("previous plays again", player.getState() === "playing", `got ${player.getState()}`);
	check("chunk 1 was synthesised", perIndex.get(1) === 1, `synthesised ${perIndex.get(1)} times`);

	player.stop();
	await playing.catch(() => undefined);
}

console.log("previous() at the first chunk is a no-op");
{
	const { engine } = makeEngine({ durationPerChunk: 100 });
	const player = new Player({ bufferAhead: 0 });
	const progress: Array<{ chunkIndex: number; total: number }> = [];
	player.on("progress", (p) => progress.push(p));

	const { playing } = await playUntil(player, engine, numbered(3), 0, progress);
	check("reached chunk 0 before previous", player.getIndex() === 0, `got ${player.getIndex()}`);

	const mark = progress.length;
	void player.previous();
	await tick();
	const after = progress.slice(mark);
	check("no new progress events after previous at first chunk", after.length === 0, JSON.stringify(after));
	check("index stays at 0", player.getIndex() === 0, `got ${player.getIndex()}`);
	check("still playing chunk 0", progress.at(-1)?.chunkIndex === 0, JSON.stringify(progress.at(-1)));

	player.stop();
	await playing.catch(() => undefined);
}

console.log("setRate emits a rate event, only when the rate changes");
{
	// The control bar and the settings slider both observe this event rather
	// than each other (srs.md R-M16). Emitting only on change is what keeps
	// the two-way sync from looping: a slider that echoes the value back into
	// setRate produces no second event.
	const player = new Player();
	const rates: number[] = [];
	player.on("rate", (r) => rates.push(r));

	player.setRate(1.5);
	check("setRate(1.5) emits 1.5 once", JSON.stringify(rates) === "[1.5]", JSON.stringify(rates));
	player.setRate(1.5);
	check("setRate with the same rate emits nothing", rates.length === 1, JSON.stringify(rates));
	check("audio element follows setRate", fakeAudio.playbackRate === 1.5, String(fakeAudio.playbackRate));
	check("getRate reflects setRate", player.getRate() === 1.5, String(player.getRate()));

	const { engine } = makeEngine();
	const playing = player.play(engine, chunksOf(SRC), 1.25, 0);
	await tick();
	check("play() with a different rate emits it once", JSON.stringify(rates) === "[1.5,1.25]", JSON.stringify(rates));
	player.stop();
	await playing.catch(() => undefined);

	const again = player.play(engine, chunksOf(SRC), 1.25, 0);
	await tick();
	check("play() at the current rate emits nothing", rates.length === 2, JSON.stringify(rates));
	player.stop();
	await again.catch(() => undefined);
}

// --- NRL-23: pause on an engine that owns playback --------------------------

/**
 * An engine that makes the sound itself, as speechd and webspeech do.
 *
 * `synthesize()` is the utterance: it does not settle until the fake is told
 * to finish or its signal aborts. That is the whole reason pause is hard here,
 * so the fake has to behave that way rather than resolving immediately.
 */
function makeOwningEngine(opts: { enginePause?: boolean; halfPair?: boolean } = {}): {
	engine: SpeechEngine;
	calls: Array<{ index: number; rate: number }>;
	aborted: number[];
	stateDuring: string[];
	pauseCalls: () => number;
	resumeCalls: () => number;
	finish: () => void;
	observe: (fn: () => string) => void;
} {
	const calls: Array<{ index: number; rate: number }> = [];
	const aborted: number[] = [];
	const stateDuring: string[] = [];
	let observeState: () => string = () => "?";
	let finishCurrent: (() => void) | null = null;
	let pauses = 0;
	let resumes = 0;

	const engine: SpeechEngine = {
		id: "speechd",
		label: "fake that owns playback",
		capabilities: {
			voices: false,
			timing: "none",
			rate: true,
			pitch: true,
			desktopOnly: true,
			pause: true,
			resume: true,
			sentenceBoundary: false,
			offlineStatus: true,
			ownsPlayback: true,
		},
		async isAvailable() {
			return { available: true };
		},
		async listVoices() {
			return [];
		},
		async selectVoice() {},
		async synthesize(req: SynthRequest, signal: AbortSignal): Promise<SynthResult> {
			const index = req.chunk.sourceStart / 100;
			calls.push({ index, rate: req.rate });
			// A microtask later, so the player has finished whatever it does
			// around the call and the state we read is the one pause() sees.
			await Promise.resolve();
			stateDuring.push(`${index}:${observeState()}`);
			await new Promise<void>((resolve) => {
				finishCurrent = resolve;
				signal.addEventListener(
					"abort",
					() => {
						aborted.push(index);
						resolve();
					},
					{ once: true },
				);
			});
			return { kind: "streamed", estimatedMs: 0, words: null };
		},
		async dispose() {},
	};

	if (opts.enginePause) {
		engine.pause = (): void => {
			pauses += 1;
		};
		engine.resume = (): void => {
			resumes += 1;
		};
	}
	if (opts.halfPair) {
		engine.pause = (): void => {
			pauses += 1;
		};
	}

	return {
		engine,
		calls,
		aborted,
		stateDuring,
		pauseCalls: () => pauses,
		resumeCalls: () => resumes,
		finish: () => finishCurrent?.(),
		observe: (fn) => {
			observeState = fn;
		},
	};
}

console.log("an engine that owns playback reaches state playing while it speaks");
{
	// run() used to announce "playing" only AFTER awaiting synthesize(). On
	// these engines synthesize() IS the utterance, so the first sentence of
	// every note was spoken in state "preparing", where pause() early-returns
	// and the control bar shows a spinner over a button it forces disabled.
	const fake = makeOwningEngine();
	const player = new Player({ bufferAhead: 2 });
	fake.observe(() => player.getState());
	const playing = player.play(fake.engine, numbered(3), 1, 0);

	for (let i = 0; i < 3; i++) {
		await tick();
		fake.finish();
	}
	await playing;

	check(
		"every chunk is spoken in state playing",
		fake.stateDuring.join(" | ") === "0:playing | 1:playing | 2:playing",
		fake.stateDuring.join(" | "),
	);
}

console.log("pause stops the sound on an engine that cannot pause itself");
{
	// (srs.md, R-M07 Playback Controls, the pause-by-stopping sentence) where a backend cannot pause an active utterance, the
	// controller may pause by stopping synthesis and retaining the position.
	// That is speechd, and the stop reaches the daemon through the same abort
	// signal NRL-41 already wired up.
	const fake = makeOwningEngine();
	const player = new Player({ bufferAhead: 2 });
	fake.observe(() => player.getState());
	const states: string[] = [];
	player.on("state", (s) => states.push(s));
	const playing = player.play(fake.engine, numbered(3), 1, 0);
	await tick();

	check("speaking chunk 0 before the pause", player.getIndex() === 0 && player.getState() === "playing", `${player.getIndex()} ${player.getState()}`);

	player.pause();
	await tick();
	check("state is paused", player.getState() === "paused", `got ${player.getState()}`);
	check("the utterance was aborted exactly once", fake.aborted.join(",") === "0", fake.aborted.join(","));
	check("index is retained", player.getIndex() === 0, `got ${player.getIndex()}`);

	// The defect: the run loop used to walk straight on to the next chunk.
	await new Promise((r) => setTimeout(r, 30));
	await tick();
	check("the queue does not advance while paused", player.getState() === "paused" && player.getIndex() === 0, `${player.getState()} ${player.getIndex()}`);
	check("nothing else was spoken while paused", fake.calls.length === 1, JSON.stringify(fake.calls));

	void player.resume();
	await tick();
	check("resume re-speaks the same sentence", fake.calls.length === 2 && fake.calls[1]?.index === 0, JSON.stringify(fake.calls));
	check("resume is playing again", player.getState() === "playing", `got ${player.getState()}`);
	check("resume did not restart the note", player.getIndex() === 0, `got ${player.getIndex()}`);

	fake.finish();
	await tick();
	check("the queue continues to the next chunk", player.getIndex() === 1 && fake.calls.at(-1)?.index === 1, `${player.getIndex()} ${JSON.stringify(fake.calls)}`);

	player.stop();
	await playing.catch(() => undefined);
}

console.log("pause asks a live engine to pause rather than cutting it off");
{
	// webspeech: speechSynthesis has a real pause()/resume(), so the utterance
	// must be left alone and picked up mid-word. Aborting it would throw the
	// rest of the sentence away and re-read it.
	const fake = makeOwningEngine({ enginePause: true });
	const player = new Player({ bufferAhead: 2 });
	fake.observe(() => player.getState());
	const playing = player.play(fake.engine, numbered(2), 1, 0);
	await tick();

	player.pause();
	await tick();
	check("engine.pause() was called once", fake.pauseCalls() === 1, String(fake.pauseCalls()));
	check("the utterance was not aborted", fake.aborted.length === 0, fake.aborted.join(","));
	check("state is paused", player.getState() === "paused", `got ${player.getState()}`);

	await new Promise((r) => setTimeout(r, 30));
	check("still paused, and nothing new was spoken", player.getState() === "paused" && fake.calls.length === 1, `${player.getState()} ${JSON.stringify(fake.calls)}`);

	void player.resume();
	await tick();
	check("engine.resume() was called once", fake.resumeCalls() === 1, String(fake.resumeCalls()));
	check("state is playing", player.getState() === "playing", `got ${player.getState()}`);
	// The loop stayed parked inside the same synthesize() call, which is the
	// only way a mid-utterance resume can work.
	check("the sentence was synthesised exactly once across the pause", fake.calls.filter((c) => c.index === 0).length === 1, JSON.stringify(fake.calls));

	fake.finish();
	await tick();
	fake.finish();
	await tick();
	await playing;
	check("the queue finished", player.getState() === "finished", `got ${player.getState()}`);
}

console.log("an engine that declares pause without resume is refused, not half-used");
{
	// A pause with no way back is the defect this ticket exists to remove, so
	// a half-declared pair must not be taken as engine support. It falls back
	// to the stop-and-retain route and says so rather than failing silently.
	const fake = makeOwningEngine({ halfPair: true });
	const player = new Player({ bufferAhead: 2 });
	fake.observe(() => player.getState());
	const errors: string[] = [];
	player.on("error", (e) => errors.push(e.message));
	const playing = player.play(fake.engine, numbered(2), 1, 0);
	await tick();

	player.pause();
	await tick();
	check("the half-declared pause() was not called", fake.pauseCalls() === 0, String(fake.pauseCalls()));
	check("it fell back to stopping the utterance", fake.aborted.join(",") === "0", fake.aborted.join(","));
	check("state is still paused", player.getState() === "paused", `got ${player.getState()}`);
	check("the contract violation was reported", errors.some((e) => e.includes("pause")) && errors.length === 1, JSON.stringify(errors));

	player.stop();
	await playing.catch(() => undefined);
}

// --- NRL-49: a buffer engine that declares the pair -------------------------
//
// pauseRoute() used to test the pause/resume pair BEFORE ownsPlayback, so a
// buffer engine that merely declared both methods took the engine route: the
// <audio> element was never paused (the player reported "paused" over sound
// that kept playing) and resume() returned before the element route's
// primeBuffer(), so a Look ahead raise stored while paused was never spent.
// The declaration is now reported as the programming error it is and the engine
// still takes the element route. Measured on the unfixed player: the declaring
// fake went 2 -> 2 synthesize calls across pause / setBufferAhead(6) / resume,
// where the same fake without the declaration went 2 -> 6.

console.log("a buffer engine that declares pause/resume is still paused by the element (NRL-49)");
{
	// bufferAhead 1 over six chunks gives 2 calls at play (current + 1 ahead)
	// and 6 once the window widens, which is the 2 -> 6 the repro measured.
	const { engine, calls } = makeEngine();
	let pauses = 0;
	let resumes = 0;
	// Spread the espeak-shaped buffer fake and only attach the pair, so the
	// declaration is the single difference from the control arm below.
	const declaring: SpeechEngine = {
		...engine,
		pause: () => {
			pauses += 1;
		},
		resume: () => {
			resumes += 1;
		},
	};

	const player = new Player({ bufferAhead: 1 });
	const errors: string[] = [];
	player.on("error", (e) => errors.push(e.message));
	const playing = player.play(declaring, numbered(6), 1, 0);
	await tick();
	check("two chunks synthesised before the pause", calls.length === 2, `got ${calls.length}`);

	const pausesBefore = fakeAudio.pauseCalls;
	player.pause();
	check("the element was paused", fakeAudio.pauseCalls - pausesBefore === 1, `delta ${fakeAudio.pauseCalls - pausesBefore}`);
	check("the declared engine.pause() was not called", pauses === 0, String(pauses));
	check("state is paused", player.getState() === "paused", `got ${player.getState()}`);
	check("exactly one error was emitted", errors.length === 1, JSON.stringify(errors));
	check("the error names the engine", errors[0]?.includes('"espeak"') === true, errors[0] ?? "none");
	check("it is not the half-pair message", errors[0]?.includes("must come as a pair") !== true, errors[0] ?? "none");

	player.setBufferAhead(6);
	await tick();
	check("paused player does not prefetch", calls.length === 2, `got ${calls.length}`);
	check("the raise was stored", player.getBufferAhead() === 6, `got ${player.getBufferAhead()}`);

	void player.resume();
	await tick();
	check("resume fills the widened window", calls.length === 6, `got ${calls.length}`);
	check("the declared engine.resume() was not called", resumes === 0, String(resumes));

	player.stop();
	await playing.catch(() => undefined);
}

console.log("the control arm: the same buffer engine without the pair (NRL-49)");
{
	// What makes the block above a statement about the declaration alone.
	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 1 });
	const errors: string[] = [];
	player.on("error", (e) => errors.push(e.message));
	const playing = player.play(engine, numbered(6), 1, 0);
	await tick();
	check("control: two chunks before the pause", calls.length === 2, `got ${calls.length}`);

	const pausesBefore = fakeAudio.pauseCalls;
	player.pause();
	check("control: the element was paused", fakeAudio.pauseCalls - pausesBefore === 1, `delta ${fakeAudio.pauseCalls - pausesBefore}`);
	player.setBufferAhead(6);
	await tick();
	check("control: nothing prefetched while paused", calls.length === 2, `got ${calls.length}`);
	void player.resume();
	await tick();
	check("control: resume fills the widened window", calls.length === 6, `got ${calls.length}`);
	check("control: no error, because nothing was declared", errors.length === 0, JSON.stringify(errors));

	player.stop();
	await playing.catch(() => undefined);
}

console.log("a buffer engine declaring half a pair reports the ownsPlayback error, once (NRL-49)");
{
	// The ownsPlayback check runs first, so the half-pair branch is unreachable
	// for a buffer engine: one error, and not the half-pair one, whose
	// "Pausing by stopping the sentence instead" is false on the element route.
	const { engine } = makeEngine();
	const half: SpeechEngine = { ...engine, pause: () => {} };
	const player = new Player({ bufferAhead: 1 });
	const errors: string[] = [];
	player.on("error", (e) => errors.push(e.message));
	const playing = player.play(half, numbered(6), 1, 0);
	await tick();

	const pausesBefore = fakeAudio.pauseCalls;
	player.pause();
	check("half pair: the element was paused", fakeAudio.pauseCalls - pausesBefore === 1, `delta ${fakeAudio.pauseCalls - pausesBefore}`);
	check("half pair: exactly one error", errors.length === 1, JSON.stringify(errors));
	check("half pair: it is the ownsPlayback error", errors[0]?.includes("does not own playback") === true, errors[0] ?? "none");
	check("half pair: not the must-come-as-a-pair message", errors[0]?.includes("must come as a pair") !== true, errors[0] ?? "none");

	player.stop();
	await playing.catch(() => undefined);
}

console.log("rate is still applied exactly once for a declaring buffer engine (NRL-49)");
{
	// Non-negotiable 9, on exactly the shape whose route moved. This engine used
	// to be handed to the engine branch and is now handed to the element branch,
	// and the element branch is the one that applies the rate.
	for (const rate of [1, 1.5, 2]) {
		const { engine } = makeEngine();
		const seen: number[] = [];
		const declaring: SpeechEngine = {
			...engine,
			async synthesize(req: SynthRequest, signal: AbortSignal) {
				seen.push(req.rate);
				return await engine.synthesize(req, signal);
			},
			pause: () => {},
			resume: () => {},
		};
		const player = new Player({ bufferAhead: 1 });
		const playing = player.play(declaring, numbered(6), rate, 0);
		await tick();
		player.pause();
		void player.resume();
		await tick();
		check(`${rate}x: engine rendered at natural speed`, seen.length > 0 && seen.every((r) => r === 1), JSON.stringify(seen));
		check(`${rate}x: the element carries the whole rate`, fakeAudio.playbackRate === rate, String(fakeAudio.playbackRate));
		player.stop();
		await playing.catch(() => undefined);
	}
}

console.log("a rejected resume reports an error instead of hanging in paused");
{
	const { engine } = makeEngine();
	const player = new Player({ bufferAhead: 0 });
	const errors: string[] = [];
	player.on("error", (e) => errors.push(e.message));
	const playing = player.play(engine, chunksOf(SRC), 1, 0);
	await tick();

	player.pause();
	check("paused", player.getState() === "paused", `got ${player.getState()}`);

	fakeAudio.failNextPlay = true;
	void player.resume();
	await tick();

	check("exactly one error was emitted", errors.length === 1, JSON.stringify(errors));
	check("the error names the resume", errors[0]?.includes("Could not resume audio playback") === true, errors[0] ?? "none");
	check("the error carries the cause", errors[0]?.includes("no supported source") === true, errors[0] ?? "none");
	check("not left stuck in paused", player.getState() !== "paused", `got ${player.getState()}`);

	player.stop();
	await playing.catch(() => undefined);
}

console.log("rate is still applied exactly once across a pause and resume");
{
	// AGENTS.md non-negotiable 9, re-checked because this ticket touches the
	// pause and resume paths that re-enter synthesis.
	const { engine } = makeEngine();
	const seen: number[] = [];
	const spy: SpeechEngine = {
		...engine,
		async synthesize(req: SynthRequest, signal: AbortSignal) {
			seen.push(req.rate);
			return await engine.synthesize(req, signal);
		},
	};
	const player = new Player({ bufferAhead: 0 });
	const playing = player.play(spy, chunksOf(SRC), 1.5, 0);
	await tick();
	player.pause();
	void player.resume();
	await tick();
	check("buffer engine still renders at natural speed after a resume", seen.every((r) => r === 1), JSON.stringify(seen));
	check("the element still carries the whole 1.5x", fakeAudio.playbackRate === 1.5, String(fakeAudio.playbackRate));
	player.stop();
	await playing.catch(() => undefined);

	// The stop-and-retain route re-synthesises the sentence. Asking for 1.5x
	// a second time is correct; asking for 2.25x, or letting the element also
	// apply 1.5x to audio it does not hold, is the bug this pins.
	const fake = makeOwningEngine();
	const player2 = new Player({ bufferAhead: 0 });
	fake.observe(() => player2.getState());
	const playing2 = player2.play(fake.engine, numbered(3), 1.5, 0);
	await tick();
	player2.pause();
	await tick();
	void player2.resume();
	await tick();
	check("re-synthesis after a pause asks for 1.5, not 2.25", fake.calls.length === 2 && fake.calls.every((c) => c.rate === 1.5), JSON.stringify(fake.calls));
	player2.stop();
	await playing2.catch(() => undefined);
}

// --- NRL-40 x NRL-23: the two resume() changes composed -------------------
//
// NRL-40 gave resume() work that outlives its own run (a token-guarded prime
// inside audio.play()'s callback). NRL-23 gave resume() a route dispatch and a
// .catch() that reports an error and calls stop(). Neither side is wrong
// alone; the hazards below only exist once both are in the same function, so
// they cannot be covered by either side's own tests.

console.log("a resume rejected after its run was superseded reports nothing and stops nobody");
{
	// The composition hazard. NRL-23's catch gives the position up and calls
	// stop(), which is right for the run that was paused. NRL-40 made the
	// callback outlive that run, so the same catch can now fire after a fresh
	// play() has taken over: unguarded it puts a "Could not resume" notice on
	// screen for a reading the user already abandoned, and stop() tears down
	// the playback that replaced it.
	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 0 });
	const errors: string[] = [];
	player.on("error", (e) => errors.push(e.message));
	const first = player.play(engine, numbered(10), 1, 0);
	await tick();
	player.pause();
	check("paused before the resume", player.getState() === "paused", player.getState());

	// Hold play()'s rejection until a newer run owns the player.
	const realPlay = fakeAudio.play.bind(fakeAudio);
	let rejectPlay: (err: Error) => void = () => {};
	fakeAudio.play = (): Promise<void> =>
		new Promise<void>((_resolve, reject) => {
			rejectPlay = reject;
		});
	void player.resume();
	fakeAudio.play = realPlay;

	const second = player.play(engine, numbered(10), 1, 0);
	await tick();
	check("the replacement run is playing", player.getState() === "playing", player.getState());
	const atTakeover = calls.length;

	rejectPlay(new Error("no supported source"));
	await tick();

	check("no error from the abandoned resume", errors.length === 0, JSON.stringify(errors));
	check("the replacement was not stopped", player.getState() === "playing", player.getState());
	check("the replacement queue was not re-primed", calls.length === atTakeover, `issued ${calls.length - atTakeover}`);

	// And the replacement is still a working queue, not a husk: stop() would
	// have cleared `pending` and nulled the controller behind its back.
	fakeAudio.advance(fakeAudio.currentTime + 1.2, fakeAudio.currentTime);
	await tick();
	check("the replacement kept advancing", player.getIndex() === 1, `got ${player.getIndex()}`);

	player.stop();
	await first.catch(() => undefined);
	await second.catch(() => undefined);
}

console.log("a live resume still reports its own failure");
{
	// The other half of the same guard: a rejection that belongs to the run
	// that is still current must behave exactly as NRL-23 left it.
	const { engine } = makeEngine();
	const player = new Player({ bufferAhead: 0 });
	const errors: string[] = [];
	player.on("error", (e) => errors.push(e.message));
	const playing = player.play(engine, numbered(10), 1, 0);
	await tick();
	player.pause();

	fakeAudio.failNextPlay = true;
	void player.resume();
	await tick();
	check("the current run's failure is reported", errors.length === 1, JSON.stringify(errors));
	check("and it names the resume", errors[0]?.includes("Could not resume audio playback") === true, errors[0] ?? "none");
	check("and it gives the position up", player.getState() === "idle", player.getState());

	player.stop();
	await playing.catch(() => undefined);
}

console.log("a resume resolved after a newer play() neither revives it nor primes it");
{
	// The success path's half of the same shape, superseded by a fresh read
	// rather than by Stop. A stale callback that ran here would un-pause the
	// replacement and fill a window against a queue it does not belong to.
	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 0 });
	const first = player.play(engine, numbered(10), 1, 0);
	await tick();
	player.pause();

	const realPlay = fakeAudio.play.bind(fakeAudio);
	let release = (): void => {};
	fakeAudio.play = (): Promise<void> =>
		new Promise<void>((resolve) => {
			release = () => {
				void realPlay();
				resolve();
			};
		});
	void player.resume();
	fakeAudio.play = realPlay;

	const second = player.play(engine, numbered(10), 1, 0);
	await tick();
	player.pause();
	check("the replacement is paused", player.getState() === "paused", player.getState());
	// Stored, not acted on: the only thing that should ever spend this is the
	// replacement's OWN resume.
	player.setBufferAhead(8);
	const atTakeover = calls.length;

	release();
	await tick();
	check("stale resume does not un-pause the replacement", player.getState() === "paused", player.getState());
	check("stale resume issues no synthesis", calls.length === atTakeover, `issued ${calls.length - atTakeover}`);

	void player.resume();
	await tick();
	check("the replacement's own resume still fills the window", calls.length === atTakeover + 8, `got ${calls.length - atTakeover}`);
	check("and it is playing", player.getState() === "playing", player.getState());

	player.stop();
	await first.catch(() => undefined);
	await second.catch(() => undefined);
}

console.log("pause and resume on an engine that owns playback prefetch nothing, at any window");
{
	// resume() now has a priming step, and neither of the two non-element
	// routes may inherit it. `restart` is only ever chosen for an ownsPlayback
	// engine, which primeBuffer refuses outright and whose restartCurrent
	// re-enters run()'s own priming; `engine` leaves the run loop parked
	// inside the utterance it is already holding. A wide window set while
	// paused is the input that would expose a leak in either.
	for (const enginePause of [false, true]) {
		const route = enginePause ? "engine" : "restart";
		const fake = makeOwningEngine({ enginePause });
		let inFlight = 0;
		let peak = 0;
		const counted: SpeechEngine = {
			...fake.engine,
			async synthesize(req: SynthRequest, signal: AbortSignal): Promise<SynthResult> {
				inFlight += 1;
				peak = Math.max(peak, inFlight);
				try {
					return await fake.engine.synthesize(req, signal);
				} finally {
					inFlight -= 1;
				}
			},
		};

		const player = new Player({ bufferAhead: 2 });
		fake.observe(() => player.getState());
		const playing = player.play(counted, numbered(12), 1, 0);
		await tick();
		check(`${route}: one utterance before the pause`, fake.calls.length === 1, JSON.stringify(fake.calls));

		player.pause();
		player.setBufferAhead(8);
		await tick();
		check(`${route}: a wide window while paused prefetches nothing`, fake.calls.length === 1, JSON.stringify(fake.calls));
		check(`${route}: the window was stored`, player.getBufferAhead() === 8, String(player.getBufferAhead()));

		void player.resume();
		await tick();
		check(`${route}: resume is playing`, player.getState() === "playing", player.getState());
		// restart re-speaks the sentence (srs.md, R-M07 Playback Controls, the pause-by-stopping sentence); engine picks the same
		// utterance back up, so it is never synthesised twice.
		check(
			`${route}: resume issued no prefetch`,
			fake.calls.length === (enginePause ? 1 : 2),
			JSON.stringify(fake.calls),
		);
		check(`${route}: still one utterance at a time`, peak === 1, `peak ${peak}`);
		check(`${route}: index retained`, player.getIndex() === 0, String(player.getIndex()));

		player.stop();
		await playing.catch(() => undefined);
		await tick();
		check(`${route}: peak stayed one across the whole cycle`, peak === 1, `peak ${peak}`);
	}
}

console.log("sentences of one paragraph are spoken as one utterance, and the cursor follows the words");
{
	const src = Array.from({ length: 6 }, (_, i) => `Sentence number ${i} is right here.`).join(" ");
	const chunks = chunksOf(src);
	check("fixture: six sentence chunks", chunks.length === 6, String(chunks.length));

	// Off by default: one call per sentence, as before.
	{
		const { engine, calls } = makeEngine();
		const player = new Player({ bufferAhead: 0 });
		const playing = player.play(engine, chunks, 1, 0);
		await tick();
		check("grouping off: the first call is one sentence", calls[0] === chunks[0]!.text, JSON.stringify(calls));
		player.stop();
		await playing.catch(() => undefined);
	}

	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 0, groupChars: 450 });
	const seen: number[] = [];
	const chunkEvents: string[] = [];
	player.on("progress", (p) => seen.push(p.chunkIndex));
	player.on("chunk", (c) => chunkEvents.push(c?.text ?? ""));
	const playing = player.play(engine, chunks, 1, 0);
	await tick();
	check("one synthesis call covers the paragraph", calls.length === 1, JSON.stringify(calls.length));
	check(
		"the call carries every sentence, joined by a space",
		calls[0] === chunks.map((c) => c.text).join(" "),
		calls[0],
	);
	check("the cursor starts on the first sentence", player.getIndex() === 0, String(player.getIndex()));

	fakeAudio.advance(0.995);
	await tick();
	check("the cursor followed the words to the last sentence", player.getIndex() === 5, String(player.getIndex()));
	check(
		"progress visited every sentence, in order",
		JSON.stringify([...new Set(seen)]) === JSON.stringify([0, 1, 2, 3, 4, 5]),
		JSON.stringify(seen),
	);
	check(
		"the sentence highlight event followed too",
		chunkEvents[chunkEvents.length - 1] === chunks[5]!.text,
		JSON.stringify(chunkEvents.length),
	);

	frameCallbacks = []; // each step re-arms every callback; a real rAF does not pile them up
	fakeAudio.advance(1.2, 1.0);
	await tick();
	await playing;
	check("the whole paragraph finishing ends the read", player.getState() === "finished", player.getState());
	check("the cursor is past the last sentence", player.getIndex() === 6, String(player.getIndex()));
}

console.log("a blank line keeps paragraphs, and headings, in separate utterances");
{
	const src = "Sentence number 0 is right here. Sentence number 1 is right here.\n\nSentence number 2 is right here.";
	const chunks = chunksOf(src);
	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 0, groupChars: 450 });
	const playing = player.play(engine, chunks, 1, 0);
	await tick();
	check(
		"the first utterance stops at the paragraph break",
		calls[0] === `${chunks[0]!.text} ${chunks[1]!.text}`,
		JSON.stringify(calls),
	);
	player.stop();
	await playing.catch(() => undefined);
}

console.log("a queued replacement takes over at the next utterance boundary");
{
	const sentence = (n: string): string => `Sentence ${n} sits in the middle of this note.`;
	const original = `${sentence("zero")} ${sentence("one")} ${sentence("two")}`;
	const edited = `${sentence("zero")} ${sentence("one")} ${sentence("added")} ${sentence("two")}`;
	const oldChunks = chunksOf(original);
	const newChunks = chunksOf(edited);
	check("fixture: three sentences, then four", oldChunks.length === 3 && newChunks.length === 4, `${oldChunks.length} ${newChunks.length}`);

	const { engine, calls } = makeEngine();
	const player = new Player({ bufferAhead: 0 });
	check("nothing to replace before a read", player.queueReplacement(newChunks, () => 0) === false);

	const playing = player.play(engine, oldChunks, 1, 0);
	await tick();
	check("the first sentence is being spoken", calls[0] === oldChunks[0]!.text, JSON.stringify(calls));

	// The note is edited while sentence zero plays: a sentence appears after "one".
	const queued = player.queueReplacement(newChunks, (last) => newChunks.findIndex((c) => c.sourceEnd > last.sourceEnd));
	check("a read in progress accepts a replacement", queued === true);
	check("the sentence being spoken is not cut off", calls.length === 1, JSON.stringify(calls));

	for (let i = 0; i < 4; i++) {
		frameCallbacks = [];
		fakeAudio.advance(fakeAudio.currentTime + 1.2, 1.0);
		await tick();
	}
	await playing.catch(() => undefined);
	check(
		"the added sentence is spoken, in its place",
		JSON.stringify(calls) === JSON.stringify([oldChunks[0]!.text, newChunks[1]!.text, newChunks[2]!.text, newChunks[3]!.text]),
		JSON.stringify(calls),
	);
	check("the read finished", player.getState() === "finished", player.getState());
	check("the queue is the new one", player.getChunkCount() === 4, String(player.getChunkCount()));

	// Without a replacement the original queue plays unchanged.
	const plain = makeEngine();
	const second = new Player({ bufferAhead: 0 });
	const playing2 = second.play(plain.engine, oldChunks, 1, 0);
	await tick();
	for (let i = 0; i < 4; i++) {
		frameCallbacks = [];
		fakeAudio.advance(fakeAudio.currentTime + 1.2, 1.0);
		await tick();
	}
	await playing2.catch(() => undefined);
	check("with no replacement the original sentences are spoken", plain.calls.length === 3, JSON.stringify(plain.calls));
}

console.log("the player says when it is waiting for audio");
{
	const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
	const chunks = chunksOf(SRC);

	// An engine that takes a while to answer.
	const slow = makeEngine();
	const realSynth = slow.engine.synthesize.bind(slow.engine);
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	slow.engine.synthesize = async (req: SynthRequest, signal: AbortSignal): Promise<SynthResult> => {
		await gate;
		return realSynth(req, signal);
	};
	const player = new Player({ bufferAhead: 0 });
	const events: boolean[] = [];
	player.on("generating", (g) => events.push(g));
	const playing = player.play(slow.engine, chunks, 1, 0);

	await sleep(60);
	check("a short wait is not announced", events.length === 0, JSON.stringify(events));
	await sleep(160);
	check("a longer wait is announced", events.length === 1 && events[0] === true, JSON.stringify(events));
	release();
	await tick();
	check("the wait ends when the audio is ready", events[events.length - 1] === false, JSON.stringify(events));
	player.stop();
	await playing.catch(() => undefined);

	// An engine that answers at once never announces a wait.
	const quick = makeEngine();
	const player2 = new Player({ bufferAhead: 0 });
	const quickEvents: unknown[] = [];
	player2.on("generating", (g) => quickEvents.push(g));
	const playing2 = player2.play(quick.engine, chunks, 1, 0);
	await sleep(250);
	check("an engine that is ready at once announces nothing", quickEvents.length === 0, JSON.stringify(quickEvents));
	player2.stop();
	await playing2.catch(() => undefined);
}

console.log("pausing before any audio is playing holds the first sentence back");
{
	const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
	const chunks = chunksOf(SRC);
	const slow = makeEngine();
	const realSynth = slow.engine.synthesize.bind(slow.engine);
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	slow.engine.synthesize = async (req: SynthRequest, signal: AbortSignal): Promise<SynthResult> => {
		await gate;
		return realSynth(req, signal);
	};
	const player = new Player({ bufferAhead: 0 });
	const playing = player.play(slow.engine, chunks, 1, 0);
	await sleep(20);
	check("still preparing while the first sentence is made", player.getState() === "preparing", player.getState());

	player.toggle();
	check("a click while preparing pauses", player.getState() === "paused", player.getState());

	const playsBefore = fakeAudio.playCalls;
	release();
	await tick();
	check("audio that becomes ready while paused is not started", fakeAudio.playCalls === playsBefore, `${fakeAudio.playCalls} vs ${playsBefore}`);
	check("it stays paused", player.getState() === "paused", player.getState());

	player.toggle();
	await tick();
	check("resuming starts the held audio", fakeAudio.playCalls === playsBefore + 1 && player.getState() === "playing", `${fakeAudio.playCalls} ${player.getState()}`);
	player.stop();
	await playing.catch(() => undefined);

	// Pause, then resume before the audio is ready: back to preparing, nothing held.
	const slow2 = makeEngine();
	const real2 = slow2.engine.synthesize.bind(slow2.engine);
	let release2!: () => void;
	const gate2 = new Promise<void>((r) => {
		release2 = r;
	});
	slow2.engine.synthesize = async (req: SynthRequest, signal: AbortSignal): Promise<SynthResult> => {
		await gate2;
		return real2(req, signal);
	};
	const player2 = new Player({ bufferAhead: 0 });
	const playing2 = player2.play(slow2.engine, chunks, 1, 0);
	await sleep(20);
	player2.toggle();
	player2.toggle();
	check("resuming before the audio is ready goes back to preparing", player2.getState() === "preparing", player2.getState());
	const plays2 = fakeAudio.playCalls;
	release2();
	await tick();
	check("the audio then plays as usual", fakeAudio.playCalls === plays2 + 1 && player2.getState() === "playing", `${fakeAudio.playCalls} ${player2.getState()}`);
	player2.stop();
	await playing2.catch(() => undefined);
}

async function tick(): Promise<void> {
	for (let i = 0; i < 12; i++) await Promise.resolve();
	await new Promise((r) => setTimeout(r, 0));
}

console.log("");
if (failures > 0) {
	console.log(`${failures} FAILURE(S)`);
	process.exit(1);
}
console.log("all player tests passed");
