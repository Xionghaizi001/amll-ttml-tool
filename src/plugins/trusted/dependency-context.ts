import { dependencyOrder, missingDependencies, unavailableDependency, type DependencyNode } from "./dependencies";

export interface InstalledDependencyNode extends DependencyNode {
	contributes?: import("@amll-ttml-tool/plugin-api").FunctionContributions;
	enabled: boolean;
	/** Runtime readiness is stricter than the persisted enabled switch. */
	ready: boolean;
}

const sources = new Map<string, () => InstalledDependencyNode[]>();
export function registerDependencySource(name: string, source: () => InstalledDependencyNode[]) {
	sources.set(name, source);
}
export function installedDependencyNodes(): InstalledDependencyNode[] {
	return [...sources.values()].flatMap((source) => source());
}
export function checkDependencyGraph(node: DependencyNode): void {
	const nodes = installedDependencyNodes().filter((entry) => entry.id !== node.id);
	dependencyOrder([...nodes, { ...node, enabled: true, ready: false }], (id) => id === node.id || nodes.some((entry) => entry.id === id && entry.enabled));
}
function isDependencyReady(id: string, nodes: readonly InstalledDependencyNode[], path = new Set<string>()): boolean {
	const target = nodes.find((entry) => entry.id === id);
	if (!target?.enabled || !target.ready || path.has(id)) return false;
	if (target.dependencyFailureMode === "partial") return true;
	const next = new Set(path).add(id);
	return missingDependencies(target, nodes, (targetId) => isDependencyReady(targetId, nodes, next)).length === 0;
}

export function getUnavailableDependencies(node: DependencyNode, nodes = installedDependencyNodes()) {
	return missingDependencies(node, nodes, (id) => isDependencyReady(id, nodes));
}

export function getCommandDependency(
	node: DependencyNode,
	commandId: string,
	nodes = installedDependencyNodes(),
	ownerId?: string,
) {
	const dependency = node.dependencies?.filter(({ id }) => ownerId ? id === ownerId : commandId.startsWith(`${id}.`))
		.sort((a, b) => b.id.length - a.id.length)[0];
	if (!dependency) return;
	return unavailableDependency(dependency, nodes.find((target) => target.id === dependency.id), (id) => isDependencyReady(id, nodes));
}

export function dependencyGraphError(node: DependencyNode): string | null {
	try {
		checkDependencyGraph(node);
		return null;
	} catch (error) {
		return String(error instanceof Error ? error.message : error);
	}
}

export function checkDependencyActivation(node: DependencyNode): string | null {
	const graphError = dependencyGraphError(node);
	if (graphError || node.dependencyFailureMode === "partial") return graphError;
	const missing = getUnavailableDependencies(node);
	return missing.length ? `缺少依赖：${missing.map(({ id, version }) => `${id} (${version})`).join(", ")}` : null;
}
