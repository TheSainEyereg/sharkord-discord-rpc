import type { PublicActivity } from "./display";

type Artwork = {
	icon?: string;
	images: Map<string, string>;
};

const cache = new Map<string, Artwork>();
const pending = new Map<string, AbortController>();
const expires = new Map<string, number>();
const validId = /^\d{1,32}$/;

function originalUrl(app?: string, image?: string) {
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

type ProxyFetch = (path: string, init: RequestInit) => Promise<Response>;

let proxyFetch: ProxyFetch | undefined;
const blobs = new Map<string, string>();

export function setArtworkProxy(fetchRoute?: ProxyFetch) {
	clearArtwork();
	proxyFetch = fetchRoute;
}

function imageResource(url?: string) {
	if (!url || !proxyFetch)
		return;

	const match = /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\/(.+)$/i.exec(url);

	if (match)
		return `${match[1].toLowerCase().startsWith("cdn.") ? "cdn" : "media"}/${match[2]}`;
}

function displayUrl(url?: string) {
	const resource = imageResource(url);

	return resource ? blobs.get(resource) : url;
}

export function assetUrl(app?: string, image?: string) {
	return displayUrl(originalUrl(app, image));
}

export function applicationIcon(app?: string) {
	return app ? displayUrl(cache.get(app)?.icon) : undefined;
}

async function lookup(resource: string, apply: (data: unknown) => void, redraw: () => void) {
	if (pending.has(resource) || (expires.get(resource) ?? 0) > Date.now())
		return;

	const controller = new AbortController();
	const { signal } = controller;

	pending.set(resource, controller);

	try {
		const init: RequestInit = {
			referrerPolicy: "no-referrer",
			signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
		};

		const response = proxyFetch
			? await proxyFetch(`/discord/artwork?resource=${encodeURIComponent(resource)}`, init)
			: await fetch(`https://discord.com/api/v10/${resource.slice(4)}`, { ...init, credentials: "omit" });

		if (!response.ok)
			throw new Error(`Artwork request failed (${response.status})`);

		const data: unknown = resource.startsWith("api/") ? await response.json() : await response.blob();

		if (!signal.aborted) {
			apply(data);
			expires.set(resource, Date.now() + 3600000);
			redraw();
		}
	} catch {
		if (!signal.aborted)
			expires.set(resource, Date.now() + 60000);
	} finally {
		if (!signal.aborted)
			pending.delete(resource);
	}
}

// Authenticated plugin routes need Sharkord's request header, which <img> cannot set.
export function syncImages(users: Iterable<PublicActivity[]>, redraw: () => void) {
	if (!proxyFetch)
		return;

	const active = new Set<string>();

	for (const activities of users)
		for (const { application_id: app, assets } of activities) {
			const urls = [
				app && cache.get(app)?.icon,
				originalUrl(app, assets?.large_image),
				originalUrl(app, assets?.small_image)
			];

			for (const url of urls) {
				const resource = imageResource(url);

				if (resource)
					active.add(resource);
			}
		}

	for (const [resource, url] of blobs)
		if (!active.has(resource)) {
			URL.revokeObjectURL(url);
			blobs.delete(resource);
			expires.delete(resource);
		}

	for (const [resource, controller] of pending)
		if (!resource.startsWith("api/") && !active.has(resource)) {
			controller.abort();
			pending.delete(resource);
		}

	for (const resource of active)
		if (!blobs.has(resource))
			void lookup(resource, (data) => {
				if (data instanceof Blob)
					blobs.set(resource, URL.createObjectURL(data));
			}, redraw);
}

export async function loadArtwork(activity: PublicActivity, redraw: () => void) {
	const { application_id: app, assets } = activity;

	if (!app || !validId.test(app))
		return;

	const art = cache.get(app) ?? { images: new Map<string, string>(), icon: undefined };

	cache.set(app, art);

	const application = lookup(`api/applications/${app}/rpc`, (data) => {
		const icon = (data as { icon?: string })?.icon;

		if (icon && /^[a-f0-9]{32}$/i.test(icon))
			art.icon = `https://cdn.discordapp.com/app-icons/${app}/${icon}.png`;
	}, redraw);

	const needsKeys = [assets?.large_image, assets?.small_image].some((image) =>
		image && !validId.test(image) && !/^(https:\/\/|mp:)/i.test(image));

	if (!needsKeys)
		return application;

	const images = lookup(`api/oauth2/applications/${app}/assets`, (data) => {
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

	for (const url of blobs.values())
		URL.revokeObjectURL(url);

	proxyFetch = undefined;
	blobs.clear();
	pending.clear();
	cache.clear();
	expires.clear();
}
