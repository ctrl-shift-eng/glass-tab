// A web page's accessibility tree, as the outline an agent reads (`read_browser_snapshot`).
// Pure: the Chrome DevTools Protocol's nodes in, text out. The host fetches
// the nodes (src/main/pageControl.ts).
//
//   - heading "Sign in" [level=1] [ref=k3.2.1]
//   - textbox "Email" [focused] value="a@b.c" [ref=k3.2.2]
//   - button "Next" [ref=k3.2.3]
//
// Wrappers with no name of their own (generic, none) give way to their children,
// text that only repeats its parent's name is left out, and every element a person
// could point at gets a ref.

/** As `Accessibility.getFullAXTree` returns it, as far as this file reads it. */
export type AXValue = { type?: string; value?: unknown };
export type AXNode = {
	nodeId: string;
	ignored?: boolean;
	role?: AXValue;
	name?: AXValue;
	value?: AXValue;
	properties?: Array<{ name: string; value: AXValue }>;
	childIds?: Array<string>;
	parentId?: string;
	backendDOMNodeId?: number;
};

export type FrameTree = {
	/** Shown in the frame's heading. The main frame has none. */
	url?: string;
	nodes: Array<AXNode> | null;
	/** Why `nodes` is null. */
	error?: string;
	/** Hands out the frame's refs: same element, same ref, for as long as its document lasts. */
	ref(backendNodeId: number): string;
	/** The element's value must not be shown (a password field). */
	secret?(backendNodeId: number): boolean;
};

export type Outline = {
	text: string;
	truncated: boolean;
	omitted: number;
	uninspected: Array<string>;
};

/** Containers that say nothing themselves: their children take their place unless they have a name. */
const WRAPPERS = new Set([
	"generic",
	"none",
	"GenericContainer",
	"Section",
	"group",
	"LabelText",
	"MenuListPopup",
	"LayoutTable",
	"LayoutTableRow",
	"LayoutTableCell",
]);
const HIDDEN = new Set(["InlineTextBox", "LineBreak"]);
const TEXT = new Set(["StaticText", "text"]);
const STATES = [
	"checked",
	"pressed",
	"expanded",
	"selected",
	"disabled",
	"focused",
	"required",
	"readonly",
	"invalid",
	"modal",
];
const VALUED = new Set([
	"textbox",
	"searchbox",
	"combobox",
	"spinbutton",
	"slider",
	"TextField",
	"textField",
]);
const FIELDS = new Set(["textbox", "searchbox", "TextField", "textField"]);
const NAME_MAX = 200;
const VALUE_MAX = 200;

function str(v: AXValue | undefined): string {
	return v?.value === undefined || v.value === null ? "" : String(v.value);
}

function quote(s: string, max: number): string {
	const one = s.replace(/\s+/g, " ").trim();
	const cut = one.length > max ? `${one.slice(0, max)}…` : one;
	return JSON.stringify(cut);
}

/**
 * The outline of a page's frames, main frame first. Stops adding lines past `maxLength` characters and counts
 * what it left out.
 */
export function outline(frames: Array<FrameTree>, maxLength: number): Outline {
	const lines: Array<string> = [];
	let length = 0;
	let omitted = 0;
	const uninspected: Array<string> = [];
	let canvases = 0;
	const push = (line: string) => {
		if (length + line.length + 1 > maxLength) {
			omitted++;
			return;
		}
		lines.push(line);
		length += line.length + 1;
	};

	frames.forEach((frame, i) => {
		const base = i === 0 ? 0 : 1;
		if (i > 0) push(`- frame ${quote(frame.url ?? "", 500)}:`);
		if (!frame.nodes) {
			uninspected.push(`frame ${frame.url ?? "(main)"}: ${frame.error ?? "not readable"}`);
			if (i > 0) push("  - (not inspected)");
			return;
		}
		const byId = new Map(frame.nodes.map((n) => [n.nodeId, n]));
		const root = frame.nodes.find((n) => !n.parentId || !byId.has(n.parentId));
		if (!root) return;
		const seen = new Set<string>();
		const visit = (node: AXNode, depth: number, parentName: string) => {
			if (seen.has(node.nodeId)) return;
			seen.add(node.nodeId);
			const role = str(node.role);
			const name = str(node.name);
			const children = (node.childIds ?? [])
				.map((id) => byId.get(id))
				.filter((n) => n !== undefined);
			const descend = (d: number, pname: string) => {
				for (const child of children) visit(child, d, pname);
			};
			if (HIDDEN.has(role)) return;
			if (role === "Canvas" || role === "canvas") canvases++;
			const isRoot = node === root;
			const quiet = node.ignored || isRoot || (WRAPPERS.has(role) && !name.trim());
			if (quiet) return descend(depth, isRoot ? name : parentName);
			if (TEXT.has(role)) {
				const text = name.trim();
				if (text && text !== parentName.trim())
					push(`${"  ".repeat(depth + base)}- text ${quote(text, NAME_MAX)}`);
				return;
			}
			let line = `${"  ".repeat(depth + base)}- ${role}`;
			if (name.trim()) line += ` ${quote(name, NAME_MAX)}`;
			for (const p of node.properties ?? []) {
				if (!STATES.includes(p.name)) continue;
				const v = p.value?.value;
				if (v === false || v === undefined || v === "false") continue;
				line += v === true || v === "true" ? ` [${p.name}]` : ` [${p.name}=${String(v)}]`;
			}
			const level = node.properties?.find((p) => p.name === "level")?.value?.value;
			if (level !== undefined) line += ` [level=${String(level)}]`;
			const value = str(node.value);
			if (VALUED.has(role) && value) {
				const hidden =
					node.backendDOMNodeId !== undefined && !!frame.secret?.(node.backendDOMNodeId);
				line += hidden ? " value=[redacted]" : ` value=${quote(value, VALUE_MAX)}`;
			}
			if (node.backendDOMNodeId !== undefined) line += ` [ref=${frame.ref(node.backendDOMNodeId)}]`;
			push(line);
			// A text field's children are its text again, already shown as its value (or hidden, for a password).
			if (!FIELDS.has(role)) descend(depth + 1, name);
		};
		visit(root, 0, "");
	});
	if (canvases > 0)
		uninspected.push(
			`${canvases} canvas element${canvases === 1 ? "" : "s"}: drawn, not described; use a screenshot and x/y`,
		);
	return { text: lines.join("\n"), truncated: omitted > 0, omitted, uninspected };
}
