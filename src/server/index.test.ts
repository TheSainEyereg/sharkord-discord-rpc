import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, spyOn, test } from "bun:test";
import type { THelperConnections, TUserData } from "../contract";
import { onLoad, onUnload, presence, tokens, type TPluginCtx } from "./index";

const mockCtx = () => {
	const logs: string[] = [];

	const routes = new Map<string, (
		req: IncomingMessage,
		res: ServerResponse,
		routeCtx: { userId?: number }
	) => unknown>();

	const actions = new Map<string, (ctx: { userId: number }, payload?: unknown) => Promise<unknown>>();
	const actionPermissions = new Map<string, string>();
	const store = new Map<number, TUserData>();
	const storage = new Map<string, unknown>();
	const errors: string[] = [];
	const pushes: unknown[] = [];
	const privatePushes: { userId: number; data: unknown }[] = [];
	let enabled = false;
	let leave: ((event: { userId: number }) => void) | undefined;
	let expire: () => void | Promise<void>;

	const ctx = {
		ui: {
			enable() {
				enabled = true;
			}
		},
		logger: {
			log(message: string) {
				logs.push(message);
			},
			error(message: string) {
				errors.push(message);
			}
		},
		http: {
			get(
				path: string,
				handler: (
					req: IncomingMessage,
					res: ServerResponse,
					routeCtx: { userId?: number }
				) => unknown
			) {
				routes.set(`GET ${path}`, handler);
			},
			post(
				path: string,
				handler: (
					req: IncomingMessage,
					res: ServerResponse,
					routeCtx: { userId?: number }
				) => unknown
			) {
				routes.set(`POST ${path}`, handler);
			}
		},
		actions: {
			register(action: {
				name: string;
				requiresNativePermission?: string;
				executes: (ctx: { userId: number }, payload?: unknown) => Promise<unknown>;
			}) {
				actions.set(action.name, action.executes);

				if (action.requiresNativePermission)
					actionPermissions.set(action.name, action.requiresNativePermission);
			}
		},
		storage: {
			async get(key: string) {
				return storage.get(key);
			},
			async set(key: string, value: unknown) {
				storage.set(key, value);
			}
		},
		userData: {
			async get(userId: number) {
				return store.get(userId) ?? {};
			},
			async set(userId: number, data: TUserData) {
				store.set(userId, data);
			},
			async update(userId: number, updater: (current: TUserData) => TUserData) {
				const next = updater(store.get(userId) ?? {});

				store.set(userId, next);

				return next;
			}
		},
		users: {
			async list() {
				return [{ id: 7, name: "Ada" }];
			},
			async get(userId: number) {
				return userId === 7 ? { id: 7, name: "Ada" } : undefined;
			}
		},
		events: {
			on(_name: "user:left", handler: (event: { userId: number }) => void) {
				leave = handler;

				return () => {
					leave = undefined;
				};
			}
		},
		tasks: {
			register(task: { executes: () => void | Promise<void> }) {
				expire = task.executes;

				return () => {};
			}
		},
		push: {
			toUser(userId: number, data: unknown) {
				privatePushes.push({ userId, data });
			},
			toAll(data: unknown) {
				pushes.push(data);
			}
		}
	};

	return {
		ctx,
		logs,
		errors,
		routes,
		actions,
		actionPermissions,
		store,
		storage,
		pushes,
		privatePushes,
		leave: (userId: number) =>
			leave?.({ userId }),
		expire: () =>
			expire(),
		enabled: () =>
			enabled
	};
};

const mockReq = (token: string | undefined, body: string) => {
	const req = new EventEmitter() as IncomingMessage;

	req.headers = token ? { authorization: `Bearer ${token}` } : {};
	queueMicrotask(() => {
		req.emit("data", Buffer.from(body));
		req.emit("end");
	});

	return req;
};

const mockRes = () => {
	let status = 0;
	let payload = "";
	const events = new EventEmitter();
	let cacheControl = "";

	return {
		res: {
			once: events.once.bind(events),
			off: events.off.bind(events),
			writeHead(code: number, headers: Record<string, string>) {
				cacheControl = headers["Cache-Control"];
				status = code;
			},
			end(data: string) {
				payload = data;
			}
		} as ServerResponse,
		close: () =>
			events.emit("close"),
		cacheControl: () =>
			cacheControl,
		status: () =>
			status,
		json: () =>
			JSON.parse(payload) as unknown
	};
};

test("loading the plugin enables its client bundle", async () => {
	const mock = mockCtx();

	await onLoad(mock.ctx as TPluginCtx);
	onUnload();

	expect(mock.enabled()).toBe(true);
	expect(mock.logs).toContain("Rich Presence plugin loaded");
});

