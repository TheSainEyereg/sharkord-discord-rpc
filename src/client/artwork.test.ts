import { afterEach, expect, spyOn, test } from "bun:test";
import { applicationIcon, assetUrl, clearArtwork, loadArtwork, setArtworkProxy, syncImages } from "./artwork";

afterEach(clearArtwork);

test("Discord portal keys resolve to CDN IDs once per application", async () => {
	const app = "1412070858389717093";
	const icon = "567962582ca66956442904530b7e4e9a";

	const activity = {
		application_id: app,
		type: 0,
		name: "R.E.P.O.",
		created_at: 1,
		assets: { large_image: "taxman", small_image: "level_shop" }
	};

	const request = spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(Response.json({ icon }))
		.mockResolvedValueOnce(Response.json([
			{ name: "taxman", id: "1412346412414533652" },
			{ name: "level_shop", id: "1412346410610724866" }
		]));

	const redraw = () =>
		undefined;

	try {
		expect(assetUrl(app, "taxman")).toBeUndefined();
		await Promise.all([loadArtwork(activity, redraw), loadArtwork(activity, redraw)]);
		await loadArtwork(activity, redraw);
		expect(request).toHaveBeenCalledTimes(2);
		expect(request.mock.calls[1][0]).toBe(`https://discord.com/api/v10/oauth2/applications/${app}/assets`);
		expect(assetUrl(app, "taxman")).toBe(`https://cdn.discordapp.com/app-assets/${app}/1412346412414533652.png`);
		expect(assetUrl(app, "LEVEL_SHOP")).toBe(`https://cdn.discordapp.com/app-assets/${app}/1412346410610724866.png`);
		expect(assetUrl(app, "unknown")).toBeUndefined();
		expect(applicationIcon(app)).toBe(`https://cdn.discordapp.com/app-icons/${app}/${icon}.png`);
	} finally {
		request.mockRestore();
	}
});

test("unmount discards late icon responses for detected games", async () => {
	const app = "1506330530394804254";

	const request = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
		icon: "cd99a5e3c87794f2ea7c45bb26b24490"
	}));

	try {
		const loaded = loadArtwork({ application_id: app, name: "Casualties Unknown", type: 0, created_at: 1 }, () =>
			undefined);

		clearArtwork();
		await loaded;
		expect(request).toHaveBeenCalledTimes(1);
		expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
		expect(applicationIcon(app)).toBeUndefined();
	} finally {
		request.mockRestore();
	}
});

test("the shared artwork loader proxies Discord images and metadata, then releases blob URLs", async () => {
	const activity = {
		name: "Game", type: 0, created_at: 1, application_id: "123",
		assets: { large_image: "key", small_image: "mp:external/image.png?size=64" }
	};

	const requests: string[] = [];
	const direct = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Discord blocked"));
	const revoke = spyOn(URL, "revokeObjectURL");

	setArtworkProxy(async (path) => {
		const resource = new URL(path, "https://test.local").searchParams.get("resource")!;

		requests.push(resource);

		if (resource.endsWith("/rpc"))
			return Response.json({ icon: "0123456789abcdef0123456789abcdef" });

		if (resource.endsWith("/assets"))
			return Response.json([{ name: "key", id: "456" }]);

		return new Response(new Blob(["image"], { type: "image/png" }));
	});

	try {
		await loadArtwork(activity, () => {});

		const done = Promise.withResolvers<void>();
		let received = 0;

		syncImages([[activity], [activity]], () => {
			if (++received === 3)
				done.resolve();
		});
		await done.promise;

		expect(requests).toHaveLength(5);
		expect(requests).toContain("cdn/app-assets/123/456.png");
		expect(requests).toContain("media/external/image.png?size=64");
		expect(requests).toContain("cdn/app-icons/123/0123456789abcdef0123456789abcdef.png");
		expect(applicationIcon("123")).toStartWith("blob:");
		expect(assetUrl("123", "key")).toStartWith("blob:");
		expect(assetUrl("123", "https://example.com/image")).toBe("https://example.com/image");
		expect(direct).not.toHaveBeenCalled();

		syncImages([], () => {});
		expect(revoke).toHaveBeenCalledTimes(3);
		expect(applicationIcon("123")).toBeUndefined();
		setArtworkProxy();
		expect(assetUrl("123", "456")).toBe("https://cdn.discordapp.com/app-assets/123/456.png");
	} finally {
		direct.mockRestore();
		revoke.mockRestore();
	}
});
