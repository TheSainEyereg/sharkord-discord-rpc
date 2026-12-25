import { expect, spyOn, test } from "bun:test";
import { githubUrl, helperReleases, releaseLinks } from "./releases";

test("release links share a cached GitHub request and fall back after API failure", async () => {
	const now = spyOn(Date, "now").mockReturnValue(0);

	const fetcher = spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(Response.json([
			{ tag_name: "0.5.0" },
			{ tag_name: "helper-0.4.0", draft: true },
			{ tag_name: "helper-0.3.0", prerelease: true },
			{ tag_name: "helper-0.2.0" }
		]))
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValueOnce(Response.json([{ tag_name: "helper-0.6.0" }]));

	try {
		const [first, second] = await Promise.all([releaseLinks(), releaseLinks()]);

		expect(first).toEqual({ githubUrl, downloadUrl: `${githubUrl}/releases/tag/helper-0.2.0` });
		expect(second).toEqual(first);
		expect(fetcher).toHaveBeenCalledTimes(1);

		now.mockReturnValue(10 * 60_000);
		expect(await releaseLinks()).toEqual({ githubUrl, downloadUrl: helperReleases });
		expect(await releaseLinks()).toEqual({ githubUrl, downloadUrl: `${githubUrl}/releases/tag/helper-0.6.0` });
		expect(fetcher).toHaveBeenCalledTimes(3);
	} finally {
		now.mockRestore();
		fetcher.mockRestore();
	}
});
