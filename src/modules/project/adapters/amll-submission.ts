import { LyricSubmissionService } from "$/application/project";
import { exportTTMLDocument } from "$/modules/ttml-processor";
import { FetchHttpClient } from "$/platform/network/FetchHttpClient";
import { extensionRegistry } from "$/plugins/adapters/extension-host";

export const amllSubmissionService = new LyricSubmissionService(
	{
		generate(document) {
			return exportTTMLDocument(document, extensionRegistry.localizedTtmlEnabled);
		},
	},
	new FetchHttpClient(),
	{
		uploadEndpoint: "https://amll-ttml-db.stevexmh.com/api/upload",
		issueEndpoint: "https://github.com/amll-dev/amll-ttml-lyrics/issues/new",
	},
);
