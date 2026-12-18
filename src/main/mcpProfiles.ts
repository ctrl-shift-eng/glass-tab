// MCP's browser profiles (profiles.ts, profileChromes.ts): listed, made, started and stopped. Each profile is a
// Chrome of its own with its own cookies, so one site can be signed in as two accounts side by side. There is no
// delete here: a profile's folder is removed by hand.

import { z } from "zod";
import type { Maker, Tool } from "./mcpTools.js";
import type { ProfileState, StopReason } from "./profileChromes.js";
import { DEFAULT_PROFILE, PROFILE_ID } from "./profiles.js";

/** A profile's id, as the tools take it. */
export const profileId = z
	.string()
	.regex(PROFILE_ID)
	.describe(
		"A browser profile's id, from list_profiles: default (the built-in one) or one made with create_profile.",
	);

/** A profile as list_profiles answers it. */
export interface ProfileRow {
	id: string;
	label?: string;
	builtIn: boolean;
	createdAt?: string;
	state: ProfileState;
	error?: string;
	stopReason?: StopReason;
	/** Its tabs, attached or not. */
	tabs: number;
}

/** What the tools need of the profiles (profiles.ts, profileChromes.ts). */
export interface ProfilesPort {
	/** Every profile, `default` first. */
	list(): Array<ProfileRow>;
	/** Adds a profile to the registry; throws on a bad or taken id. */
	create(id: string, label?: string): void;
	/** Starts its Chrome, or attaches to it, and takes its tabs. */
	start(id: string): Promise<unknown>;
	/** Quits an extra profile's Chrome: true when none is left on it. */
	stop(id: string): Promise<boolean>;
}

export function profileTools(tool: Maker, profiles: ProfilesPort): Array<Tool> {
	function row(id: string): ProfileRow {
		const found = profiles.list().find((p) => p.id === id);
		if (!found) throw new Error(`profile-not-found: no profile ${id}; list_profiles lists them`);
		return found;
	}

	return [
		tool(
			"list_profiles",
			"GlassTab's browser profiles. Each is a Chrome of its own with its own cookies, logins and site data, so a site can be signed in as a different account in each. default is the built-in one, where every tab opens unless a profile is named. Each one's id, label, builtIn, createdAt, state (stopped, starting, running, error), error, stopReason (manual, idle, exited) and tabs (how many). An extra profile unused for 30 minutes is stopped; its tabs come back when it starts again.",
			{},
			async () => ({ profiles: profiles.list() }),
			"read",
		),
		tool(
			"create_profile",
			"Make a new browser profile: a Chrome of its own, with cookies and logins apart from every other profile's. It is not started: open_tab with its profile starts it (or start_profile). A person signs in to a site in it once, by hand, in the window. Returns the profile as list_profiles lists it.",
			{
				id: profileId.describe(
					"The new profile's id: 1 to 32 of a-z, 0-9 and -, starting with a letter or digit (work). Not default.",
				),
				label: z.string().max(200).optional().describe("A name a person reads. One line."),
			},
			async (a) => {
				profiles.create(a.id, a.label);
				return { profile: row(a.id) };
			},
			"write",
		),
		tool(
			"start_profile",
			"Start a browser profile's Chrome, or attach to the one running on it, and reopen the tabs it had. One in error is tried again. open_tab with a profile starts it too, so this is rarely needed.",
			{ id: profileId },
			async (a) => {
				row(a.id);
				await profiles.start(a.id);
				return { profile: row(a.id) };
			},
			"external",
		),
		tool(
			"stop_profile",
			`Quit an extra browser profile's Chrome. Its tabs stay listed, detached, and reopen when it starts again. Stop only a profile you started, once its work is done; never one a person is using. ${DEFAULT_PROFILE} is never stopped here: it stops with \`glasstab stop --close-browser\`. closed false: its Chrome did not quit in time.`,
			{ id: profileId },
			async (a) => {
				if (a.id === DEFAULT_PROFILE)
					throw new Error(
						`refused: the ${DEFAULT_PROFILE} profile stops only with \`glasstab stop --close-browser\``,
					);
				row(a.id);
				const closed = await profiles.stop(a.id);
				return { profile: row(a.id), closed };
			},
			"write",
		),
	];
}
