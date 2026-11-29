#!/usr/bin/env node
/**
 * Wiring suite for the detached-job ledger at the spawn site
 * (extensions/subagent/index.ts), plain node, no test framework:
 *
 *   node tests/subagent-jobs-wiring.test.mjs
 *
 * Drives the real factory and the real detached dispatch flow end to
 * end against a recording pi stub and a stub child: the child is this
 * same file re-invoked through the spawn site's own invocation
 * resolution (getPiInvocation resolves process.argv[1] to a real file,
 * so the child runs `node tests/subagent-jobs-wiring.test.mjs --mode
 * json ... "Task: ..."`), and the child-mode branch at the top of this
 * file short-circuits before any extension import, emitting the one
 * message_end event the parent parses or, for a task marked as a
 * hang, holding until the parent's SIGTERM. That makes every pin a
 * behavior pin on the real flow rather than a source-text pin:
 *
 * - a dispatched detached job produces ledger transitions at creation,
 *   slot start, and settle, with the child pid recorded per slot and
 *   the session identity stamped on the entry and the envelope
 * - session_shutdown reason quit aborts the running child, its settle
 *   record lands failed with source "parent" written by the old
 *   instance's finally, and the guarded-dead wake sends no message
 * - session_shutdown reasons reload and resume do not abort running
 *   children (no settle, live pid); a later quit still kills the
 *   survivors; new and fork still abort
 * - a --no-session ephemeral run keeps today's behavior and creates
 *   no ledger file
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const childArgv = process.argv.slice(2);
const isStubChild = childArgv[0] === "--mode" && childArgv[1] === "json";

if (isStubChild) {
	const task = childArgv[childArgv.length - 1] ?? "";
	const text = task.startsWith("Task: ") ? task.slice(6) : task;
	if (text.includes("wiring-hang")) {
		setInterval(() => {}, 60_000);
	} else {
		const event = {
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: `wiring-stub output for ${text}` }],
				stopReason: "end",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 }, totalTokens: 2 },
			},
		};
		process.stdout.write(`${JSON.stringify(event)}\n`);
	}
} else {
	await runWiringSuite();
}

async function runWiringSuite() {
	const { register } = await import("node:module");
	const assert = (await import("node:assert/strict")).default;
	const { getSharedDispatchState } = await import("../extensions/subagent/registry.ts");

	let failed = 0;
	let total = 0;
	function check(label, actual, expected) {
		total++;
		if (actual !== expected) {
			failed++;
			console.log(`FAIL  ${label}`);
			console.log(`      expected: ${expected}`);
			console.log(`      actual  : ${actual}`);
		}
	}

	const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-wiring-"));
	const agentDir = path.join(fixtureDir, "agents");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "wiring-agent.md"),
		"---\nname: wiring-agent\ndescription: stub agent for the wiring suite\n---\n",
		"utf8",
	);
	process.env.SUBAGENT_WIRING_AGENT_DIR = fixtureDir;

	// Minimal stand-ins for the five bare specifiers the subagent module
	// graph binds at link time. getAgentDir reads the fixture dir from
	// the env at call time, and parseFrontmatter parses the fixture
	// agent's two frontmatter keys, so discovery finds wiring-agent
	// without touching the host's real agent directories.
	const stubSources = {
		"@earendil-works/pi-coding-agent": `
export const CONFIG_DIR_NAME = "stub-agents-dir";
export const formatReadLineRange = () => "";
export const getAgentDir = () => process.env.SUBAGENT_WIRING_AGENT_DIR ?? "/tmp/stub-agents";
export const getMarkdownTheme = () => () => "";
export const parseFrontmatter = (content) => {
	const source = String(content);
	if (!source.startsWith("---")) return { frontmatter: {}, body: source };
	const end = source.indexOf("---", 3);
	if (end === -1) return { frontmatter: {}, body: source };
	const header = source.slice(3, end).trim();
	const frontmatter = {};
	for (const line of header.split("\\n")) {
		const match = /^([A-Za-z][A-Za-z0-9_-]*):\\s*(.*)$/.exec(line);
		if (match) frontmatter[match[1]] = match[2];
	}
	return { frontmatter, body: source.slice(end + 3).trim() };
};
`,
		"@earendil-works/pi-agent-core": `
export const stubMarker = "pi-agent-core-stub";
`,
		"@earendil-works/pi-ai": `
export const StringEnum = (values, options) => ({ enum: values, ...options });
`,
		"@earendil-works/pi-tui": `
export const Container = class {};
export const Markdown = class {};
export const Spacer = class {};
export const Text = class {};
`,
		typebox: `
const marker = (kind) => (...args) => ({ typebox: kind, args });
export const Type = {
	Object: marker("Object"),
	String: marker("String"),
	Optional: (schema) => schema,
	Array: marker("Array"),
	Boolean: marker("Boolean"),
	Number: marker("Number"),
};
`,
	};

	const hooksSource = `
const stubSources = ${JSON.stringify(stubSources)};
const stubUrls = new Map(Object.keys(stubSources).map((specifier) => ["stub:" + specifier, specifier]));
export async function resolve(specifier, context, next) {
	if (stubSources[specifier] !== undefined) return { url: "stub:" + specifier, shortCircuit: true };
	return next(specifier, context);
}
export async function load(url, context, next) {
	const specifier = stubUrls.get(url);
	if (specifier !== undefined) {
		return { format: "module", source: stubSources[specifier], shortCircuit: true };
	}
	return next(url, context);
}
`;

	register(`data:text/javascript;base64,${Buffer.from(hooksSource, "utf-8").toString("base64")}`, import.meta.url);

	const subagent = await import("../extensions/subagent/index.ts");
	const serve = await import("../extensions/fence-ask/serve.ts");

	function makeStubPi() {
		const handlers = {};
		const tools = {};
		const messages = [];
		const stubPi = {
			on(name, handler) {
				handlers[name] = handler;
			},
			registerTool(tool) {
				tools[tool.name] = tool;
			},
			sendMessage(message, options) {
				messages.push({ message, options });
			},
		};
		return { stubPi, handlers, tools, messages };
	}

	function makeCtx(sessionFile) {
		return {
			cwd: fixtureDir,
			hasUI: false,
			isProjectTrusted: () => true,
			model: undefined,
			thinkingLevel: undefined,
			sessionManager: sessionFile
				? {
						getSessionId: () => "wiring-test-session",
						getSessionFile: () => sessionFile,
					}
				: undefined,
		};
	}

	async function dispatchDetached(tools, ctx, task) {
		return tools.subagent.execute("wiring-call", { agent: "wiring-agent", task, detach: true }, undefined, undefined, ctx);
	}

	function readLedger(sessionFile) {
		try {
			return JSON.parse(fs.readFileSync(`${sessionFile}.jobs.json`, "utf8"));
		} catch {
			return null;
		}
	}

	function ledgerEntry(sessionFile, jobId) {
		return readLedger(sessionFile)?.entries?.find((candidate) => candidate.id === jobId) ?? null;
	}

	async function waitFor(label, probe, timeoutMs = 15000) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const found = probe();
			if (found) return found;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.fail(`timed out waiting for ${label}`);
	}

	function sleep(ms) {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	function pidAlive(pid) {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	}

	function resetSharedSnapshots() {
		getSharedDispatchState().detachedJobs.length = 0;
	}

	// --- a detached dispatch records creation, slot start, and settle with per-slot pids ---

	resetSharedSnapshots();
	const sessionA = path.join(fixtureDir, "session-a.jsonl");
	const factoryA = makeStubPi();
	subagent.default(factoryA.stubPi);
	const startedA = await dispatchDetached(factoryA.tools, makeCtx(sessionA), "wiring quick task");
	check(
		"the dispatch reports the detached job started",
		(startedA.content?.[0]?.text ?? "").includes("job-1 started"),
		true,
	);
	const entryA = await waitFor("the job-1 settle record", () => {
		const entry = ledgerEntry(sessionA, "job-1");
		return entry?.settle ? entry : null;
	});
	check("the ledger envelope is stamped with the session identity", readLedger(sessionA)?.sessionFile, sessionA);
	check("the entry is stamped with the session identity", entryA.sessionFile, sessionA);
	check("the entry carries the dispatch mode", entryA.mode, "single");
	check("the entry carries the agent names", JSON.stringify(entryA.agentNames), JSON.stringify(["wiring-agent"]));
	check("the entry carries the task preview", entryA.taskPreview.includes("wiring quick task"), true);
	check("the entry closes done", entryA.status, "done");
	check("the entry carries a finishedAt at settle", typeof entryA.finishedAt, "number");
	check("the slot node exists (the slot-start transition landed)", entryA.slots.length >= 1, true);
	check("the slot node names the agent", entryA.slots[0]?.agent, "wiring-agent");
	check("the slot node closes done", entryA.slots[0]?.status, "done");
	check("the slot node carries a real child pid", typeof entryA.slots[0]?.pid === "number" && entryA.slots[0].pid >= 1, true);
	check("the settle record is sourced from the parent instance", entryA.settle?.source, "parent");
	check("the settle record carries the result summary payload", (entryA.settle?.resultSummary ?? "").includes("wiring-stub output"), true);
	check("the settle record names the agent in its summary", (entryA.settle?.resultSummary ?? "").includes("wiring-agent"), true);

	// --- quit aborts the child; the finally writes the settle while the wake is guarded dead ---

	resetSharedSnapshots();
	const sessionB = path.join(fixtureDir, "session-b.jsonl");
	const factoryB = makeStubPi();
	subagent.default(factoryB.stubPi);
	await dispatchDetached(factoryB.tools, makeCtx(sessionB), "wiring-hang quit task");
	const entryB = await waitFor("the hang job's slot pid", () => {
		const entry = ledgerEntry(sessionB, "job-1");
		return entry?.slots?.[0]?.pid ? entry : null;
	});
	const pidB = entryB.slots[0].pid;
	check("the hang child is a live process before the quit", pidAlive(pidB), true);
	check("the running entry carries no settle mid-flight", entryB.settle, undefined);
	check("the running slot reads running mid-flight", entryB.slots[0].status, "running");
	await factoryB.handlers.session_shutdown({ reason: "quit" });
	const settledB = await waitFor("the quit settle record", () => {
		const entry = ledgerEntry(sessionB, "job-1");
		return entry?.settle ? entry : null;
	});
	check("the quit settle closes failed", settledB.settle.status, "failed");
	check("the quit settle is sourced from the parent instance", settledB.settle.source, "parent");
	check("the quit settle carries the abort error", (settledB.settle.error ?? "").includes("aborted"), true);
	check("the abort cascades the running slot to failed", settledB.slots[0].status, "failed");
	await waitFor("the hang child's death", () => (!pidAlive(pidB) ? true : null));
	check("the guarded-dead wake sends no message while the finally still writes the settle", factoryB.messages.length, 0);

	// --- reload does not abort; a later quit still kills the survivors ---

	resetSharedSnapshots();
	const sessionC = path.join(fixtureDir, "session-c.jsonl");
	const factoryC = makeStubPi();
	subagent.default(factoryC.stubPi);
	await dispatchDetached(factoryC.tools, makeCtx(sessionC), "wiring-hang reload task");
	const entryC = await waitFor("the reload job's slot pid", () => {
		const entry = ledgerEntry(sessionC, "job-1");
		return entry?.slots?.[0]?.pid ? entry : null;
	});
	const pidC = entryC.slots[0].pid;
	await factoryC.handlers.session_shutdown({ reason: "reload" });
	await sleep(400);
	const survivedC = ledgerEntry(sessionC, "job-1");
	check("reload shutdown leaves the entry unsettled", survivedC?.settle, undefined);
	check("reload shutdown leaves the entry running", survivedC?.status, "running");
	check("reload shutdown leaves the child process alive", pidAlive(pidC), true);
	check("reload shutdown sends no wake message", factoryC.messages.length, 0);
	await factoryC.handlers.session_shutdown({ reason: "quit" });
	const settledC = await waitFor("the survivor's quit settle record", () => {
		const entry = ledgerEntry(sessionC, "job-1");
		return entry?.settle ? entry : null;
	});
	check("a later quit settles the survivor as failed", settledC.settle.status, "failed");
	await waitFor("the survivor child's death", () => (!pidAlive(pidC) ? true : null));

	// --- resume spares the child, new and fork still abort ---

	resetSharedSnapshots();
	const sessionD = path.join(fixtureDir, "session-d.jsonl");
	const factoryD = makeStubPi();
	subagent.default(factoryD.stubPi);
	await dispatchDetached(factoryD.tools, makeCtx(sessionD), "wiring-hang resume task");
	const entryD = await waitFor("the resume job's slot pid", () => {
		const entry = ledgerEntry(sessionD, "job-1");
		return entry?.slots?.[0]?.pid ? entry : null;
	});
	const pidD = entryD.slots[0].pid;
	await factoryD.handlers.session_shutdown({ reason: "resume" });
	await sleep(400);
	check("resume shutdown leaves the child process alive", pidAlive(pidD), true);
	check("resume shutdown leaves the entry unsettled", ledgerEntry(sessionD, "job-1")?.settle, undefined);
	await factoryD.handlers.session_shutdown({ reason: "quit" });
	await waitFor("the resume survivor's settle", () => ledgerEntry(sessionD, "job-1")?.settle ?? null);
	await waitFor("the resume survivor child's death", () => (!pidAlive(pidD) ? true : null));

	for (const reason of ["new", "fork"]) {
		resetSharedSnapshots();
		const sessionX = path.join(fixtureDir, `session-${reason}.jsonl`);
		const factoryX = makeStubPi();
		subagent.default(factoryX.stubPi);
		await dispatchDetached(factoryX.tools, makeCtx(sessionX), `wiring-hang ${reason} task`);
		const entryX = await waitFor(`the ${reason} job's slot pid`, () => {
			const entry = ledgerEntry(sessionX, "job-1");
			return entry?.slots?.[0]?.pid ? entry : null;
		});
		const pidX = entryX.slots[0].pid;
		await factoryX.handlers.session_shutdown({ reason });
		const settledX = await waitFor(`the ${reason} settle record`, () => {
			const entry = ledgerEntry(sessionX, "job-1");
			return entry?.settle ? entry : null;
		});
		check(`a ${reason} shutdown aborts the child and settles failed`, settledX.settle.status, "failed");
		await waitFor(`the ${reason} child's death`, () => (!pidAlive(pidX) ? true : null));
	}

	// --- the ephemeral --no-session run keeps today's behavior with no ledger file ---

	resetSharedSnapshots();
	const ledgersBefore = new Set(fs.readdirSync(fixtureDir).filter((name) => name.endsWith(".jobs.json")));
	const factoryE = makeStubPi();
	subagent.default(factoryE.stubPi);
	const startedE = await dispatchDetached(factoryE.tools, makeCtx(undefined), "wiring quick task");
	check(
		"the ephemeral dispatch still reports the detached job started",
		(startedE.content?.[0]?.text ?? "").includes("job-1 started"),
		true,
	);
	await waitFor("the ephemeral job's settle in the shared snapshots", () => {
		const snap = getSharedDispatchState().detachedJobs.find((candidate) => candidate.id === "job-1");
		return snap && snap.status !== "running" ? snap : null;
	});
	const ledgersAfter = fs.readdirSync(fixtureDir).filter((name) => name.endsWith(".jobs.json"));
	check(
		"the ephemeral run creates no ledger file",
		ledgersAfter.every((name) => ledgersBefore.has(name)),
		true,
	);

	// --- teardown: stop the forwarding server the spawn provisioning started ---

	serve.stopForwardingServer({ removeRoot: true });
	delete process.env.SUBAGENT_WIRING_AGENT_DIR;
	fs.rmSync(fixtureDir, { recursive: true, force: true });

	const passed = total - failed;
	console.log(`\n${passed}/${total} passed, ${failed} failed`);
	if (failed > 0) process.exitCode = 1;
}
