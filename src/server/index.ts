import { createHash, randomBytes } from "node:crypto";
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
import {
	clearTabs, clientActivities, clientConnections, clientUsers, closeTab, expireTabs, hasPublisher,
	openTab, readRevision, syncTab, validId, validVersion
} from "./client-presence";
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
	events: {
		on(name: "user:left", listener: (event: { userId: number }) => void): () => void;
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
	helperId?: string;
	activities: TActivity[];
	seenAt: number;
	contactAt?: number;
	helperVersion?: string;
};

const tokens = new Map<string, number>();
const presence = new Map<number, TLivePresence>();
const browserBuilds = new Map<number, TPluginBuild>();
let discordApi = parseSettings(undefined);
let stopLeave: (() => void) | undefined;
const offline = new Set<number>();
const pairingIds = new Map<number, string>();
let stopExpiry: (() => void) | undefined;

const newToken = () =>
	randomBytes(24).toString("hex");

const rememberToken = (userId: number, token: string | undefined, previous?: string) => {
	if (previous)
		tokens.delete(previous);

	if (token) {
		tokens.set(token, userId);
		pairingIds.set(userId, createHash("sha256").update(token).digest("hex"));
	} else
		pairingIds.delete(userId);
};

const loadTokens = async (ctx: TPluginCtx) => {
	tokens.clear();
	pairingIds.clear();

	for (const user of await ctx.users.list()) {
		const data = await ctx.userData.get(user.id);

		if (data.helperToken)
			rememberToken(user.id, data.helperToken);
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

function helperVersion(req: IncomingMessage) {
	const agent = req.headers["user-agent"] ?? "";
	const version = /^sharkord-rpc-helper\/([^\s]+)$/.exec(agent)?.[1];

	if (version && validVersion(version))
		return version;

	// Helper 0.1.0 left ureq's default User-Agent and never sent its own version.
	return agent === "ureq/3.6.0" ? "0.1.0" : undefined;
}

function liveActivities(userId: number, includeExpired = false) {
	const direct = presence.get(userId);
	const relayed = clientActivities(userId, includeExpired);

	if (!direct || (!includeExpired && direct.seenAt < Date.now() - HEARTBEAT_MS))
		return relayed;

	return relayed ? [...relayed, ...direct.activities] : direct.activities;
}

function presenceChanged(ctx: TPluginCtx, userId: number, previous?: TActivity[]) {
	const current = liveActivities(userId, true);

	if (Boolean(previous) !== Boolean(current)) {
		ctx.push.toUser(userId, { helperConnected: Boolean(current) });

		if (!current)
			cancelSessions(userId, ctx.push.toUser);
	}

	if (!isDeepStrictEqual(previous ?? [], current ?? [])) {
		expireSessions(liveActivities, ctx.push.toUser);
		publish(ctx, userId, current ?? []);

		return logPresence(ctx, userId, current ?? []).catch(() =>
			ctx.logger.error("Could not log activity change"));
	}
}

function recordHeartbeat(ctx: TPluginCtx, req: IncomingMessage, userId: number, activities: TActivity[]) {
	const helperId = req.headers["x-rpc-helper-id"];

	if (offline.has(userId) || (validId(helperId) && hasPublisher(userId, helperId)))
		return;

	const before = liveActivities(userId, true);

	presence.set(userId, {
		activities, seenAt: Date.now(), helperVersion: helperVersion(req) ?? presence.get(userId)?.helperVersion,
		helperId: validId(helperId) ? helperId : undefined
	});

	return presenceChanged(ctx, userId, before);
}

function recordContact(req: IncomingMessage, userId: number) {
	const live = presence.get(userId);

	if (live) {
		live.contactAt = Date.now();
		live.helperVersion = helperVersion(req) ?? live.helperVersion;
	}
}

const disconnectHelper = (ctx: TPluginCtx, userId: number) => {
	const before = liveActivities(userId, true);

	clearTabs(userId);
	presence.delete(userId);

	if (!before)
		cancelSessions(userId, ctx.push.toUser);

	void presenceChanged(ctx, userId, before);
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

	if (userIdFor(req) !== userId) {
		sendJson(res, 401, { error: "invalid helper token" });

		return;
	}

	await recordHeartbeat(ctx, req, userId, activities);
	sendJson(res, 200, { activities });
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

	offline.delete(viewerId);

	const users = [];

	for (const userId of new Set([...presence.keys(), ...clientUsers()])) {
		const activities = liveActivities(userId);

		if (activities)
			users.push({ userId, activities: publicActivities(userId, viewerId, activities) });
	}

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

	for (const userId of new Set([...presence.keys(), ...clientUsers()])) {
		const before = liveActivities(userId, true);

		if ((presence.get(userId)?.seenAt ?? Infinity) < cutoff)
			presence.delete(userId);

		expireTabs(userId);
		void presenceChanged(ctx, userId, before);
	}
};

async function onLoad(ctx: TPluginCtx) {
	ctx.ui.enable();
	await loadTokens(ctx);
	await loadDiscordApi(ctx);

	stopLeave = ctx.events.on("user:left", ({ userId }) => {
		offline.add(userId);
		browserBuilds.delete(userId);
		disconnectHelper(ctx, userId);
	});

	ctx.actions.register({
		name: "openHelper",
		logPayload: false,
		async executes({ userId }, payload) {
			// Other tabs can keep cached user data after unlinking or replacing a helper.
			const pairingId = pairingIds.get(userId);

			if (!pairingId || pairingId !== (payload as { pairingId?: string } | null)?.pairingId)
				return { connectionId: null };

			const before = liveActivities(userId, true);
			const link = openTab(userId, payload);

			void presenceChanged(ctx, userId, before);

			return link;
		}
	});

	ctx.actions.register({
		name: "syncHelper",
		logPayload: false,
		async executes({ userId }, payload) {
			const before = liveActivities(userId, true);
			const accepted = syncTab(userId, payload);

			if (accepted) {
				const direct = presence.get(userId);

				if (direct?.helperId && hasPublisher(userId, direct.helperId))
					presence.delete(userId);

				void presenceChanged(ctx, userId, before);
			}

			return { accepted };
		}
	});

	ctx.actions.register({
		name: "closeHelper",
		logPayload: false,
		async executes({ userId }, payload) {
			const before = liveActivities(userId, true);

			closeTab(userId, (payload as { connectionId: string } | null)?.connectionId ?? "");
			void presenceChanged(ctx, userId, before);
		}
	});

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
			const connections: THelperConnections["connections"] = clientConnections(serverTime);

			for (const [userId, live] of presence)
				if (live.seenAt >= cutoff)
					connections.push({
						route: "direct",
						userId, helperId: live.helperId, activityCount: live.activities.length,
						helperVersion: live.helperVersion,
						clientBuild: browserBuilds.get(userId),
						seenAt: live.contactAt ?? live.seenAt
					});

			connections.sort((a, b) =>
				a.userId - b.userId
				|| (a.helperId ?? "").localeCompare(b.helperId ?? "")
				|| Number(!!b.publishing) - Number(!!a.publishing));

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
		intervalMs: 1000,
		executes: () =>
			expireStale(ctx)
	});

	ctx.logger.log("Rich Presence plugin loaded");
}

function onUnload() {
	stopLeave?.();
	stopLeave = undefined;
	clearTabs();
	offline.clear();
	stopExpiry?.();
	stopExpiry = undefined;
	cancelSessions();
	tokens.clear();
	pairingIds.clear();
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