test("linkHelper stores a token the helper can present", async () => {
	const mock = mockCtx();

	await onLoad(mock.ctx as TPluginCtx);

	const result = await mock.actions.get("linkHelper")?.({ userId: 7 }) as { token: string };

	expect(result.token.length).toBeGreaterThan(10);
	expect(tokens.get(result.token)).toBe(7);
	expect(mock.store.get(7)?.helperToken).toBe(result.token);

	onUnload();
	expect(presence.size).toBe(0);
});

test("unlinking removes the saved helper token", async () => {
	const mock = mockCtx();

	await onLoad(mock.ctx as TPluginCtx);

	try {
		await mock.actions.get("linkHelper")!({ userId: 7 });
		expect(mock.store.get(7)?.helperToken).toBeDefined();

		await mock.actions.get("unlinkHelper")!({ userId: 7 });
		expect(mock.store.get(7)?.helperToken).toBeUndefined();
	} finally {
		onUnload();
	}
});

test("POST /activity stores a gateway update and logs who sent it", async () => {
	const mock = mockCtx();

	await onLoad(mock.ctx as TPluginCtx);

	const { token } = await mock.actions.get("linkHelper")?.({ userId: 7 }) as { token: string };
	const reply = mockRes();

	await mock.routes.get("POST /activity")?.(
		mockReq(token, JSON.stringify({
			activities: [{
				name: "Rocket League",
				type: 0,
				details: "Competitive",
				secrets: { join: "secret" }
			}]
		})),
		reply.res,
		{}
	);

	expect(reply.status()).toBe(200);
	expect(reply.cacheControl()).toBe("no-store");
	expect(presence.get(7)?.activities[0]?.name).toBe("Rocket League");
	expect(mock.logs.some((line) =>
		line.includes("Ada (7)") && line.includes("Rocket League"))).toBe(true);
	expect(mock.pushes).toEqual([{
		userId: 7,
		activities: [{
			name: "Rocket League",
			type: 0,
			created_at: presence.get(7)?.activities[0]?.created_at,
			details: "Competitive"
		}]
	}]);

	onUnload();
});

test("activity heartbeats restore a restarted plugin and only publish changes", async () => {
	const mock = mockCtx();

	mock.store.set(7, { helperToken: "test-token" });
	await onLoad(mock.ctx as TPluginCtx);

	const post = async (activities: unknown[]) => {
		const reply = mockRes();

		await mock.routes.get("POST /activity")!(mockReq("test-token", JSON.stringify({ activities })), reply.res, {});
		expect(reply.status()).toBe(200);
	};

	try {
		const game = { name: "Game", type: 0, created_at: 123, application_id: "456" };

		await post([]);
		expect(presence.has(7)).toBe(true);
		expect(mock.pushes).toHaveLength(0);

		await post([game]);
		presence.get(7)!.seenAt = 0;
		await post([game]);
		expect(presence.get(7)!.seenAt).toBeGreaterThan(0);
		expect(mock.pushes).toHaveLength(1);
		expect(mock.logs.filter((line) =>
			line.includes("activity from"))).toHaveLength(1);

		onUnload();
		await onLoad(mock.ctx as TPluginCtx);
		expect(presence.has(7)).toBe(false);
		await post([game]);
		expect(presence.get(7)?.activities).toEqual([game]);
		expect(mock.pushes).toHaveLength(2);

		await post([]);
		await post([]);
		expect(mock.pushes).toHaveLength(3);
		expect(mock.pushes.at(-1)).toEqual({ userId: 7, activities: [] });
	} finally {
		onUnload();
	}
});

test("idle helper status follows heartbeats, expiry and unlinking privately", async () => {
	const mock = mockCtx();

	mock.store.set(7, { helperToken: "test-token" });
	await onLoad(mock.ctx as TPluginCtx);

	const connected = async (userId: number) => {
		const reply = mockRes();

		await mock.routes.get("GET /presence")!(mockReq(undefined, ""), reply.res, { userId });

		return (reply.json() as { helperConnected: boolean }).helperConnected;
	};

	const online = { userId: 7, data: { helperConnected: true } };
	const offline = { userId: 7, data: { helperConnected: false } };

	try {
		expect(await connected(7)).toBe(false);

		for (let i = 0; i < 2; i++)
			await mock.routes.get("POST /activity")!(mockReq("test-token", "{\"activities\":[]}"), mockRes().res, {});

		expect(await connected(7)).toBe(true);
		expect(await connected(8)).toBe(false);
		expect(mock.privatePushes).toEqual([online]);
		presence.get(7)!.seenAt = 0;
		expect(await connected(7)).toBe(false);
		await mock.expire();
		expect(mock.privatePushes).toEqual([online, offline]);

		await mock.routes.get("POST /ping")!(mockReq("test-token", ""), mockRes().res, {});
		expect(await connected(7)).toBe(true);
		await mock.actions.get("unlinkHelper")!({ userId: 7 });
		expect(await connected(7)).toBe(false);
		expect(mock.privatePushes).toEqual([online, offline, online, offline]);
		expect(mock.pushes).toHaveLength(0);
	} finally {
		onUnload();
	}
});

