import { actions } from "@sharkord/plugin-sdk/client";
import { useEffect, useState } from "react";
import { helperReleases } from "../releases";

export function useHelperDownloadUrl() {
	const [downloadUrl, setDownloadUrl] = useState(helperReleases);

	useEffect(() => {
		const controller = new AbortController();

		async function load() {
			try {
				const response = await actions.fetchPluginRoute("sharkord-rpc", "/releases", { signal: controller.signal });

				if (response.ok && !controller.signal.aborted) {
					const result: { downloadUrl: string | null } = await response.json();

					if (!controller.signal.aborted && result.downloadUrl)
						setDownloadUrl(result.downloadUrl);
				}
			} catch {
				// The fallback releases page is already on the button.
			}
		}

		void load();

		return () =>
			controller.abort();
	}, []);

	return downloadUrl;
}
