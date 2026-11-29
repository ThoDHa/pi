/**
 * Child completion-writer extension: the child side of the uniform
 * reload-and-restart settle convention. The detached dispatch provisions
 * each spawned child with an env-named completion-file path (the ledger
 * slot node records the same path) and loads this extension into the
 * child via -e, so a restart-orphaned child records its own settle
 * payload at exit and the re-adopting reader's absorb path consumes it
 * exactly like a parent-written settle record.
 *
 * The extension is inert without its env key: only provisioned children
 * register anything, so blocking dispatches and unprovisioned runs load
 * nothing and do nothing. Under the env it captures the last assistant
 * stop reason from message_end (the same field the parent parses from
 * the child's JSON stream) and writes the payload from a process-exit
 * hook, which covers every graceful exit path pi documents (print-mode
 * completion, quit, SIGTERM/SIGHUP) with a synchronous write. A child
 * killed outright writes nothing, and its entry then classifies by pid
 * liveness as before.
 *
 * The payload mirrors readChildCompletionFile's input: exitCode is the
 * process's own exit code (the live path's close code), stopReason and
 * finishedAt are optional context the reader takes when well-typed.
 *
 * Loaded by the child pi via -e (jiti, like every extension) and by the
 * plain-node suites directly, so the module stays dependency-free apart
 * from node builtins and a type-only pi import.
 */

import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The env key the spawn site provisions provisioned children with; also the writer's own registration gate. */
export const COMPLETION_FILE_ENV = "PI_SUBAGENT_COMPLETION_FILE";

/** The settle payload a provisioned child writes to its completion file at exit. */
export interface ChildCompletionPayload {
	/** The child process's own exit code (0 on a clean run). */
	exitCode: number;
	/** The last assistant message's stop reason, when one was captured. */
	stopReason?: string;
	/** Epoch ms at the write. */
	finishedAt: number;
}

/**
 * Write the settle payload to the env-named completion file.
 * Synchronous by contract: the only caller is the process-exit hook,
 * where async work cannot survive.
 */
export function writeChildCompletionFile(filePath: string, payload: ChildCompletionPayload): void {
	writeFileSync(filePath, `${JSON.stringify(payload)}\n`, "utf8");
}

export default function (pi: ExtensionAPI): void {
	const filePath = process.env[COMPLETION_FILE_ENV];
	if (filePath === undefined || filePath.length === 0) return;
	let stopReason: string | undefined;
	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role === "assistant" && typeof message.stopReason === "string") stopReason = message.stopReason;
	});
	process.on("exit", () => {
		writeChildCompletionFile(filePath, {
			exitCode: typeof process.exitCode === "number" ? process.exitCode : 0,
			...(stopReason !== undefined ? { stopReason } : {}),
			finishedAt: Date.now(),
		});
	});
}