test("helper diagnostics ignore client builds supplied by helpers and expire with presence", async () => {
	const mock = mockCtx();

	mock.store.set(7, { helperToken: "test-token" });
	await onLoad(mock.ctx as TPluginCtx);

	try {
		const list = async () =>
			await mock.actions.get("getHelperConnections")!({ userId: 7 }) as THelperConnections;

		expect(mock.actionPermissions.get("getHelperConnections")).toBe("MANAGE_PLUGINS");
		expect((await list()).connections).toEqual([]);

		const clientBuild = { version: "0.1.1", revision: "a".repeat(64) };
		const req = mockReq("test-token", JSON.stringify({ activities: [], clientBuild }));

		req.headers["user-agent"] = "sharkord-rpc-helper/0.1.2";
		await mock.routes.get("POST /activity")!(req, mockRes().res, {});

		const snapshot = await list();

		expect(snapshot.heartbeatMs).toBe(15_000);
		expect(snapshot.serverBuild.version).toMatch(/^\d+\.\d+\.\d+/);
		expect(snapshot.connections).toEqual([{
			route: "direct",
			activityCount: 0,
			userId: 7,
			helperVersion: "0.1.2",
			clientBuild: undefined,
			seenAt: presence.get(7)!.seenAt
		}]);
		expect(JSON.stringify(snapshot)).not.toContain("test-token");

		const ping = mockReq("test-token", "");

		ping.headers["user-agent"] = "sharkord-rpc-helper/0.1.1";
		await mock.routes.get("POST /ping")!(ping, mockRes().res, {});
		expect((await list()).connections[0].helperVersion).toBe("0.1.1");
		await mock.routes.get("POST /ping")!(mockReq("test-token", ""), mockRes().res, {});
		expect((await list()).connections[0].helperVersion).toBe("0.1.1");

		presence.get(7)!.seenAt = 0;
		expect((await list()).connections).toEqual([]);
	} finally {
		onUnload();
	}
});

test("legacy ureq helper requests count as version 0.1.0", async () => {
	const mock = mockCtx();

	mock.store.set(7, { helperToken: "test-token" });
	await onLoad(mock.ctx as TPluginCtx);

	try {
		const list = async () =>
			await mock.actions.get("getHelperConnections")!({ userId: 7 }) as THelperConnections;

		const req = mockReq("test-token", JSON.stringify({ activities: [] }));

		req.headers["user-agent"] = "ureq/3.6.0";
		await mock.routes.get("POST /activity")!(req, mockRes().res, {});
		expect((await list()).connections[0].helperVersion).toBe("0.1.0");

		const other = mockReq("test-token", JSON.stringify({ activities: [] }));

		other.headers["user-agent"] = "ureq/3.5.0";
		await mock.routes.get("POST /activity")!(other, mockRes().res, {});
		expect((await list()).connections[0].helperVersion).toBe("0.1.0");

		const named = mockReq("test-token", "");

		named.headers["user-agent"] = "sharkord-rpc-helper/0.1.1";
		await mock.routes.get("POST /ping")!(named, mockRes().res, {});
		expect((await list()).connections[0].helperVersion).toBe("0.1.1");
	} finally {
		onUnload();
	}
});

test("only authenticated browser snapshots update the client build independently of helper presence", async () => {
	const mock = mockCtx();

	mock.store.set(7, { helperToken: "test-token" });
	await onLoad(mock.ctx as TPluginCtx);

	try {
		const list = async () =>
			await mock.actions.get("getHelperConnections")!({ userId: 7 }) as THelperConnections;

		const req = mockReq(undefined, "");

		req.url = "/presence?version=0.1.2";
		await mock.routes.get("GET /presence")!(req, mockRes().res, { userId: 7 });
		expect((await list()).connections).toEqual([]);

		await mock.routes.get("POST /activity")!(mockReq("test-token", JSON.stringify({ activities: [] })), mockRes().res, {});
		expect((await list()).connections[0].clientBuild).toEqual({ version: "0.1.2" });

		const revision = "b".repeat(64);

		req.url += `&revision=${revision}`;
		await mock.routes.get("GET /presence")!(req, mockRes().res, { userId: 8 });
		expect((await list()).connections[0].clientBuild?.revision).toBeUndefined();
		await mock.routes.get("GET /presence")!(req, mockRes().res, { userId: 7 });

		const forged = { activities: [], clientBuild: { version: "9.9.9", revision: "a".repeat(64) } };

		await mock.routes.get("POST /activity")!(mockReq("test-token", JSON.stringify(forged)), mockRes().res, {});
		expect((await list()).connections[0].clientBuild).toEqual({ version: "0.1.2", revision });

		req.url = "/presence?version=0.1.0";
		await mock.routes.get("GET /presence")!(req, mockRes().res, { userId: 7 });
		req.url = "/presence";
		await mock.routes.get("GET /presence")!(req, mockRes().res, { userId: 7 });
		expect((await list()).connections[0].clientBuild).toEqual({ version: "0.1.0" });
	} finally {
		onUnload();
	}
});

