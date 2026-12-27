import { afterEach, expect, test } from "bun:test";
import type { TActivity, TGameCommand, TPrivatePush } from "../contract";
import { answerActivity, cancelSessions, enterActivity, gameEvent, notices } from "../server/sessions";
import { createGameRelay } from "./game-relay";

class Socket extends EventTarget {
	readyState = WebSocket.OPEN;
	frames: { type: string; command?: TGameCommand; ok?: boolean }[] = [];

	send(text: string) {
		this.frames.push(JSON.parse(text));
	}

	receive(message: object) {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
	}

	subscribe(...events: string[]) {
		this.receive({ type: "subscriptions", subscriptions: events.map((event) =>
			({ applicationId: "123", event })) });
	}
}

const cleanups: (() => void)[] = [];

afterEach(() => {
	for (const stop of cleanups.splice(0))
		stop();

	cancelSessions();
});

function setup() {
	const game: TActivity = {
		application_id: "123", type: 0, name: "Chess", created_at: 4, secrets: { join: "join-key", spectate: "watch-key" }
	};

	const find = (id: number) =>
		id === 1 ? [game] : [];

	const pushes: TPrivatePush[] = [];
	const clients = new Map<number, ReturnType<typeof createGameRelay>[]>();

	function push(id: number, data: TPrivatePush) {
		pushes.push(data);

		if ("sessions" in data)
			for (const client of clients.get(id) ?? [])
				client.update(data.sessions);
	}

	function connect(id: number) {
		const socket = new Socket();

		const relay = createGameRelay(socket as unknown as WebSocket, async (request) =>
			gameEvent(id, request, find, push), async (request) =>
			answerActivity(id, request, find, push, request.applicationId));

		clients.set(id, [...clients.get(id) ?? [], relay]);
		relay.update(notices(id));
		cleanups.push(relay.stop);

		return socket;
	}

	function enter(action: "invite" | "join" | "spectate" | "ask") {
		const invite = action === "invite";

		return enterActivity(invite ? 1 : 2, "Ada", {
			userId: invite ? 2 : 1, applicationId: "123", createdAt: 4, action
		}, find, push);
	}

	return { connect, enter, pushes };
}

test("late game subscriptions deliver join and spectate once across tabs and require an IPC receipt", async () => {
	const { connect, enter, pushes } = setup();
	const first = connect(2);
	const second = connect(2);

	expect(enter("join").status).toBe("queued");
	first.subscribe("ACTIVITY_SPECTATE");
	await Bun.sleep(0);
	expect(first.frames).toEqual([{ type: "events" }]);
	first.subscribe("ACTIVITY_JOIN", "ACTIVITY_SPECTATE");
	second.subscribe("ACTIVITY_JOIN");
	await Bun.sleep(0);

	const join = first.frames[1].command!;

	expect(join.data).toEqual({ secret: "join-key" });
	expect(second.frames).toHaveLength(1);
	first.receive({ type: "ack", receipt: "wrong" });
	expect(notices(2)).toHaveLength(1);
	first.receive({ type: "ack", receipt: join.receipt });
	expect(notices(2)).toEqual([]);
	expect(enter("spectate").status).toBe("queued");
	await Bun.sleep(0);
	expect(first.frames[2].command?.data).toEqual({ secret: "watch-key" });
	expect(JSON.stringify(pushes)).not.toContain("-key");
});

test("accepting an invite in the game reuses the notice id with a new receipt", async () => {
	const { connect, enter } = setup();
	const guest = connect(2);

	guest.subscribe("ACTIVITY_INVITE", "ACTIVITY_JOIN");
	enter("invite");
	await Bun.sleep(0);

	const offer = guest.frames[1].command!;

	expect(JSON.stringify(offer)).not.toContain("join-key");
	guest.receive({ type: "ack", receipt: offer.receipt });
	expect(notices(2)[0].action).toBe("invite");
	guest.receive({ type: "answer", id: offer.id, applicationId: "123", accept: true });
	await Bun.sleep(0);

	const join = guest.frames.find((frame) =>
		frame.command?.event === "ACTIVITY_JOIN")!.command!;

	expect(join.id).toBe(offer.id);
	expect(join.receipt).not.toBe(offer.receipt);
	expect(guest.frames.at(-1)).toMatchObject({ type: "answerResult", ok: true });
	guest.receive({ type: "ack", receipt: join.receipt });
	expect(notices(2)).toEqual([]);
});

test("a game can decline a join request or accept it for the guest", async () => {
	const { connect, enter } = setup();
	const host = connect(1);
	const guest = connect(2);

	host.subscribe("ACTIVITY_JOIN_REQUEST");
	guest.subscribe("ACTIVITY_JOIN");

	for (const accept of [false, true]) {
		enter("ask");
		await Bun.sleep(0);

		const command = host.frames.at(-1)!.command!;

		expect(command.event).toBe("ACTIVITY_JOIN_REQUEST");
		host.receive({ type: "ack", receipt: command.receipt });
		host.receive({ type: "answer", id: command.id, applicationId: "123", accept });
		await Bun.sleep(0);
		expect(host.frames.at(-1)).toMatchObject({ type: "answerResult", ok: true });
		expect(notices(1)).toEqual([]);
		expect(notices(2)).toHaveLength(accept ? 1 : 0);
	}

	expect(guest.frames[1].command?.event).toBe("ACTIVITY_JOIN");
});

test("stopping the relay discards in-flight commands and detaches the socket", async () => {
	const socket = new Socket();
	let answers = 0;

	const relay = createGameRelay(socket as unknown as WebSocket, async () =>
		({ command: { applicationId: "123", id: "1", event: "ACTIVITY_JOIN", receipt: "r", data: { secret: "key" } } }), async () => {
		answers++;

		return { status: "queued" };
	});

	socket.subscribe("ACTIVITY_JOIN");
	relay.update([{ applicationId: "123", id: "1", action: "join", expires: Date.now() + 1000, game: "Chess", from: "Ada" }]);
	relay.stop();
	socket.receive({ type: "answer", id: "1", applicationId: "123", accept: true });
	await Bun.sleep(0);
	expect(socket.frames).toEqual([{ type: "events" }]);
	expect(answers).toBe(0);
});
