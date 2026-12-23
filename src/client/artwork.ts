import type { PublicActivity } from "./display";

type Artwork = {
	icon?: string;
	images: Map<string, string>;
};

const cache = new Map<string, Artwork>();
const pending = new Map<string, AbortController>();
const expires = new Map<string, number>();
const validId = /^\d{1,32}$/;

export function assetUrl(app?: string, image?: string) {
	if (!image)
		return;

	if (/^https:\/\//i.test(image))
		return image;

	if (image.startsWith("mp:"))
		return `https://media.discordapp.net/${image.slice(3)}`;

	if (!app || !validId.test(app))
		return;

	const id = cache.get(app)?.images.get(image.toLowerCase()) ?? image;

	if (validId.test(id))
		return `https://cdn.discordapp.com/app-assets/${app}/${id}.png`;
}

export function applicationIcon(app?: string) {
	return app ? cache.get(app)?.icon : undefined;
}

async function lookup(path: string, apply: (data: unknown) => void, redraw: () => void) {
	if (pending.has(path) || (expires.get(path) ?? 0) > Date.now())
		return;

	const controller = new AbortController();
	const { signal } = controller;

	pending.set(path, controller);

	try {
		const response = await fetch(`https://discord.com/api/v10/${path}`, {
			credentials: "omit",
			referrerPolicy: "no-referrer",
			signal: AbortSignal.any([signal, AbortSignal.timeout(8000)])
		});

		if (!response.ok)
			throw new Error(String(response.status));

		const data: unknown = await response.json();

		if (!signal.aborted) {
			apply(data);
			expires.set(path, Date.now() + 3600000);
			redraw();
		}
	} catch {
		// Keep the type icon when Discord is unavailable. Retry on a later update.
		if (!signal.aborted)
			expires.set(path, Date.now() + 60000);
	} finally {
		if (!signal.aborted)
			pending.delete(path);
	}
}

export async function loadArtwork(activity: PublicActivity, redraw: () => void) {
	const { application_id: app, assets } = activity;

	if (!app || !validId.test(app))
		return;

	const art = cache.get(app) ?? { images: new Map<string, string>(), icon: undefined };

	cache.set(app, art);

	const application = lookup(`applications/${app}/rpc`, (data) => {
		const icon = (data as { icon?: string })?.icon;

		if (icon && /^[a-f0-9]{32}$/i.test(icon))
			art.icon = `https://cdn.discordapp.com/app-icons/${app}/${icon}.png`;
	}, redraw);

	const needsKeys = [assets?.large_image, assets?.small_image].some((image) =>
		image && !validId.test(image) && !/^(https:\/\/|mp:)/i.test(image));

	if (!needsKeys)
		return application;

	const images = lookup(`oauth2/applications/${app}/assets`, (data) => {
		if (!Array.isArray(data))
			return;

		art.images.clear();

		for (const item of data)
			if (typeof item?.name === "string" && validId.test(item.id))
				art.images.set(item.name.toLowerCase(), item.id);
	}, redraw);

	await Promise.all([application, images]);
}

export function clearArtwork() {
	for (const controller of pending.values())
		controller.abort();

	pending.clear();
	cache.clear();
	expires.clear();
}