test("GET /presence hides join secrets from other members", async () => {
	const mock = mockCtx();

	await onLoad(mock.ctx as TPluginCtx);

	const { token } = await mock.actions.get("linkHelper")?.({ userId: 7 }) as { token: string };

	await mock.routes.get("POST /activity")?.(
		mockReq(token, JSON.stringify({
			activities: [{
				name: "Rocket League",
				type: 0,
				secrets: { join: "secret" }
			}]
		})),
		mockRes().res,
		{}
	);

	const own = mockRes();
	const other = mockRes();

	await mock.routes.get("GET /presence")?.(mockReq(undefined, ""), own.res, { userId: 7 });
	await mock.routes.get("GET /presence")?.(mockReq(undefined, ""), other.res, { userId: 8 });

	expect(own.json()).toEqual({
		helperConnected: true,
		users: [{
			userId: 7,
			activities: [presence.get(7)?.activities[0]]
		}]
	});
	expect((other.json() as { users: { activities: { secrets?: unknown }[] }[] }).users[0]?.activities[0]?.secrets).toBeUndefined();

	onUnload();
});

test("Discord API proxy stays off until an admin enables it", async () => {
	const mock = mockCtx();

	await onLoad(mock.ctx as TPluginCtx);

	const { token } = await mock.actions.get("linkHelper")?.({ userId: 7 }) as { token: string };
	const reply = mockRes();
	const req = mockReq(token, "");

	req.url = "/discord/application/1506330530394804254";

	await mock.routes.get("GET /discord/application/*")?.(req, reply.res, {});

	expect(reply.status()).toBe(403);

	onUnload();
});

test("enabled Discord API proxy returns the application card", async () => {
	const mock = mockCtx();
	const original = globalThis.fetch;

	globalThis.fetch = (async () =>
		new Response(JSON.stringify({
			id: "1506330530394804254",
			name: "Casualties Unknown"
		}), { status: 200 })) as unknown as typeof fetch;

	try {
		await onLoad(mock.ctx as TPluginCtx);
		await mock.actions.get("saveDiscordApiSettings")?.(
			{ userId: 1 },
			{
				enabled: true,
				rateLimit: 30,
				useProxy: false,
				proxyUrl: ""
			}
		);

		const { token } = await mock.actions.get("linkHelper")?.({ userId: 7 }) as { token: string };
		const reply = mockRes();
		const req = mockReq(token, "");

		req.url = "/discord/application/1506330530394804254";

		await mock.routes.get("GET /discord/application/*")?.(req, reply.res, {});

		expect(reply.status()).toBe(200);
		expect(reply.json()).toEqual({
			id: "1506330530394804254",
			name: "Casualties Unknown"
		});
	} finally {
		globalThis.fetch = original;
		onUnload();
	}
});

test("enabled Discord API proxy returns DetectableDB", async () => {
	const mock = mockCtx();
	const original = globalThis.fetch;

	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);

		if (url.endsWith("/applications/detectable"))
			return new Response(JSON.stringify([{
				id: "1506330530394804254",
				name: "Casualties Unknown"
			}]), { status: 200 });

		return new Response(JSON.stringify({
			executables: [],
			patterns: []
		}), { status: 200 });
	}) as unknown as typeof fetch;

	try {
		await onLoad(mock.ctx as TPluginCtx);
		await mock.actions.get("saveDiscordApiSettings")?.(
			{ userId: 1 },
			{
				enabled: true,
				rateLimit: 30,
				useProxy: false,
				proxyUrl: ""
			}
		);

		const { token } = await mock.actions.get("linkHelper")?.({ userId: 7 }) as { token: string };
		const reply = mockRes();

		await mock.routes.get("GET /discord/detectable")?.(mockReq(token, ""), reply.res, {});

		expect(reply.status()).toBe(200);
		expect(reply.json()).toEqual({
			apps: [{
				id: "1506330530394804254",
				name: "Casualties Unknown"
			}],
			exclusions: {
				executables: [],
				patterns: []
			}
		});
	} finally {
		globalThis.fetch = original;
		onUnload();
	}
});

