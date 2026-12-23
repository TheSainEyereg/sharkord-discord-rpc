import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, spyOn, test } from "bun:test";
import { onLoad, onUnload, presence, tokens, type TPluginCtx } from "./index";

const mockCtx = () => {
	const logs: string[] = [];

	const routes = new Map<string, (
		req: IncomingMessage,
		res: ServerResponse,
		routeCtx: { userId?: number }
	) => unknown>();

	const actions = new Map<string, (ctx: { userId: number }, payload?: unknown) => Promise<unknown>>();
	const store = new Map<number, { helperToken?: string }>();
	const storage = new Map<string, unknown>();
	const errors: string[] = [];
	const pushes: unknown[] = [];
	let enabled = false;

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
				executes: (ctx: { userId: number }, payload?: unknown) => Promise<unknown>;
			}) {
				actions.set(action.name, action.executes);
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
			async set(userId: number, data: { helperToken?: string }) {
				store.set(userId, data);
			},
			async update(userId: number, updater: (current: { helperToken?: string }) => { helperToken?: string }) {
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
		tasks: {
			register() {
				return () => {};
			}
		},
		push: {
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
		store,
		storage,
		pushes,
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

	return {
		res: {
			once: events.once.bind(events),
			off: events.off.bind(events),
			writeHead(code: number) {
				status = code;
			},
			end(data: string) {
				payload = data;
			}
		} as ServerResponse,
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
		expect(snapshot.json()).toEqual({ users: [], cdnEnabled: true });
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
