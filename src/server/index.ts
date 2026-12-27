import { randomBytes } from "node:crypto";
import { pluginBuild } from "../build-info";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { activitySummary, parsePresenceUpdate, sessionActions, withoutSecrets } from "../activity";
import type { TActivity, TDiscordApiSettings, THelperConnections, TPluginBuild, TPublicPush, TPrivatePush, TSharkord, TUserData } from "../contract";
import {
	STORAGE_KEY,
	allowRequest,
	applicationIdFromUrl,
	checkDiscord,
	clearRateLimit,
	fetchJson,
	parseSettings,
	redactProxy,
	settingsError
} from "./discord-api";
import { serveArtwork, stopArtwork } from "./artwork";
import { releaseLinks } from "./releases";
import { bearerToken, readBody, sendJson } from "./http";
import { answerActivity, cancelSessions, enterActivity, expireSessions, gameEvent, notices, pollEvents } from "./sessions";

const HEARTBEAT_MS = 45_000;
const HEARTBEAT_INTERVAL_MS = 15_000;

type THttpRouteCtx = {
	userId?: number;
};

export type TPluginCtx = {
	ui: { enable(): void };
	logger: { log(message: string): void; error(message: string): void };
	http: {
		get(
			path: string,
			handler: (
				req: IncomingMessage,
				res: ServerResponse,
				routeCtx: THttpRouteCtx
			) => Promise<unknown> | unknown,
			options?: { auth?: boolean }
		): void;
		post(
			path: string,
			handler: (
				req: IncomingMessage,
				res: ServerResponse,
				routeCtx: THttpRouteCtx
			) => Promise<unknown> | unknown
		): void;
	};
	actions: {
		register(action: {
			name: keyof TSharkord["actions"];
			requiresNativePermission?: string;
			logPayload?: boolean;
			executes: (
				ctx: { userId: number },
				payload: unknown
			) => Promise<unknown>;
		}): void;
	};
	storage: {
		get(key: string): Promise<unknown>;
		set(key: string, value: unknown): Promise<void>;
	};
	userData: {
		get(userId: number): Promise<TUserData>;
		set(userId: number, data: TUserData): Promise<void>;
		update(userId: number, updater: (current: TUserData) => TUserData): Promise<TUserData>;
	};
	users: {
		list(): Promise<{ id: number; name: string }[]>;
		get(userId: number): Promise<{ id: number; name: string } | undefined>;
	};
	tasks: {
		register(task: {
			name: string;
			intervalMs: number;
			executes: () => void | Promise<void>;
		}): () => void;
	};
	push: {
		toAll(data: TPublicPush): void;
		toUser(userId: number, data: TPrivatePush): void;
	};
};

type TLivePresence = {
	activities: TActivity[];
	seenAt: number;
	contactAt?: number;
	helperVersion?: string;
};

const tokens = new Map<string, number>();
const presence = new Map<number, TLivePresence>();
const browserBuilds = new Map<number, TPluginBuild>();
let discordApi = parseSettings(undefined);
let stopExpiry: (() => void) | undefined;

const newToken = () =>
	randomBytes(24).toString("hex");

const rememberToken = (userId: number, token: string | undefined, previous?: string) => {
	if (previous)
		tokens.delete(previous);

	if (token)
		tokens.set(token, userId);
};

const loadTokens = async (ctx: TPluginCtx) => {
	tokens.clear();

	for (const user of await ctx.users.list()) {
		const data = await ctx.userData.get(user.id);

		if (data.helperToken)
			tokens.set(data.helperToken, user.id);
	}
};

const userIdFor = (req: IncomingMessage): number | undefined => {
	const token = bearerToken(req);

	if (!token)
		return undefined;

	return tokens.get(token);
};

const publicActivity = (activity: TActivity, own = false) => {
	const copy = own ? { ...activity } : withoutSecrets(activity);
	const actions = sessionActions(activity);

	if (actions.length)
		copy.sessionActions = actions;

	return copy;
};

const publicActivities = (userId: number, viewerId: number, activities: TActivity[]) =>
	activities.map((activity) =>
		publicActivity(activity, userId === viewerId));

const publish = (ctx: TPluginCtx, userId: number, activities: TActivity[]) => {
	ctx.push.toAll({
		userId,
		activities: activities.map((activity) =>
			publicActivity(activity))
	});
};

const logPresence = async (
	ctx: TPluginCtx,
	userId: number,
	activities: TActivity[]
) => {
	const user = await ctx.users.get(userId);
	const who = user ? `${user.name} (${userId})` : `user ${userId}`;

	ctx.logger.log(`activity from ${who}: ${activitySummary(activities)}`);
};

