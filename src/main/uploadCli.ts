// `glasstab upload <file>...`: reads files on this machine, here in the CLI, and stages them with the running
// daemon in base64 pieces (stage_browser_file), so the daemon never opens a path. With `--tab` and `--selector`
// (or `--ref`) it then gives them to that file input (upload_browser_files); without, it prints their fileIds for
// an agent to pass to upload_browser_files.

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { isFileName } from "../domain/browserAdvanced.js";
import type { Endpoint } from "./daemonClient.js";

/** One piece sent to the daemon: 4 MiB, what stage_browser_file takes. */
export const PIECE = 4 * 1024 * 1024;

export interface UploadRequest {
	files: Array<string>;
	/** The name the page sees, for a single file. Default: the file's own name. */
	name?: string;
	tab?: string;
	selector?: string;
	nth?: number;
	ref?: string;
}

export interface StagedFile {
	fileId: string;
	name: string;
	bytes: number;
	path: string;
}

export interface UploadResult {
	staged: Array<StagedFile>;
	/** What upload_browser_files answered, when the files were given to an input. */
	uploaded?: Record<string, unknown>;
}

export type ToolCaller = (
	endpoint: Endpoint,
	name: string,
	args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/** Why an upload request cannot run, or null. Pure. */
export function uploadRequestProblem(request: UploadRequest): string | null {
	if (request.files.length === 0) return "upload needs at least one file";
	if (request.files.length > 8) return "one upload takes at most 8 files";
	if (request.name !== undefined) {
		if (request.files.length !== 1) return "--name names one file";
		if (!isFileName(request.name)) return "--name must be a plain file name";
	}
	const target = request.selector !== undefined || request.ref !== undefined;
	if (request.selector !== undefined && request.ref !== undefined)
		return "give --selector or --ref, not both";
	if (request.nth !== undefined && request.selector === undefined) return "--nth needs --selector";
	if (target && request.tab === undefined) return "--selector and --ref need --tab";
	return null;
}

/** Stages each file in pieces, then uploads them when a target is named. */
export async function uploadFiles(
	endpoint: Endpoint,
	request: UploadRequest,
	call: ToolCaller,
): Promise<UploadResult> {
	const problem = uploadRequestProblem(request);
	if (problem) throw new Error(problem);
	const staged: Array<StagedFile> = [];
	for (const path of request.files) {
		const bytes = await readFile(path);
		const name = request.name ?? basename(path);
		if (!isFileName(name)) throw new Error(`${name} is not a plain file name; pass --name`);
		let fileId: string | undefined;
		for (let offset = 0; offset < bytes.length || offset === 0; offset += PIECE) {
			const answer = await call(endpoint, "stage_browser_file", {
				name,
				data: bytes.subarray(offset, offset + PIECE).toString("base64"),
				...(fileId !== undefined ? { fileId, offset } : {}),
			});
			fileId = String(answer.fileId);
			if (bytes.length === 0) break;
		}
		staged.push({ fileId: fileId as string, name, bytes: bytes.length, path });
	}
	if (request.tab === undefined || (request.selector === undefined && request.ref === undefined))
		return { staged };
	const uploaded = await call(endpoint, "upload_browser_files", {
		tabId: request.tab,
		...(request.selector !== undefined ? { selector: request.selector } : {}),
		...(request.nth !== undefined ? { nth: request.nth } : {}),
		...(request.ref !== undefined ? { ref: request.ref } : {}),
		fileIds: staged.map((s) => s.fileId),
	});
	return { staged, uploaded };
}
