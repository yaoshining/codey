// Clarify results from Pi's built-in discovery without changing its tool loadout.
const builtinPaths = new Set(["builtin:tool-search", "<builtin:tool-search>"]);
const exactNames = /^[a-z0-9_-]+(?:[\s,]+[a-z0-9_-]+)*$/i;

export default function toolSearchStatus(pi) {
	pi.on("tool_result", (event) => {
		if (event.toolName !== "tool_search" || event.isError || !Array.isArray(event.details?.loaded)) return;

		const query = typeof event.input.query === "string" ? event.input.query.trim() : "";
		if (!exactNames.test(query)) return;

		const tools = pi.getAllTools();
		if (!tools.some((tool) => tool.name === "tool_search" && builtinPaths.has(tool.sourceInfo?.path))) return;
		const names = new Set(query.split(/[\s,]+/));
		const active = new Set(pi.getActiveTools());
		const newlyLoaded = new Set(event.details.loaded);
		const alreadyLoaded = tools.filter(({ name, exposure }) => {
			if (exposure !== "deferred" || !active.has(name) || newlyLoaded.has(name)) return false;
			// Models can ask for an MCP tool by its qualified name or by the server's short name.
			const shortName = /^mcp__.+?__(.+)$/.exec(name)?.[1];
			return names.has(name) || (shortName !== undefined && names.has(shortName));
		}).map(({ name }) => name);
		if (alreadyLoaded.length === 0) return;

		const status = {
			type: "text",
			text: `Already loaded in this session: ${alreadyLoaded.join(", ")}. These tools do not need to be loaded again. Tool search only ranks tools that were not loaded yet.`,
		};
		return {
			// When nothing else loaded, replace the misleading "No matching tools found."
			content: newlyLoaded.size === 0 ? [status] : [status, ...event.content],
		};
	});
}
