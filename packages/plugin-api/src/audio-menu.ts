import { type AnyNode, parse } from "acorn";
import { fullAncestor, simple } from "acorn-walk";
import type { FunctionPluginManifest } from "./types";

type Node = AnyNode | undefined;

function key(node: AnyNode, computed: boolean) {
	if (!computed && node.type === "Identifier") return node.name;
	if (node.type === "Literal") return String(node.value);
}

function field(node: Node, name: string) {
	if (node?.type !== "ObjectExpression") return;
	for (const prop of node.properties)
		if (prop.type === "Property" && key(prop.key, prop.computed) === name)
			return prop.value;
}

/** Inspect the bundled module without running plugin code. Only menu-reachable commands count. */
export function findAudioMenuCommands(
	code: string,
	manifest: Pick<FunctionPluginManifest, "id" | "contributes">,
): string[] {
	const menus = new Set(
		manifest.contributes?.menus?.map((item) => item.command),
	);
	const tree = parse(code, { ecmaVersion: "latest", sourceType: "module" });
	const handlers = new Map<string, AnyNode>();
	const calls: Extract<AnyNode, { type: "CallExpression" }>[] = [];
	// Minifiers reuse local names. Resolve constants and functions in their lexical scope.
	const scopes = new Map<AnyNode, Map<string, Node>>();
	const parents = new Map<AnyNode, AnyNode>();
	const aliases = new Map<AnyNode, { name: string; owner: Node }>();
	fullAncestor(tree, (node, _, ancestors) => {
		const parent = ancestors.at(-2);
		if (parent) parents.set(node, parent);
		if (node.type === "CallExpression") calls.push(node);
		if (
			node.type !== "VariableDeclarator" &&
			node.type !== "FunctionDeclaration" &&
			node.type !== "FunctionExpression" &&
			node.type !== "ArrowFunctionExpression"
		)
			return;
		const scope = ancestors.findLast(
			(a) =>
				a !== node &&
				(a.type === "Program" ||
					a.type === "BlockStatement" ||
					a.type === "ArrowFunctionExpression"),
		);
		if (!scope) return;
		const bindings = scopes.get(scope) ?? new Map<string, Node>();
		scopes.set(scope, bindings);
		function bind(pattern: AnyNode, value: Node, names: Map<string, Node>) {
			if (pattern.type === "Identifier") names.set(pattern.name, value);
			if (pattern.type === "ObjectPattern")
				for (const prop of pattern.properties) {
					if (prop.type !== "Property" || prop.value.type !== "Identifier")
						continue;
					const name = key(prop.key, prop.computed);
					if (name) aliases.set(prop.value, { name, owner: value });
					names.set(prop.value.name, prop.value);
				}
		}
		if (node.type === "VariableDeclarator")
			bind(node.id, node.init ?? undefined, bindings);
		else {
			if (node.type === "FunctionDeclaration" && node.id)
				bindings.set(node.id.name, node);
			const params = new Map<string, Node>();
			for (const param of node.params) bind(param, undefined, params);
			scopes.set(node, params);
		}
	});

	function resolve(node: Node): Node {
		const seen = new Set<AnyNode>();
		while (node?.type === "Identifier" && !seen.has(node)) {
			seen.add(node);
			const name = node.name;
			let scope = parents.get(node);
			while (scope && !scopes.get(scope)?.has(name)) scope = parents.get(scope);
			if (!scope) break;
			node = scopes.get(scope)?.get(name) ?? node;
		}
		return node;
	}

	function id(input: Node, depth = 0): string | undefined {
		const node = resolve(input);
		if (!node || depth > 16) return;
		// activate({ pluginId, host }) and activate(context) both expose this prefix.
		if (member(node)?.name === "pluginId") return manifest.id;
		if (node.type === "Literal") return String(node.value);
		if (node.type === "BinaryExpression" && node.operator === "+") {
			const a = id(node.left, depth + 1);
			const b = id(node.right, depth + 1);
			if (a !== undefined && b !== undefined) return a + b;
		}
		if (node.type === "TemplateLiteral") {
			let value = node.quasis[0].value.cooked;
			for (const [i, expr] of node.expressions.entries()) {
				const part = id(expr, depth + 1);
				if (part === undefined) return;
				value += part + node.quasis[i + 1].value.cooked;
			}
			return value ?? undefined;
		}
	}

	function member(input: Node) {
		const node = resolve(input);
		if (node?.type === "MemberExpression")
			return { name: key(node.property, node.computed), owner: node.object };
		if (node?.type === "Identifier")
			return aliases.get(node) ?? { name: node.name, owner: undefined };
	}

	function method(input: Node) {
		const property = member(input);
		if (property?.owner)
			return `${member(property.owner)?.name}.${property.name}`;
	}

	for (const call of calls) {
		const api = method(call.callee);
		if (api !== "menus.register" && api !== "commands.register") continue;
		const options = resolve(call.arguments[0]);
		if (api === "menus.register") {
			const command = id(field(options, "command"));
			if (command) menus.add(command);
		} else {
			const command = id(field(options, "id"));
			const handler = field(options, "handler");
			if (command && handler) handlers.set(command, handler);
		}
	}

	const operations = new Set(["audio.fetch", "audio.acquire", "audio.load"]);
	function usesAudio(command: string) {
		const pending: Node[] = [handlers.get(command)];
		const visited = new Set<AnyNode>();
		while (pending.length) {
			const fn = resolve(pending.pop());
			if (!fn || visited.has(fn)) continue;
			if (operations.has(method(fn) ?? "")) return true;
			if (
				fn.type !== "FunctionExpression" &&
				fn.type !== "ArrowFunctionExpression" &&
				fn.type !== "FunctionDeclaration"
			)
				continue;
			visited.add(fn);
			let found = false;
			simple(fn.body, {
				CallExpression(call) {
					const api = method(call.callee);
					if (operations.has(api ?? "")) found = true;
					else if (api === "commands.execute")
						pending.push(handlers.get(id(call.arguments[0]) ?? ""));
					else pending.push(call.callee);
				},
			});
			if (found) return true;
		}
		return false;
	}
	return [...menus].filter(usesAudio);
}
