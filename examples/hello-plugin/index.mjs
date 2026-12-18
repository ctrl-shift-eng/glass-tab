// A minimal GlassTab page plugin: one action that reads the tab it runs on (its title, headings and a short
// summary) and saves them to the item store as a Markdown note and a JSON file.
//
// It is plain ESM with no build step and no imports. GlassTab does not load it on its own: copy this folder to
// `~/.glasstab/plugins/hello-plugin/`, or start GlassTab with `--plugins-dir <path to examples>`.

/** The script run in the plugin's isolated world of the page: it reads, it never changes the page. */
function readPage(maxHeadings) {
	return `(() => {
		const headings = [...document.querySelectorAll("h1, h2, h3")]
			.slice(0, ${Number(maxHeadings)})
			.map((h) => ({ level: Number(h.tagName.slice(1)), text: (h.textContent || "").trim().slice(0, 200) }))
			.filter((h) => h.text.length > 0);
		const description = document.querySelector('meta[name="description"]')?.getAttribute("content") || "";
		const text = (description || document.body?.innerText || "").replace(/\\s+/g, " ").trim();
		return { title: document.title, url: location.href, headings, summary: text.slice(0, 500) };
	})()`;
}

/** The page as a short Markdown note. */
function markdown(page) {
	const lines = [`# ${page.title || page.url}`, "", page.url, ""];
	if (page.summary) lines.push(page.summary, "");
	if (page.headings.length > 0) {
		lines.push("## Headings", "");
		for (const h of page.headings) lines.push(`${"  ".repeat(h.level - 1)}- ${h.text}`);
		lines.push("");
	}
	return lines.join("\n");
}

/** @type {import("glasstab/plugin").PagePlugin} */
const plugin = {
	id: "hello-plugin",
	name: "Hello plugin",
	description: "Reads a page's title, headings and summary, and saves them as an item.",
	version: "0.1.0",
	// No `matches`: it runs on any http or https page.
	actions: {
		collect_headings: {
			title: "Collect headings",
			description:
				"Reads the tab's title, its h1 to h3 headings and a short summary, and saves them to the item store.",
			input: {
				fields: {
					url: {
						type: "string",
						title: "Address to open first",
						description: "Optional. When given, the tab goes there before it is read.",
						maxLength: 2000,
					},
					maxHeadings: {
						type: "number",
						title: "Most headings to keep",
						minimum: 1,
						maximum: 200,
						default: 50,
					},
				},
			},
			async run(context, input) {
				if (typeof input.url === "string" && input.url.length > 0) {
					context.progress(1, "open the address");
					await context.act.goto(input.url);
				}
				context.progress(2, "wait for the page");
				await context.act.waitFor({ css: "body" }, 10_000);
				context.progress(3, "read the title and headings");
				const page = await context.page.evaluate(readPage(input.maxHeadings));
				if (context.signal.aborted) return { note: "stopped before saving" };
				context.progress(4, "save the item");
				const saved = await context.items.save({
					collection: { id: "pages", title: "Pages" },
					kind: "files",
					title: page.title || page.url,
					sourceUrl: page.url,
					files: [
						{ path: "summary.md", text: markdown(page) },
						{ path: "page.json", text: `${JSON.stringify(page, null, "\t")}\n` },
					],
					main: "summary.md",
					meta: { headings: String(page.headings.length) },
				});
				context.log(`saved ${saved.id}`);
				return { items: [saved.id], title: page.title, headings: page.headings.length };
			},
		},
	},
};

export default plugin;