test("Discord API proxy rate-limits each helper token", async () => {
	const mock = mockCtx();
	const original = globalThis.fetch;

	globalThis.fetch = (async () =>
		new Response(JSON.stringify({
			id: "1506330530394804254",
			name: "Casualties Unknown"
		}), { status: 200 })) as unknown as typeof fetch;

	try {
		await onLoad(mock.ctx as TPluginCtx);
		await mock.actions.get("saveDiscordApiSettings")?.(
			{ userId: 1 },
			{
				enabled: true,
				rateLimit: 1,
				useProxy: false,
				proxyUrl: ""
			}
		);

		const { token } = await mock.actions.get("linkHelper")?.({ userId: 7 }) as { token: string };
		const first = mockRes();
		const second = mockRes();
		const firstReq = mockReq(token, "");
		const secondReq = mockReq(token, "");

		firstReq.url = "/discord/application/1506330530394804254";
		secondReq.url = "/discord/application/1506330530394804254";

		await mock.routes.get("GET /discord/application/*")?.(firstReq, first.res, {});
		await mock.routes.get("GET /discord/application/*")?.(secondReq, second.res, {});

		expect(first.status()).toBe(200);
		expect(second.status()).toBe(429);
	} finally {
		globalThis.fetch = original;
		onUnload();
	}
});

test("authenticated artwork works independently of helper API access and can reuse the upstream proxy", async () => {
	const mock = mockCtx();
	const proxyUrl = "http://login:password@proxy.example:8080";
	const fetcher = spyOn(globalThis, "fetch");
	const image = "cdn/app-assets/123/456.png";

	await onLoad(mock.ctx as TPluginCtx);

	const get = async (resource: string, userId?: number) => {
		const req = mockReq(undefined, "");
		const reply = mockRes();

		req.url = `/plugins/sharkord-rpc/discord/artwork?resource=${encodeURIComponent(resource)}`;
		await mock.routes.get("GET /discord/artwork")!(req, reply.res, { userId });

		return reply.status();
	};

	const save = (enabled: boolean, cdnEnabled: boolean, cdnUseProxy = false) =>
		mock.actions.get("saveDiscordApiSettings")!({ userId: 7 }, {
			enabled, useProxy: true, proxyUrl, cdnEnabled, cdnUseProxy
		});

	try {
		expect(await get(image, 7)).toBe(403);
		await save(true, false);
		expect(await get(image, 7)).toBe(403);
		await save(false, true);

		const { token } = await mock.actions.get("linkHelper")!({ userId: 7 }) as { token: string };
		const helper = mockRes();

		await mock.routes.get("GET /discord/detectable")!(mockReq(token, ""), helper.res, {});
		expect(helper.status()).toBe(403);
		expect(await get(image)).toBe(401);
		expect(await get("https://example.com/icon.png", 7)).toBe(400);
		expect(await get("api/users/123", 7)).toBe(400);
		expect(fetcher).not.toHaveBeenCalled();

		fetcher.mockResolvedValueOnce(Response.json({ icon: "abc" }));
		expect(await get("api/applications/123/rpc", 7)).toBe(200);
		expect(fetcher.mock.calls[0][0]).toBe("https://discord.com/api/v10/applications/123/rpc");
		expect(fetcher.mock.calls[0][1]).toMatchObject({ proxy: proxyUrl, redirect: "error" });

		const png = () =>
			new Response("image", { headers: { "Content-Type": "image/png" } });

		fetcher.mockResolvedValueOnce(png());
		expect(await get(image, 7)).toBe(200);
		expect(fetcher.mock.calls[1][0]).toBe("https://cdn.discordapp.com/app-assets/123/456.png");
		expect(fetcher.mock.calls[1][1]).not.toHaveProperty("proxy");

		await save(false, true, true);
		fetcher.mockResolvedValueOnce(png());
		expect(await get("media/external/image.png?size=64", 7)).toBe(200);
		expect(fetcher.mock.calls[2][0]).toBe("https://media.discordapp.net/external/image.png?size=64");
		expect(fetcher.mock.calls[2][1]).toMatchObject({ proxy: proxyUrl, redirect: "error" });

		fetcher.mockResolvedValueOnce(new Response("<html>"));
		expect(await get(image, 7)).toBe(502);
		fetcher.mockResolvedValueOnce(new Response("large", { headers: { "Content-Type": "image/png", "Content-Length": "99999999" } }));
		expect(await get(image, 7)).toBe(502);

		const snapshot = mockRes();

		await mock.routes.get("GET /presence")!(mockReq(undefined, ""), snapshot.res, { userId: 7 });
		expect(snapshot.json()).toEqual({ users: [], helperConnected: false, cdnEnabled: true });
		await save(true, true);
		expect(mock.pushes.at(-1)).toEqual({ cdnEnabled: true });
		await save(true, false);
		expect(mock.pushes.at(-1)).toEqual({ cdnEnabled: false });
		expect(JSON.stringify(mock.pushes)).not.toContain(proxyUrl);
	} finally {
		fetcher.mockRestore();
		onUnload();
	}
});

