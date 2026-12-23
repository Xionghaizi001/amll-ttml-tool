import { findAudioMenuCommands } from "@amll-ttml-tool/plugin-api";
import { expect, it } from "vitest";

it("checks manifest menus and resolves helper calls and aliased SDK methods", () => {
	const code = `
		function request(host) {
			const { acquire: run } = host.audio;
			return run?.({});
		}
		export function activate({host, pluginId: prefix}) {
			const { commands: c } = host;
			c.register({id: prefix + ".source", handler() { return request(host) }});
		}
	`;
	expect(
		findAudioMenuCommands(code, {
			id: "test",
			contributes: { menus: [{ command: "test.source", menu: "menu.file" }] },
		}),
	).toEqual(["test.source"]);
});

it("separates internal audio commands from menus, including forwarded commands", () => {
	const code = `
		export function activate({host}) {
			const id = "test.internal";
			host.commands.register({id, handler: () => host.audio.fetch({})});
			host.commands.register({id:"test.info", handler: () => host.audio.getState()});
			host.commands.register({id:"test.forward", handler: () => host.commands.execute(id)});
			host.audio.registerProvider(provider);
			host.menus.register({menu:"menu.tool", command:"test.info"});
		}
	`;
	expect(findAudioMenuCommands(code, { id: "test" })).toEqual([]);
	expect(
		findAudioMenuCommands(code, {
			id: "test",
			contributes: {
				menus: [{ command: "test.forward", menu: "context.lyricLine" }],
			},
		}),
	).toEqual(["test.forward"]);
});