const validVersion = (value: string) =>
	value.length <= 64 && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(value);

function helperVersion(req: IncomingMessage) {
	const version = /^sharkord-rpc-helper\/([^\s]+)$/.exec(req.headers["user-agent"] ?? "")?.[1];

	return version && validVersion(version) ? version : undefined;
}

function readRevision(value: string | null) {
	return value && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

const recordHeartbeat = (ctx: TPluginCtx, req: IncomingMessage, userId: number, activities: TActivity[]) => {
	const connected = liveActivities(userId) !== undefined;

	presence.set(userId, { activities, seenAt: Date.now(), helperVersion: helperVersion(req) ?? presence.get(userId)?.helperVersion });

	if (!connected)
		ctx.push.toUser(userId, { helperConnected: true });
};

function recordContact(req: IncomingMessage, userId: number) {
	const live = presence.get(userId);

	if (live) {
		live.contactAt = Date.now();
		live.helperVersion = helperVersion(req) ?? live.helperVersion;
	}
}

const disconnectHelper = (ctx: TPluginCtx, userId: number) => {
	cancelSessions(userId, ctx.push.toUser);

	const live = presence.get(userId);

	if (!live)
		return;

	presence.delete(userId);
	ctx.push.toUser(userId, { helperConnected: false });

	if (live.activities.length)
		publish(ctx, userId, []);
};

const handleActivity = async (
	ctx: TPluginCtx,
	req: IncomingMessage,
	res: ServerResponse
) => {
	const userId = userIdFor(req);

	if (userId === undefined) {
		sendJson(res, 401, { error: "invalid helper token" });

		return;
	}

	let parsed: unknown;

	try {
		parsed = JSON.parse(await readBody(req));
	} catch {
		sendJson(res, 400, { error: "invalid json" });

		return;
	}

	const activities = parsePresenceUpdate(parsed);

	if (!activities) {
		sendJson(res, 400, { error: "invalid presence update" });

		return;
	}

	const previous = presence.get(userId);

	recordHeartbeat(ctx, req, userId, activities);

	if (!isDeepStrictEqual(previous?.activities ?? [], activities)) {
		expireSessions(liveActivities, ctx.push.toUser);
		publish(ctx, userId, activities);
		await logPresence(ctx, userId, activities);
	}

	sendJson(res, 200, { activities });
};

const liveActivities = (userId: number) => {
	const current = presence.get(userId);

	if (current && current.seenAt >= Date.now() - HEARTBEAT_MS)
		return current.activities;
};

const handleEvents = async (
	ctx: TPluginCtx,
	req: IncomingMessage,
	res: ServerResponse,
	reply = false
) => {
	const userId = userIdFor(req);

	if (userId === undefined) {
		sendJson(res, 401, { error: "invalid helper token" });

		return;
	}

	let body;

	try {
		body = JSON.parse(await readBody(req));
	} catch {
		sendJson(res, 400, { error: "invalid json" });

		return;
	}

	if (res.destroyed || userIdFor(req) !== userId) {
		sendJson(res, 401, { error: "invalid helper token" });

		return;
	}

	if (reply) {
		if (typeof body?.applicationId !== "string") {
			sendJson(res, 400, { error: "invalid application" });

			return;
		}

		recordContact(req, userId);
		sendJson(res, 200, answerActivity(userId, body, liveActivities, ctx.push.toUser, body.applicationId));

		return;
	}

	recordContact(req, userId);
	pollEvents(userId, body?.subscriptions, res, liveActivities, ctx.push.toUser, body?.ack);
};

const handlePing = (
	ctx: TPluginCtx,
	req: IncomingMessage,
	res: ServerResponse
) => {
	const userId = userIdFor(req);

	if (userId === undefined) {
		sendJson(res, 401, { error: "invalid helper token" });

		return;
	}

	const live = presence.get(userId);

	recordHeartbeat(ctx, req, userId, live?.activities ?? []);
	sendJson(res, 200, { ok: true });
};

const handlePresence = (
	req: IncomingMessage,
	res: ServerResponse,
	routeCtx: THttpRouteCtx
) => {
	const viewerId = routeCtx.userId;

	if (viewerId === undefined) {
		sendJson(res, 401, { error: "authentication required" });

		return;
	}

	const query = new URLSearchParams(req.url?.split("?")[1]);
	const version = query.get("version");

	if (version && validVersion(version))
		browserBuilds.set(viewerId, { version, revision: readRevision(query.get("revision")) });

	const cutoff = Date.now() - HEARTBEAT_MS;

	const users = [...presence.entries()].filter(([, live]) =>
		live.seenAt >= cutoff).map(([userId, live]) =>
		({
			userId,
			activities: publicActivities(userId, viewerId, live.activities)
		}));

	const sessions = notices(viewerId);

	sendJson(res, 200, {
		users,
		helperConnected: liveActivities(viewerId) !== undefined,
		cdnEnabled: discordApi.cdnEnabled || undefined,
		sessions: sessions.length ? sessions : undefined
	});
};

const loadDiscordApi = async (ctx: TPluginCtx) => {
	discordApi = parseSettings(await ctx.storage.get(STORAGE_KEY));
};

const helperToken = (req: IncomingMessage) => {
	const token = bearerToken(req);

	if (!token || !tokens.has(token))
		return undefined;

	return token;
};

const guardDiscordApi = (
	req: IncomingMessage,
	res: ServerResponse
) => {
	const token = helperToken(req);

	if (!token) {
		sendJson(res, 401, { error: "invalid helper token" });

		return undefined;
	}

	if (!discordApi.enabled) {
		sendJson(res, 403, { error: "discord api proxy is off" });

		return undefined;
	}

	if (!allowRequest(token, discordApi.rateLimit)) {
		sendJson(res, 429, { error: "discord api rate limit" });

		return undefined;
	}

	return token;
};

const handleDiscordApplication = async (
	ctx: TPluginCtx,
	req: IncomingMessage,
	res: ServerResponse
) => {
	if (!guardDiscordApi(req, res))
		return;

	const clientId = applicationIdFromUrl(req.url);

	if (!clientId) {
		sendJson(res, 400, { error: "invalid application id" });

		return;
	}

	try {
		const body = await fetchJson(discordApi, `/applications/${clientId}/rpc`);

		sendJson(res, 200, body);
	} catch (error) {
		ctx.logger.error(`discord application lookup failed: ${redactProxy(String(error), discordApi)}`);
		sendJson(res, 502, { error: "discord api request failed" });
	}
};

const handleDiscordDetectable = async (
	ctx: TPluginCtx,
	req: IncomingMessage,
	res: ServerResponse
) => {
	if (!guardDiscordApi(req, res))
		return;

	try {
		const apps = await fetchJson(discordApi, "/applications/detectable");
		let exclusions: unknown = { executables: [], patterns: [] };

		try {
			exclusions = await fetchJson(discordApi, "/games/detectable/exclusions");
		} catch (error) {
			ctx.logger.error(`discord detectable exclusions failed: ${redactProxy(String(error), discordApi)}`);
		}

		sendJson(res, 200, { apps, exclusions });
	} catch (error) {
		ctx.logger.error(`discord detectable lookup failed: ${redactProxy(String(error), discordApi)}`);
		sendJson(res, 502, { error: "discord api request failed" });
	}
};

const expireStale = async (ctx: TPluginCtx) => {
	expireSessions(liveActivities, ctx.push.toUser);

	const cutoff = Date.now() - HEARTBEAT_MS;

	for (const [userId, live] of presence) {
		if (live.seenAt >= cutoff)
			continue;

		disconnectHelper(ctx, userId);

		if (live.activities.length > 0)
			await logPresence(ctx, userId, []);
	}
};

async function onLoad(ctx: TPluginCtx) {
	ctx.ui.enable();
	await loadTokens(ctx);
	await loadDiscordApi(ctx);

	ctx.actions.register({
		name: "enterActivity",
		logPayload: false,
		async executes({ userId }, payload) {
			const user = await ctx.users.get(userId);

			if (!user)
				return { status: "unavailable" };

			return enterActivity(userId, user.name, payload, liveActivities, ctx.push.toUser);
		}
	});

	ctx.actions.register({
		name: "gameEvent",
		logPayload: false,
		async executes({ userId }, payload) {
			return gameEvent(userId, payload, liveActivities, ctx.push.toUser);
		}
	});

	ctx.actions.register({
		name: "answerActivity",
		logPayload: false,
		async executes({ userId }, payload) {
			const app = (payload as { applicationId?: string } | null)?.applicationId;

			return answerActivity(userId, payload, liveActivities, ctx.push.toUser, app);
		}
	});

	ctx.actions.register({
		name: "linkHelper",
		async executes(actionCtx) {
			const token = newToken();
			const data = await ctx.userData.get(actionCtx.userId);

			await ctx.userData.set(actionCtx.userId, { ...data, helperToken: token });
			rememberToken(actionCtx.userId, token, data.helperToken);
			disconnectHelper(ctx, actionCtx.userId);

			return { token };
		}
	});

	ctx.actions.register({
		name: "unlinkHelper",
		async executes(actionCtx) {
			const data = await ctx.userData.get(actionCtx.userId);

			await ctx.userData.set(actionCtx.userId, { ...data, helperToken: undefined });
			rememberToken(actionCtx.userId, undefined, data.helperToken);
			disconnectHelper(ctx, actionCtx.userId);

			return { linked: false };
		}
	});

	ctx.actions.register({
		name: "getHelperConnections",
		requiresNativePermission: "MANAGE_PLUGINS",
		async executes() {
			const serverTime = Date.now();
			const cutoff = serverTime - HEARTBEAT_MS;
			const connections: THelperConnections["connections"] = [];

			for (const [userId, live] of presence)
				if (live.seenAt >= cutoff)
					connections.push({
						route: "direct",
						userId,
						helperVersion: live.helperVersion,
						clientBuild: browserBuilds.get(userId),
						seenAt: live.contactAt ?? live.seenAt
					});

			connections.sort((a, b) =>
				a.userId - b.userId);

			return { connections, serverBuild: { version: pluginBuild.version, revision: readRevision(pluginBuild.revision) }, serverTime, heartbeatMs: HEARTBEAT_INTERVAL_MS };
		}
	});

	ctx.actions.register({
		name: "getDiscordApiSettings",
		requiresNativePermission: "MANAGE_PLUGINS",
		async executes() {
			return discordApi;
		}
	});

	ctx.actions.register({
		name: "saveDiscordApiSettings",
		requiresNativePermission: "MANAGE_PLUGINS",
		logPayload: false,
		async executes(_actionCtx, payload) {
			const next = parseSettings(payload);
			const error = settingsError(next);

			if (error) {
				ctx.logger.error(`discord api settings rejected: ${error}`);

				throw new Error(error);
			}

			await ctx.storage.set(STORAGE_KEY, next);

			const previouslyEnabled = discordApi.cdnEnabled;

			discordApi = next;

			if (previouslyEnabled || next.cdnEnabled) {
				stopArtwork();
				ctx.push.toAll({ cdnEnabled: next.cdnEnabled });
			}

			return next;
		}
	});

	ctx.actions.register({
		name: "checkDiscordApi",
		requiresNativePermission: "MANAGE_PLUGINS",
		async executes() {
			try {
				await checkDiscord(discordApi);

				return { ok: true };
			} catch (error) {
				ctx.logger.error(`discord api check failed: ${redactProxy(String(error), discordApi)}`);

				return { ok: false };
			}
		}
	});

	ctx.http.post("/activity", (req, res) =>
		handleActivity(ctx, req, res));
	ctx.http.post("/events", (req, res) =>
		handleEvents(ctx, req, res));
	ctx.http.post("/answer", (req, res) =>
		handleEvents(ctx, req, res, true));
	ctx.http.post("/ping", (req, res) =>
		handlePing(ctx, req, res));
	ctx.http.get("/releases", async (_req, res) =>
		sendJson(res, 200, await releaseLinks()), { auth: true });
	ctx.http.get("/presence", (req, res, routeCtx) =>
		handlePresence(req, res, routeCtx), { auth: true });
	ctx.http.get("/discord/artwork", (req, res, routeCtx) =>
		serveArtwork(req.url, res, routeCtx.userId, discordApi), { auth: true });
	ctx.http.get("/discord/application/*", (req, res) =>
		handleDiscordApplication(ctx, req, res));
	ctx.http.get("/discord/detectable", (req, res) =>
		handleDiscordDetectable(ctx, req, res));

	stopExpiry = ctx.tasks.register({
		name: "expire-presence",
		intervalMs: 15_000,
		executes: () =>
			expireStale(ctx)
	});

	ctx.logger.log("Rich Presence plugin loaded");
}

function onUnload() {
	stopExpiry?.();
	stopExpiry = undefined;
	cancelSessions();
	tokens.clear();
	presence.clear();
	browserBuilds.clear();
	discordApi = parseSettings(undefined);
	clearRateLimit();
	stopArtwork();
}

export {
	expireStale,
	onLoad,
	onUnload,
	presence,
	tokens
};

export type { TDiscordApiSettings };