test("join events go only to the caller's subscribed helper and stop after acknowledgement", async () => {
	const mock = mockCtx();

	await onLoad(mock.ctx as TPluginCtx);
	tokens.set("game", 8);
	tokens.set("other", 9);

	const game = { application_id: "123", name: "Game", type: 0, created_at: 37, secrets: { join: "private", spectate: "watch" } };

	presence.set(8, { activities: [game], seenAt: Date.now() });
	presence.set(7, { activities: [], seenAt: Date.now() });
	tokens.set("caller", 7);

	const action = mock.actions.get("enterActivity")!;
	const input = { userId: 8, applicationId: "123", createdAt: 37, action: "join" };

	const poll = async (token: string, event: string, ack?: string) => {
		const response = mockRes();
		const subscriptions = [{ applicationId: "123", event }];

		await mock.routes.get("POST /events")!(mockReq(token, JSON.stringify({ subscriptions, ack })), response.res, {});

		return response;
	};

	try {
		const own = mockRes();
		const viewer = mockRes();

		await mock.routes.get("GET /presence")!(mockReq(undefined, ""), own.res, { userId: 8 });
		await mock.routes.get("GET /presence")!(mockReq(undefined, ""), viewer.res, { userId: 7 });
		expect(own.cacheControl()).toBe("no-store");
		expect(viewer.cacheControl()).toBe("no-store");
		expect(JSON.stringify(own.json())).toContain("sessionActions");
		expect(JSON.stringify(viewer.json())).not.toContain("private");
		expect(await action({ userId: 7 }, { ...input, userId: 7 })).toEqual({ status: "unavailable" });
		expect(await action({ userId: 7 }, { ...input, action: "match" })).toEqual({ status: "unavailable" });
		expect(await action({ userId: 7 }, { ...input, createdAt: 36 })).toEqual({ status: "unavailable" });

		const invalid = await poll("bad", "ACTIVITY_JOIN");
		const other = await poll("other", "ACTIVITY_JOIN");
		const wrongEvent = await poll("caller", "ACTIVITY_SPECTATE");

		expect(invalid.status()).toBe(401);
		expect(await action({ userId: 7 }, input)).toEqual({ status: "queued" });
		expect(other.status()).toBe(0);
		expect(wrongEvent.json()).toEqual({ event: null });
		expect(wrongEvent.cacheControl()).toBe("no-store");
		expect(await action({ userId: 7 }, input)).toEqual({ status: "busy" });

		expect((await poll("other", "ACTIVITY_JOIN")).status()).toBe(409);
		other.close();

		const first = await poll("caller", "ACTIVITY_JOIN");
		const retry = await poll("caller", "ACTIVITY_JOIN");
		const { event } = first.json() as { event: { data: unknown; receipt: string } };

		expect(first.cacheControl()).toBe("no-store");
		expect(event.data).toEqual({ secret: "private" });
		expect(retry.json()).toEqual(first.json());

		const next = await poll("caller", "ACTIVITY_SPECTATE", event.receipt);

		expect(next.status()).toBe(0);
		expect(await action({ userId: 7 }, { ...input, action: "spectate" })).toEqual({ status: "queued" });
		expect(next.json()).toMatchObject({ event: { event: "ACTIVITY_SPECTATE", data: { secret: "watch" } } });
		expect(JSON.stringify(mock.privatePushes)).not.toContain("private");
		expect(JSON.stringify(mock.privatePushes)).not.toContain("watch");
	} finally {
		onUnload();
	}
});

test("reconnecting restores CDN settings and only the viewer's game requests", async () => {
	const mock = mockCtx();

	await onLoad(mock.ctx as TPluginCtx);

	try {
		const activity = { application_id: "123", name: "Game", type: 0, created_at: 37, secrets: { join: "private" } };

		presence.set(8, { activities: [activity], seenAt: Date.now() });
		presence.set(7, { activities: [], seenAt: Date.now() });
		await mock.actions.get("saveDiscordApiSettings")!({ userId: 7 }, { enabled: false, cdnEnabled: true });
		await mock.actions.get("enterActivity")!({ userId: 7 }, {
			userId: 8, applicationId: "123", createdAt: 37, action: "ask"
		});

		const host = mockRes();
		const viewer = mockRes();

		await mock.routes.get("GET /presence")!(mockReq(undefined, ""), host.res, { userId: 8 });
		await mock.routes.get("GET /presence")!(mockReq(undefined, ""), viewer.res, { userId: 9 });

		expect(host.json()).toMatchObject({ cdnEnabled: true, sessions: [{ action: "ask", from: "Ada" }] });
		expect(viewer.json()).toMatchObject({ cdnEnabled: true });
		expect(viewer.json()).not.toHaveProperty("sessions");
		expect(JSON.stringify(viewer.json())).not.toContain("private");
		expect(mock.pushes).toEqual([{ cdnEnabled: true }]);
	} finally {
		onUnload();
	}
});

