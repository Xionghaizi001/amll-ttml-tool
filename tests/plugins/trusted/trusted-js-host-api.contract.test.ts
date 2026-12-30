import { runHostContractTests } from "@amll-ttml-tool/plugin-api/testing";
import {
	createTrustedJsHostUnderTest,
	MockTrustedJsHost,
} from "@amll-ttml-tool/plugin-sdk-js/testing";
import { describe, expect, it } from "vitest";
import { createRealTrustedHost } from "./real-host-fixture";

/**
 * Third contract implementation: the real trusted-js host (SDK surface over
 * EditorDocumentService + PluginDocumentGateway + ExtensionRegistry) answers
 * the same document suite as the SDK
 * mock. All four passing identically is the v1-freeze gate for the tier.
 */
runHostContractTests(() => {
	const fixture = createRealTrustedHost({ pluginId: "contract.trusted" });
	return createTrustedJsHostUnderTest(fixture.host, {
		undo: () => fixture.service.undo() !== undefined,
	});
});

describe.each(["real", "mock"])("%s host.models", (implementation) => {
	function create(allowed: boolean) {
		const options = {
			pluginId: "contract.models",
			capabilities: allowed ? (["models.inference"] as const) : [],
		};
		if (implementation === "mock") return new MockTrustedJsHost(options);
		const { host, handle, scope } = createRealTrustedHost(options);
		return {
			models: host.models,
			dispose() {
				handle.dispose();
				scope.dispose();
			},
		};
	}

	it.each([false, true])(
		"checks permission before platform support (granted=%s)",
		async (allowed) => {
			const host = create(allowed);
			const { models } = host;
			await expect(models.getRuntimeInfo()).resolves.toMatchObject(
				allowed
					? { ok: true, value: { available: false } }
					: { ok: false, error: { code: "permission-denied" } },
			);
			for (const call of [
				models.list(),
				models.promptImport(),
				models.openTensorSession("a"),
				models.openTextSession("b"),
				models.openEmbeddingSession("c"),
			]) {
				const result = await call;
				if (result.ok) throw new Error("Unexpected model access");
				expect(result.error.code).toBe("permission-denied");
				expect(result.error.data).toEqual(
					allowed ? { modelCode: "unsupported-platform" } : undefined,
				);
			}
			host.dispose();
			if (allowed) {
				await expect(models.list()).resolves.toMatchObject({
					ok: false,
					error: { code: "cancelled" },
				});
			}
		},
	);
});
