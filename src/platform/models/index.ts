import { isTauri } from "@tauri-apps/api/core";
import { tauriModelRuntime } from "./TauriModelRuntime";
import { unsupportedModelRuntime } from "./UnsupportedModelRuntime";

export {
	getModelAcceleration,
	setModelAcceleration,
} from "./TauriModelRuntime";

export const isModelDesktop = isTauri();
export const modelRuntime = isModelDesktop
	? tauriModelRuntime
	: unsupportedModelRuntime;
