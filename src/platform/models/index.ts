import { isTauri } from "@tauri-apps/api/core";
import { tauriModelRuntime } from "./TauriModelRuntime";
import { unsupportedModelRuntime } from "./UnsupportedModelRuntime";

export const modelRuntime = isTauri()
	? tauriModelRuntime
	: unsupportedModelRuntime;
