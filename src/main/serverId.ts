// The daemon's lasting identity: a random id made once in the data folder (`<home>/server-id`) and kept for good,
// so a caller can tell this daemon from another one (another data folder, another machine) across restarts.

import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";

/** A daemon id: `gt-` and 24 hex digits. */
export const SERVER_ID = /^gt-[0-9a-f]{24}$/;

/** The file it is kept in, in the data folder. */
export const SERVER_ID_FILE = "server-id";

function readId(file: string): string | null {
	try {
		return readFileSync(file, "utf8").trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/**
 * The daemon's id: the one in `<home>/server-id`, or a new one written there first (created exclusively and
 * fsynced, so two starts never write two). Throws when the file is there but holds no valid id.
 */
export function serverIdentity(state: string): string {
	const file = join(state, SERVER_ID_FILE);
	let id = readId(file);
	if (id === null) {
		const made = `gt-${randomBytes(12).toString("hex")}`;
		try {
			const fd = openSync(file, "wx", 0o600);
			try {
				writeSync(fd, `${made}\n`);
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			id = made;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			id = readId(file);
		}
	}
	if (!id || !SERVER_ID.test(id))
		throw new Error(
			`${file} holds no valid daemon id (gt- and 24 hex digits); restore the file, or remove it to start a new identity`,
		);
	return id;
}