test("an older helper can approve a request for a guest using the client relay", async () => {
	const mock = mockCtx();

	await onLoad(mock.ctx as TPluginCtx);

	try {
		tokens.set("host", 8);
		tokens.set("guest", 7);

		const game = { application_id: "123", name: "Chess", type: 0, created_at: 4, secrets: { join: "private" } };

		presence.set(8, { activities: [game], seenAt: Date.now() });
		presence.set(7, { activities: [], seenAt: Date.now() });

		const poll = mockRes();
		const subscriptions = [{ applicationId: "123", event: "ACTIVITY_JOIN_REQUEST" }];

		await mock.routes.get("POST /events")!(mockReq("host", JSON.stringify({ subscriptions })), poll.res, {});
		await mock.actions.get("enterActivity")!({ userId: 7 }, { userId: 8, applicationId: "123", createdAt: 4, action: "ask" });

		const { event } = poll.json() as { event: { id: string; receipt: string } };
		const get = mock.actions.get("gameEvent")!;
		const request = { id: event.id, applicationId: "123", action: "ask" };

		expect(await get({ userId: 8 }, request)).toHaveProperty("retryAfter");
		expect(await get({ userId: 7 }, request)).toEqual({});

		const response = mockRes();
		const answer = { id: event.id, applicationId: "123", accept: true };

		await mock.routes.get("POST /answer")!(mockReq("host", JSON.stringify(answer)), response.res, {});
		expect(response.json()).toEqual({ status: "queued" });

		const join = { ...request, action: "join" };
		const { command } = await get({ userId: 7 }, join) as { command: { receipt: string; data: unknown } };

		expect(command.receipt).not.toEqual(event.receipt);
		expect(command.data).toEqual({ secret: "private" });

		const duplicate = mockRes();
		const guest = { subscriptions: [{ applicationId: "123", event: "ACTIVITY_JOIN" }] };

		await mock.routes.get("POST /events")!(mockReq("guest", JSON.stringify(guest)), duplicate.res, {});
		expect(duplicate.status()).toBe(0);
		duplicate.close();
		await get({ userId: 7 }, { ...join, ack: command.receipt });
		expect(await get({ userId: 7 }, join)).toEqual({});
		expect(JSON.stringify(mock.privatePushes)).not.toContain("private");
	} finally {
		onUnload();
	}
});

