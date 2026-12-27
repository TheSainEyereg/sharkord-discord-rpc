import { afterEach, expect, test } from "bun:test";
import { discover } from "./helper-socket";

const servers: Bun.Server<undefined>[] = [];

function listen(greet = true, delay = 0) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req, server) {
			if (!server.upgrade(req))
				return new Response(null, { status: 400 });
		},
		websocket: {
			async open(socket) {
				if (delay)
					await Bun.sleep(delay);

				if (greet)
					socket.send(JSON.stringify({ version: 1, challenge: "a".repeat(64) }));
			},
			message() {}
		}
	});

	servers.push(server);

	return server;
}

afterEach(() => {
	for (const server of servers.splice(0))
		void server.stop(true);
});

const accept = async () =>
	true;

test("reconnect tries the last working port first", async () => {
	const first = listen();
	const last = listen();
	const local = await discover([first.port!, last.port!], last.port!, new AbortController().signal, accept);

	expect(local?.port).toBe(last.port!);
	expect(first.pendingWebSockets).toBe(0);
	expect(local?.socket.readyState).toBe(WebSocket.OPEN);
	local?.socket.close();
});

test("silent ports and helpers for other accounts do not delay a working port", async () => {
	const silent = listen(false);
	const other = listen();
	const helper = listen();
	const ports = [silent.port!, other.port!, helper.port!];

	const local = await discover(ports, silent.port!, new AbortController().signal, async ({ port }) =>
		port === helper.port!);

	expect(local?.port).toBe(helper.port!);
	await Bun.sleep(20);
	expect(silent.pendingWebSockets).toBe(0);
	expect(other.pendingWebSockets).toBe(0);
	local?.socket.close();
}, 1000);

test("a rejected helper cannot stop discovery or keep its socket open", async () => {
	const server = listen();

	const local = await discover([server.port!], undefined, new AbortController().signal, async () =>
		false);

	expect(local).toBeUndefined();
	await Bun.sleep(20);
	expect(server.pendingWebSockets).toBe(0);
});

test("unmount cancels an outstanding handshake", async () => {
	const server = listen(false);
	const controller = new AbortController();
	const result = discover([server.port!], undefined, controller.signal, accept);

	await Bun.sleep(20);
	controller.abort();
	expect(await result).toBeUndefined();
	await Bun.sleep(20);
	expect(server.pendingWebSockets).toBe(0);
}, 1000);

test("delayed WebSocket greetings survive the normal message timeout", async () => {
	const server = listen(true, 1300);
	const local = await discover([server.port!], undefined, new AbortController().signal, accept);

	expect(local?.port).toBe(server.port);
	local?.socket.close();
});
