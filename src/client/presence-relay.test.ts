import { expect, spyOn, test } from "bun:test";
import { startPresenceRelay } from "./presence-relay";

class Socket extends EventTarget {
	readyState = WebSocket.OPEN;
	frames: object[] = [];

	send(text: string) {
		this.frames.push(JSON.parse(text));
	}

	receive(message: object) {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
	}
}

test("only acknowledge snapshots after Sharkord accepts them, including standby heartbeats", async () => {
	const socket = new Socket();
	const updates: object[] = [];
	const closed: string[] = [];
	let failed = false;
	const reply = Promise.withResolvers<{ accepted: boolean }>();

	const relay = startPresenceRelay(socket as unknown as WebSocket, {
		open: async () =>
			({ connectionId: "link" }),
		sync: async (snapshot) => {
			updates.push(snapshot);

			return snapshot.sequence === 1 ? reply.promise : { accepted: false };
		},
		close: async (id) => {
			closed.push(id);
		}
	}, () => {
		failed = true;
	});

	socket.receive({ type: "subscriptions" });
	socket.receive({ type: "snapshot", sequence: 1 });
	await Bun.sleep(0);
	expect(socket.frames).toEqual([]);
	reply.resolve({ accepted: true });
	await Bun.sleep(0);
	expect(relay.connectionId).toBe("link");
	socket.receive({ type: "snapshot", sequence: 2, activities: [] });
	await Bun.sleep(0);
	expect(failed).toBe(true);
	expect(socket.frames).toEqual([{ type: "snapshotAck", sequence: 1 }]);
	expect(updates).toEqual([
		{ connectionId: "link", sequence: 1, activities: undefined },
		{ connectionId: "link", sequence: 2, activities: [] }
	]);
	relay.stop();
	relay.stop();
	await Bun.sleep(0);
	expect(closed).toEqual(["link"]);
});

test("close a delayed registration after disconnect without forwarding stale data", async () => {
	const socket = new Socket();
	const opening = Promise.withResolvers<{ connectionId: string }>();
	const closed: string[] = [];

	const relay = startPresenceRelay(socket as unknown as WebSocket, {
		open: () =>
			opening.promise,
		sync: async () =>
			({ accepted: true }),
		close: async (id) => {
			closed.push(id);
		}
	}, () =>
		expect.unreachable());

	socket.receive({ type: "snapshot", sequence: 1, activities: [] });
	relay.stop();
	opening.resolve({ connectionId: "old" });
	await Bun.sleep(0);
	expect(closed).toEqual(["old"]);
	expect(socket.frames).toEqual([]);
});

test("discard queued activity after sleep and request a fresh connection once", async () => {
	const socket = new Socket();
	const clock = spyOn(Date, "now").mockReturnValue(100);
	const sent: number[] = [];
	let reconnects = 0;

	const relay = startPresenceRelay(socket as unknown as WebSocket, {
		open: async () =>
			({ connectionId: "link" }),
		sync: async ({ sequence }) => {
			sent.push(sequence);

			return { accepted: true };
		},
		close: async () => {}
	}, () => {
		reconnects++;
	});

	try {
		socket.receive({ type: "snapshot", sequence: 1, activities: [] });
		await Bun.sleep(0);
		clock.mockReturnValue(60_100);
		socket.receive({ type: "snapshot", sequence: 2, activities: [] });
		await Bun.sleep(0);
		relay.checkDeadline();
		expect(sent).toEqual([1]);
		expect(reconnects).toBe(1);
	} finally {
		relay.stop();
		clock.mockRestore();
	}
});