test("client snapshots survive tab handoff and expire independently of direct and other devices", async () => {
	const mock = mockCtx();
	const now = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(now);

	mock.store.set(7, { helperToken: "legacy" });
	await onLoad(mock.ctx as TPluginCtx);

	const pairingId = createHash("sha256").update("legacy").digest("hex");

	const list = async () =>
		(await mock.actions.get("getHelperConnections")!({ userId: 7 }) as THelperConnections).connections;

	async function open(helperId: string, tabId = crypto.randomUUID()) {
		const link = { helperId, tabId, pairingId, helperVersion: "0.2.0", clientBuild: { version: "0.2.0" } };
		const { connectionId } = await mock.actions.get("openHelper")!({ userId: 7 }, link) as { connectionId: string };

		return {
			tabId,
			sync: (sequence: number, activities?: unknown[], userId = 7) =>
				mock.actions.get("syncHelper")!({ userId }, { connectionId, sequence, activities }),
			close: () =>
				mock.actions.get("closeHelper")!({ userId: 7 }, { connectionId })
		};
	}

	const legacy = async () =>
		mock.routes.get("POST /activity")!(mockReq("legacy", JSON.stringify({ activities: [{ name: "Legacy", created_at: 4 }] })), mockRes().res, {});

	const game = { name: "Chess", application_id: "123", type: 0, created_at: 1, secrets: { join: "hidden" } };

	try {
		const laptop = crypto.randomUUID();
		const a = await open(laptop);
		const b = await open(laptop);
		const desktopId = crypto.randomUUID();
		const desktop = await open(desktopId);

		expect(await a.sync(1, [game], 8)).toEqual({ accepted: false });
		expect(await a.sync(1, [game])).toEqual({ accepted: true });
		await b.sync(2);
		expect(await list()).toMatchObject([
			{ route: "client", helperId: laptop, tabId: a.tabId, publishing: true, activityCount: 1, heartbeatMs: 10_000 },
			{ route: "client", helperId: laptop, tabId: b.tabId, publishing: false, activityCount: 0, heartbeatMs: 10_000 },
			{ route: "client", helperId: desktopId, tabId: desktop.tabId }
		].sort((a, b) =>
			(a.helperId ?? "").localeCompare(b.helperId ?? "")));
		await desktop.sync(1, [game]);
		expect((await list()).filter((row) =>
			row.publishing)).toHaveLength(2);
		expect(mock.pushes).toHaveLength(2);
		expect(JSON.stringify(mock.pushes)).not.toContain("hidden");

		const latest = mock.pushes.at(-1) as { activities: { sourceId: string }[] };

		expect(latest.activities).toHaveLength(2);
		expect(latest.activities[0].sourceId).not.toBe(latest.activities[1].sourceId);
		await b.sync(4, [game]);
		expect(await a.sync(3, [])).toEqual({ accepted: false });
		await a.close();
		expect(mock.pushes).toHaveLength(2);
		await b.sync(5, []);
		expect(mock.pushes.at(-1)).toMatchObject({ activities: [{ name: "Chess" }] });

		const replacement = await open(laptop, b.tabId);

		await replacement.sync(6, [game]);
		await b.close();
		expect(await b.sync(7, [])).toEqual({ accepted: false });
		await legacy();
		expect((await list())).toHaveLength(3);
		clock.mockReturnValue(now + 20_000);
		await desktop.sync(2, [game]);
		clock.mockReturnValue(now + 31_000);
		await mock.expire();
		expect((await list())).toHaveLength(2);
		expect(mock.pushes.at(-1)).toMatchObject({ activities: [{ name: "Chess" }, { name: "Legacy" }] });
		mock.leave(7);
		expect(await list()).toHaveLength(0);
		expect(mock.pushes.at(-1)).toEqual({ userId: 7, activities: [] });
		expect(await desktop.sync(3, [game])).toEqual({ accepted: false });
		await legacy();
		expect(await list()).toHaveLength(0);
		await mock.routes.get("GET /presence")!(mockReq(undefined, ""), mockRes().res, { userId: 7 });
		await legacy();
		expect(await list()).toHaveLength(1);

		await mock.actions.get("unlinkHelper")!({ userId: 7 });
		expect(await mock.actions.get("openHelper")!({ userId: 7 }, {
			helperId: laptop, tabId: a.tabId, pairingId, helperVersion: "0.2.0", clientBuild: { version: "0.2.0" }
		})).toEqual({ connectionId: null });
		expect(await list()).toHaveLength(0);
	} finally {
		clock.mockRestore();
		onUnload();
	}
});

test("a closing publisher keeps its game through takeover and a reconnect replaces offline changes", async () => {
	const mock = mockCtx();
	const now = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(now);
	const user = { userId: 7 };

	mock.store.set(7, { helperToken: "paired" });
	await onLoad(mock.ctx as TPluginCtx);

	const link = {
		pairingId: createHash("sha256").update("paired").digest("hex"),
		helperId: crypto.randomUUID(), helperVersion: "0.2.0", clientBuild: { version: "0.2.0" }
	};

	async function open() {
		return await mock.actions.get("openHelper")!(user, { ...link, tabId: crypto.randomUUID() }) as { connectionId: string };
	}

	const publish = (tab: { connectionId: string }, sequence: number, name: string) =>
		mock.actions.get("syncHelper")!(user, { ...tab, sequence, activities: [{ name, created_at: 4 }] });

	try {
		const first = await open();
		const second = await open();

		await publish(first, 1, "Chess");
		await mock.actions.get("closeHelper")!(user, first);
		clock.mockReturnValue(now + 1000);
		await mock.expire();
		expect(mock.pushes).toHaveLength(1);
		await publish(second, 2, "Chess");
		expect(mock.pushes).toHaveLength(1);
		expect(await publish(first, 3, "Old")).toEqual({ accepted: false });
		await mock.actions.get("closeHelper")!(user, second);
		expect(mock.pushes.at(-1)).toEqual({ userId: 7, activities: [] });

		const reconnected = await open();

		await publish(reconnected, 4, "Go");
		await mock.actions.get("closeHelper")!(user, second);
		expect(mock.pushes).toHaveLength(3);
		expect(mock.pushes.at(-1)).toMatchObject({ activities: [{ name: "Go" }] });

		const frozen = await open();

		await mock.actions.get("closeHelper")!(user, reconnected);
		clock.mockReturnValue(now + 5000);
		await mock.expire();
		expect(mock.pushes.at(-1)).toEqual({ userId: 7, activities: [] });
		await publish(frozen, 5, "Current");
		expect(mock.pushes.at(-1)).toMatchObject({ activities: [{ name: "Current" }] });
	} finally {
		clock.mockRestore();
		onUnload();
	}
});
