import type { TDiscordApiSettings } from "../contract";

const DEFAULT_SETTINGS: TDiscordApiSettings = {
	enabled: false,
	rateLimit: 30,
	useProxy: false,
	proxyUrl: "",
	cdnEnabled: false,
	cdnUseProxy: false
};

const STORAGE_KEY = "discordApi";
const DISCORD_API = "https://discord.com/api/v10";
const hits = new Map<string, number[]>();

const parseSettings = (value: unknown): TDiscordApiSettings => {
	if (!value || typeof value !== "object")
		return { ...DEFAULT_SETTINGS };

	const raw = value as Record<string, unknown>;

	const rateLimit = typeof raw.rateLimit === "number" && Number.isFinite(raw.rateLimit)
		? Math.floor(raw.rateLimit)
		: DEFAULT_SETTINGS.rateLimit;

	return {
		enabled: raw.enabled === true,
		rateLimit: Math.min(600, Math.max(1, rateLimit)),
		useProxy: raw.useProxy === true,
		cdnEnabled: raw.cdnEnabled === true,
		cdnUseProxy: raw.cdnUseProxy === true,
		proxyUrl: typeof raw.proxyUrl === "string" ? raw.proxyUrl.trim() : ""
	};
};

const proxyUrlError = (value: string) => {
	if (!value)
		return "proxy URL is empty";

	let parsed: URL;

	try {
		parsed = new URL(value);
	} catch {
		return "proxy URL is invalid";
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
		return "proxy URL must start with http:// or https://";

	if (!parsed.hostname)
		return "proxy URL needs a host";

	return undefined;
};

const settingsError = (settings: TDiscordApiSettings) => {
	if ((settings.enabled || settings.cdnEnabled) && settings.useProxy)
		return proxyUrlError(settings.proxyUrl);

	return undefined;
};

const allowRequest = (token: string, rateLimit: number) => {
	const now = Date.now();

	const recent = (hits.get(token) ?? []).filter((at) =>
		now - at < 60_000);

	if (recent.length >= rateLimit) {
		hits.set(token, recent);

		return false;
	}

	recent.push(now);
	hits.set(token, recent);

	return true;
};

const clearRateLimit = () => {
	hits.clear();
};

const discordFetch = async (
	settings: TDiscordApiSettings,
	path: string
) => {
	const init: RequestInit & { proxy?: string } = {};

	if (settings.useProxy)
		init.proxy = settings.proxyUrl;

	const response = await fetch(`${DISCORD_API}${path}`, init);

	if (!response.ok)
		throw new Error(`Discord API ${path} returned ${response.status}`);

	return response;
};

const fetchJson = async (
	settings: TDiscordApiSettings,
	path: string
) => {
	const response = await discordFetch(settings, path);

	return response.json() as Promise<unknown>;
};

const checkDiscord = async (settings: TDiscordApiSettings) => {
	await discordFetch(settings, "/games/detectable/exclusions");
};

const redactProxy = (message: string, settings: TDiscordApiSettings) => {
	if (!settings.useProxy || !settings.proxyUrl)
		return message;

	let text = message.split(settings.proxyUrl).join("[proxy]");

	try {
		const parsed = new URL(settings.proxyUrl);

		if (parsed.password)
			text = text.split(parsed.password).join("***");
	} catch {
		return text;
	}

	return text;
};

const applicationIdFromUrl = (url: string | undefined) => {
	if (!url)
		return undefined;

	const path = url.split("?")[0] ?? "";
	const id = path.split("/").filter(Boolean).at(-1);

	if (!id || !/^\d{1,32}$/.test(id))
		return undefined;

	return id;
};

export {
	DEFAULT_SETTINGS,
	STORAGE_KEY,
	allowRequest,
	applicationIdFromUrl,
	checkDiscord,
	clearRateLimit,
	fetchJson,
	parseSettings,
	proxyUrlError,
	redactProxy,
	settingsError
};

export type { TDiscordApiSettings };
