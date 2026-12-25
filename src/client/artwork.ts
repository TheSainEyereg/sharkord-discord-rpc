import type { PublicActivity } from "./display";

type Artwork = {
	icon?: string;
	name?: string;
	images: Map<string, string>;
};

const cache = new Map<string, Artwork>();
const pending = new Map<string, AbortController>();
const expires = new Map<string, number>();
const retries = new Map<string, ReturnType<typeof setTimeout>>();
const retryDelay = new Map<string, number>();
let tracked = false;
let activeApps = new Set<string>();
let activeImages = new Set<string>();
const validId = /^\d{1,32}$/;
const FIRST_RETRY_MS = 5000;
const MAX_RETRY_MS = 60000;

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

export function activityName(activity: PublicActivity) {
	const app = activity.application_id;

	if (!proxyFetch || !app || (activity.name && activity.name !== app))
		return activity.name;

	return cache.get(app)?.name || activity.name;
}

function appId(resource: string) {
	return /^api\/(?:applications|oauth2\/applications)\/(\d+)\//.exec(resource)?.[1];
}

function wanted(resource: string) {
	if (!tracked)
		return true;

	const app = appId(resource);

	if (app)
		return activeApps.has(app);

	return activeImages.has(resource);
}

function cancelRetry(resource: string) {
	const timer = retries.get(resource);

	if (timer === undefined)
		return;

	clearTimeout(timer);
	retries.delete(resource);
}

function dropResource(resource: string) {
	pending.get(resource)?.abort();
	pending.delete(resource);
	cancelRetry(resource);
	retryDelay.delete(resource);
	expires.delete(resource);

	const url = blobs.get(resource);

	if (!url)
		return;

	URL.revokeObjectURL(url);
	blobs.delete(resource);
}

function scheduleRetry(resource: string, apply: (data: unknown) => void, redraw: () => void) {
	if (retries.has(resource) || !wanted(resource))
		return;

	const delay = retryDelay.get(resource) ?? FIRST_RETRY_MS;

	retryDelay.set(resource, Math.min(delay * 2, MAX_RETRY_MS));
	expires.set(resource, Date.now() + delay);
	retries.set(resource, setTimeout(() => {
		retries.delete(resource);
		expires.delete(resource);

		if (wanted(resource))
			void lookup(resource, apply, redraw);
	}, delay));
}

async function lookup(resource: string, apply: (data: unknown) => void, redraw: () => void) {
	if (!wanted(resource) || pending.has(resource) || retries.has(resource) || (expires.get(resource) ?? 0) > Date.now())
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

		if (!signal.aborted && wanted(resource)) {
			apply(data);
			retryDelay.delete(resource);
			expires.set(resource, Date.now() + 3600000);
			redraw();
		}
	} catch {
		if (!controller.signal.aborted)
			scheduleRetry(resource, apply, redraw);
	} finally {
		if (!signal.aborted)
			pending.delete(resource);
	}
}

// Authenticated plugin routes need Sharkord's request header, which <img> cannot set.
export function syncImages(users: Iterable<PublicActivity[]>, redraw: () => void) {
	const apps = new Set<string>();
	const images = new Set<string>();

	for (const activities of users)
		for (const { application_id: app, assets } of activities) {
			if (app && validId.test(app))
				apps.add(app);

			if (!proxyFetch)
				continue;

			const urls = [
				app && cache.get(app)?.icon,
				originalUrl(app, assets?.large_image),
				originalUrl(app, assets?.small_image)
			];

			for (const url of urls) {
				const resource = imageResource(url);

				if (resource)
					images.add(resource);
			}
		}

	tracked = true;
	activeApps = apps;
	activeImages = images;

	for (const resource of new Set([...pending.keys(), ...retries.keys(), ...blobs.keys()]))
		if (!wanted(resource))
			dropResource(resource);

	if (!proxyFetch)
		return;

	for (const resource of images)
		if (!blobs.has(resource))
			void lookup(resource, (data) => {
				if (data instanceof Blob && wanted(resource))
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
		const card = data as { icon?: string; name?: string };
		const icon = card?.icon;
		const name = typeof card?.name === "string" ? card.name.trim() : "";

		if (icon && /^[a-f0-9]{32}$/i.test(icon))
			art.icon = `https://cdn.discordapp.com/app-icons/${app}/${icon}.png`;

		if (name)
			art.name = name.slice(0, 128);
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

	for (const timer of retries.values())
		clearTimeout(timer);

	for (const url of blobs.values())
		URL.revokeObjectURL(url);

	proxyFetch = undefined;
	blobs.clear();
	pending.clear();
	retries.clear();
	retryDelay.clear();
	cache.clear();
	expires.clear();
	tracked = false;
	activeApps = new Set();
	activeImages = new Set();
}
