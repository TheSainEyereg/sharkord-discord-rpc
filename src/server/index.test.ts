import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, test } from "bun:test";
import { onLoad, onUnload, presence, tokens, type TPluginCtx } from "./index";

const mockCtx = () => {
	const logs: string[] = [];

	const routes = new Map<string, (
		req: IncomingMessage,
		res: ServerResponse,
		routeCtx: { userId?: number }
	) => unknown>();

	const actions = new Map<string, (ctx: { userId: number }) => Promise<unknown>>();
	const store = new Map<number, { helperToken?: string }>();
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
			error() {}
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
				executes: (ctx: { userId: number }) => Promise<unknown>;
			}) {
				actions.set(action.name, action.executes);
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
		routes,
		actions,
		store,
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

	return {
		res: {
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
