/** Direct child value spans in already validated JSON, with comments and
 * trailing commas blanked (not removed). Skip nested values as a unit so a
 * matching string inside options, another plugin or a comment is never edited. */
function childSpans(json, start) {
	const tokens = /"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g;
	tokens.lastIndex = start + 1;
	const children = new Map();
	const object = json[start] === "{";
	let depth = 0;
	let key;
	let from;
	let end;
	for (let token; (token = tokens.exec(json));) {
		const text = token[0];
		if (!depth && (text === "," || text === "}" || text === "]")) {
			if (from !== undefined) children.set(key ?? children.size, { start: from, end });
			if (text !== ",") break;
			key = from = undefined;
			continue;
		}
		if (object && key === undefined) {
			key = JSON.parse(text);
			continue;
		}
		if (text === ":") continue;
		from ??= token.index;
		end = tokens.lastIndex;
		if (text === "{" || text === "[") depth++;
		if (text === "}" || text === "]") depth--;
	}
	return children;
}

/** Update changes only specifier strings. V2 install can also append missing
 * registrations and a schema without reserializing the surrounding JSONC. */
export function editDesktopConfig(content, json, lists, schema) {
	const start = json.search(/\S/);
	const root = childSpans(json, start);
	const edits = [];
	const fields = [];
	for (const { key, changes, additions } of lists) {
		const list = root.get(key);
		if (!list) {
			fields.push(`${JSON.stringify(key)}: ${JSON.stringify(additions)}`);
			continue;
		}
		if (json[list.start] !== "[") throw new Error(`Expected a ${key} array for Desktop registration.`);
		const entries = childSpans(json, list.start);
		for (const [index, target] of changes) {
			const entry = entries.get(index);
			const type = json[entry.start];
			const span = type === '"' ? entry : childSpans(json, entry.start).get(type === "[" ? 0 : "package");
			edits.push({ ...span, text: JSON.stringify(target) });
		}
		if (additions.length) {
			const at = entries.get(entries.size - 1)?.end ?? list.start + 1;
			const text = additions.map((entry) => JSON.stringify(entry)).join(", ");
			edits.push({ start: at, end: at, text: (entries.size ? ", " : "") + text });
		}
	}
	if (schema) {
		if (root.has("$schema")) edits.push({ ...root.get("$schema"), text: JSON.stringify(schema) });
		else fields.push(`"$schema": ${JSON.stringify(schema)}`);
	}
	if (fields.length) {
		edits.push({ start: start + 1, end: start + 1, text: fields.join(", ") + (root.size ? ", " : "") });
	}
	for (const edit of edits.sort((a, b) => b.start - a.start)) {
		content = content.slice(0, edit.start) + edit.text + content.slice(edit.end);
	}
	return content;
}
