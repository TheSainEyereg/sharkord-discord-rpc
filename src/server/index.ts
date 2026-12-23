import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { activitySummary, parsePresenceUpdate, withoutSecrets } from "../activity";
import type { TActivity, TPresencePush, TSharkord, TUserData } from "../contract";
import { bearerToken, readBody, sendJson } from "./http";

const HEARTBEAT_MS = 45_000;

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
			executes: (
				ctx: { userId: number },
				payload: unknown
			) => Promise<unknown>;
		}): void;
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
		toAll(data: TPresencePush): void;
	};
};

type TLivePresence = {
	activities: TActivity[];
	seenAt: number;
};

const tokens = new Map<string, number>();
const presence = new Map<number, TLivePresence>();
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

const publicActivities = (userId: number, viewerId: number, activities: TActivity[]) => {
	if (userId === viewerId)
		return activities;

	return activities.map(withoutSecrets);
};

const publish = (ctx: TPluginCtx, userId: number, activities: TActivity[]) => {
	ctx.push.toAll({
		userId,
		activities: activities.map(withoutSecrets)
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

	presence.set(userId, { activities, seenAt: Date.now() });
	await logPresence(ctx, userId, activities);
	publish(ctx, userId, activities);
	sendJson(res, 200, { activities });
};

const handlePing = (
	req: IncomingMessage,
	res: ServerResponse
) => {
	const userId = userIdFor(req);

	if (userId === undefined) {
		sendJson(res, 401, { error: "invalid helper token" });

		return;
	}

	const current = presence.get(userId);

	if (current)
		current.seenAt = Date.now();
	else
		presence.set(userId, { activities: [], seenAt: Date.now() });

	sendJson(res, 200, { ok: true });
};

const handlePresence = (
	_req: IncomingMessage,
	res: ServerResponse,
	routeCtx: THttpRouteCtx
) => {
	const viewerId = routeCtx.userId;

	if (viewerId === undefined) {
		sendJson(res, 401, { error: "authentication required" });

		return;
	}

	const users = [...presence.entries()].map(([userId, live]) =>
		({
			userId,
			activities: publicActivities(userId, viewerId, live.activities)
		}));

	sendJson(res, 200, { users });
};

const expireStale = async (ctx: TPluginCtx) => {
	const cutoff = Date.now() - HEARTBEAT_MS;

	for (const [userId, live] of presence) {
		if (live.seenAt >= cutoff)
			continue;

		presence.delete(userId);

		if (live.activities.length > 0) {
			await logPresence(ctx, userId, []);
			publish(ctx, userId, []);
		}
	}
};

async function onLoad(ctx: TPluginCtx) {
	ctx.ui.enable();
	await loadTokens(ctx);

	ctx.actions.register({
		name: "linkHelper",
		async executes(actionCtx) {
			const token = newToken();
			const previous = (await ctx.userData.get(actionCtx.userId)).helperToken;

			await ctx.userData.set(actionCtx.userId, { helperToken: token });
			rememberToken(actionCtx.userId, token, previous);
			presence.delete(actionCtx.userId);

			return { token };
		}
	});

	ctx.actions.register({
		name: "unlinkHelper",
		async executes(actionCtx) {
			const previous = (await ctx.userData.get(actionCtx.userId)).helperToken;

			await ctx.userData.set(actionCtx.userId, {});
			rememberToken(actionCtx.userId, undefined, previous);
			presence.delete(actionCtx.userId);
			publish(ctx, actionCtx.userId, []);

			return { linked: false };
		}
	});

	ctx.http.post("/activity", (req, res) =>
		handleActivity(ctx, req, res));
	ctx.http.post("/ping", (req, res) =>
		handlePing(req, res));
	ctx.http.get("/presence", (req, res, routeCtx) =>
		handlePresence(req, res, routeCtx), { auth: true });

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
	tokens.clear();
	presence.clear();
}

export {
	expireStale,
	onLoad,
	onUnload,
	presence,
	tokens
};
