import { atom, useAtomValue } from "jotai";
import { lazy } from "react";
import { createPortal } from "react-dom";
import SuspensePlaceHolder from "$/components/SuspensePlaceHolder";
import { globalStore } from "$/states/store";

const AMLLWrapper = lazy(() => import("$/components/AMLLWrapper"));
const containerAtom = atom<HTMLDivElement | null>(null);
const slots = new Set<HTMLDivElement>();
const hostSlots = new Set<HTMLDivElement>();

// Move the portal container itself so a handoff preserves the player instance.
function updatePreview() {
	const target = hostSlots.values().next().value ?? slots.values().next().value;
	const container = globalStore.get(containerAtom);
	if (!target) {
		container?.remove();
		globalStore.set(containerAtom, null);
		return;
	}
	if (container?.parentElement === target) return;
	const node = container ?? document.createElement("div");
	node.style.height = "100%";
	target.appendChild(node);
	globalStore.set(containerAtom, node);
}

function createSlot(queue: Set<HTMLDivElement>) {
	function attach(node: HTMLDivElement | null) {
		if (!node) return;
		queue.add(node);
		updatePreview();
		return () => {
			queue.delete(node);
			updatePreview();
		};
	}
	return function PreviewSlot() {
		return <div ref={attach} style={{ height: "100%" }} />;
	};
}

export const PluginPreview = createSlot(slots);
export const HostPreview = createSlot(hostSlots);

export function PreviewSession() {
	const container = useAtomValue(containerAtom);
	return (
		container &&
		createPortal(
			<SuspensePlaceHolder>
				<AMLLWrapper />
			</SuspensePlaceHolder>,
			container,
		)
	);
}
