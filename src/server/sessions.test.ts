import { clearTabs, clientActivities, openTab, syncTab } from "./client-presence";
import { afterEach, expect, spyOn, test } from "bun:test";
import { answerActivity, cancelSessions, enterActivity, expireSessions, gameEvent, notices } from "./sessions";
import type { TActivity, TPrivatePush } from "../contract";

afterEach(() =>
	cancelSessions());

function setup() {
	const game: TActivity = {
		application_id: "123", created_at: 11, type: 0, name: "Game",
		party: { id: "lobby", privacy: 0, size: [1, 2] }, secrets: { join: "private" }
	};

	const find = (id: number) =>
		id === 1 ? [game] : [];

	const pushes: TPrivatePush[] = [];

	const push = (_id: number, data: TPrivatePush) =>
		pushes.push(data);

	const enter = (action: "ask" | "invite" | "join") =>
		enterActivity(action === "invite" ? 1 : 2, "Ada", {
			userId: action === "invite" ? 2 : 1, applicationId: "123", createdAt: 11, action
		}, find, push);

	const answer = (userId: number, id: string, accept: boolean, app?: string) =>
		answerActivity(userId, { id, accept }, find, push, app);

	return { enter, answer, find, push, pushes, game };
}

test("private parties require approval and only the host can approve a join request", () => {
	const { enter, answer, pushes } = setup();

	expect(enter("join").status).toBe("unavailable");
	expect(enter("ask").status).toBe("sent");

	const [{ id }] = notices(1);

	expect(notices(2)).toEqual([]);
	expect(answer(2, id, true).status).toBe("unavailable");
	expect(answer(1, id, true, "999").status).toBe("unavailable");
	expect(answer(1, id, true).status).toBe("queued");
	expect(answer(1, id, true).status).toBe("unavailable");
	expect(notices(2)[0].action).toBe("join");
	expect(JSON.stringify(pushes)).not.toContain("private");
});

test("invitations survive score updates but not a lobby change or a full party", () => {
	const { enter, answer, game, find, push } = setup();

	expect(enter("invite").status).toBe("sent");

	const [{ id }] = notices(2);

	expect(answer(1, id, true).status).toBe("unavailable");
	game.created_at++;
	expect(answer(2, id, true).status).toBe("queued");
	game.party = { id: "new", size: [1, 2] };
	expireSessions(find, push);
	expect(notices(2)).toEqual([]);
	game.created_at--;
	enter("invite");
	game.party.size = [2, 2];
	expect(answer(2, notices(2)[0].id, true).status).toBe("unavailable");
});

test("declining or unlinking cancels outstanding requests", () => {
	const { enter, answer, push } = setup();

	enter("ask");
	expect(answer(1, notices(1)[0].id, false).status).toBe("declined");
	expect(notices(2)).toEqual([]);
	enter("invite");
	cancelSessions(1, push);
	expect(notices(2)).toEqual([]);
});

test("only the recipient can claim a command and retries keep its receipt", () => {
	const { enter, find, push, game } = setup();

	game.party!.privacy = 1;
	enter("join");

	const [notice] = notices(2);

	expect(gameEvent(1, notice, find, push)).toEqual({});
	expect(gameEvent(2, { ...notice, applicationId: "456" }, find, push)).toEqual({});

	const first = gameEvent(2, notice, find, push).command!;

	expect(first.data).toEqual({ secret: "private" });
	expect(gameEvent(2, notice, find, push).retryAfter).toBeGreaterThan(0);

	const now = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(now + 5000);

	try {
		expect(gameEvent(2, notice, find, push).command).toEqual(first);
		gameEvent(1, { ...notice, ack: first.receipt }, find, push);
		expect(notices(2)).toHaveLength(1);
		gameEvent(2, { ...notice, ack: first.receipt }, find, push);
		expect(notices(2)).toEqual([]);
	} finally {
		clock.mockRestore();
	}
});

test("a stale game or UI decline cannot cancel an invite that already became a join", () => {
	const { enter, answer, find, push } = setup();

	enter("invite");

	const [notice] = notices(2);

	expect(answer(2, notice.id, true).status).toBe("queued");
	expect(answer(2, notice.id, false, "123").status).toBe("unavailable");
	expect(answerActivity(2, { ...notice, accept: false }, find, push).status).toBe("unavailable");
	expect(notices(2)[0].action).toBe("join");
});

test("route the selected lobby and approved join to their own publishers across a handoff", () => {
	const { push } = setup();

	const find = (id: number) =>
		clientActivities(id);

	function connect(userId: number, helperId = crypto.randomUUID()) {
		const tabId = crypto.randomUUID();
		const { connectionId } = openTab(userId, { helperId, tabId, helperVersion: "1.0.0", clientBuild: { version: "1.0.0" } });

		return {
			connectionId, tabId, helperId,
			publish(sequence: number, join?: string) {
				const activities = join ? [{ application_id: "123", name: "Game", created_at: 4, secrets: { join } }] : [];

				expect(syncTab(userId, { connectionId, sequence, activities })).toBe(true);
			}
		};
	}

	try {
		const host = connect(1);
		const other = connect(1);
		const standby = connect(1, host.helperId);
		const guest = connect(2);
		const guestTab = connect(2, guest.helperId);
		const laptop = connect(2);

		other.publish(1, "wrong");
		host.publish(1, "selected");
		guest.publish(1);
		laptop.publish(1);

		const [{ sourceId }] = find(1)!;

		expect(enterActivity(2, "Ada", {
			tabId: guestTab.tabId, userId: 1, applicationId: "123", createdAt: 4, action: "ask", sourceId
		}, find, push)).toEqual({ status: "sent" });

		const [ask] = notices(1);

		const claim = (connectionId?: string) =>
			gameEvent(1, { ...ask, connectionId }, find, push);

		expect(claim()).toEqual({});
		expect(claim(other.connectionId)).toEqual({});
		expect(claim(standby.connectionId)).toEqual({});

		const first = claim(host.connectionId);

		expect(first.command?.event).toBe("ACTIVITY_JOIN_REQUEST");
		standby.publish(2, "selected");
		expect(claim(host.connectionId)).toEqual({});
		expect(claim(standby.connectionId).retryAfter).toBeGreaterThan(0);

		const approve = (connectionId?: string) =>
			answerActivity(1, { id: ask.id, accept: true, connectionId }, find, push, "123");

		expect(approve()).toEqual({ status: "unavailable" });
		expect(approve(other.connectionId)).toEqual({ status: "unavailable" });
		expect(approve(standby.connectionId)).toEqual({ status: "queued" });

		const [join] = notices(2);

		expect(gameEvent(2, { ...join, connectionId: laptop.connectionId }, find, push)).toEqual({});
		expect(gameEvent(2, { ...join, connectionId: guest.connectionId }, find, push).command?.data).toEqual({ secret: "selected" });
	} finally {
		clearTabs();
	}
});
