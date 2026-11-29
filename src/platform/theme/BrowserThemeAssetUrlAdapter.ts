import type { ThemePackageAssetV0 } from "@amll-ttml-tool/plugin-api";
import type { ThemeAssetUrlPort } from "$/kernel/theme";
import { base64ToBytes } from "../resources/base64";

/** Decodes packaged base64 assets into local Blob object URLs. */
export class BrowserThemeAssetUrlAdapter implements ThemeAssetUrlPort {
	create(asset: ThemePackageAssetV0): string {
		return URL.createObjectURL(
			new Blob([base64ToBytes(asset.data)], { type: asset.mime }),
		);
	}

	revoke(url: string): void {
		URL.revokeObjectURL(url);
	}
}
