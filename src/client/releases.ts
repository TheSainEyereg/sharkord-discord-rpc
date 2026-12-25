import { actions } from "@sharkord/plugin-sdk/client";
import { useEffect, useState } from "react";

type ReleaseLinks = { githubUrl: string; downloadUrl: string };

export function useReleaseLinks() {
	const [links, setLinks] = useState<ReleaseLinks>();

	useEffect(() => {
		const controller = new AbortController();

		async function load() {
			try {
				const response = await actions.fetchPluginRoute("sharkord-rpc", "/releases", { signal: controller.signal });

				if (response.ok && !controller.signal.aborted) {
					const result: ReleaseLinks = await response.json();

					if (!controller.signal.aborted)
						setLinks(result);
				}
			} catch {
				// Links are unavailable while the plugin server cannot be reached.
			}
		}

		void load();

		return () =>
			controller.abort();
	}, []);

	return links;
}
