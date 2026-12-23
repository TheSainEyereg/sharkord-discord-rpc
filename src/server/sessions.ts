import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { TActivity, TPrivatePush, TSessionNotice, TSessionRequest, TSessionResult } from "../contract";
import { sessionActions, withoutSecrets } from "../activity";
import { sendJson } from "./http";

type Entry = {
	notice: TSessionNotice;
	host: number;
	guest: number;
	recipient: number;
	partyId?: string;
	sessionKey: string;
	approved?: boolean;
	delivered?: boolean;
	receipt?: string;
};

type Poll = {
	subscriptions: { applicationId: string; event: string }[];
	finish: (event?: unknown) => void;
};

type Find = (id: number) => TActivity[] | undefined;
type Push = (id: number, data: TPrivatePush) => void;

const SESSION_MS = 90_000;
const LONG_POLL_MS = 30_000;
const SUBSCRIPTION_RETRY_MS = 5_000;
const entries = new Map<string, Entry>();
const polls = new Map<number, Poll>();

export function notices(userId: number) {
	return [...entries.values()].filter((entry) =>
		entry.recipient === userId && entry.notice.expires > Date.now()).map((entry) =>
		entry.notice);
}

function notify(userId: number, push: Push) {
	push(userId, { sessions: notices(userId) });
}

function activityFor(entry: Entry, find: Find) {
	const { applicationId, action } = entry.notice;

	const key = action === "spectate" ? "spectate" : "join";
	const required = action === "join" && !entry.approved ? "join" : key === "join" ? "ask" : "spectate";

	// SET_ACTIVITY refreshes created_at even when only the score changes.
	return find(entry.host)?.find((activity) =>
		activity.application_id === applicationId
		&& activity.party?.id === entry.partyId
		&& activity.secrets?.[key] === entry.sessionKey
		&& sessionActions(activity).includes(required));
}

const events = {
	join: "ACTIVITY_JOIN",
	spectate: "ACTIVITY_SPECTATE",
	ask: "ACTIVITY_JOIN_REQUEST",
	invite: "ACTIVITY_INVITE"
};

function deliver(userId: number, find: Find) {
	const poll = polls.get(userId);

	if (!poll)
		return;

	for (const entry of entries.values()) {
		const { notice, recipient, delivered, host, guest } = entry;

		if (recipient !== userId || delivered || notice.expires <= Date.now())
			continue;

		const { applicationId, action, id, from } = notice;
		const event = events[action];

		if (!poll.subscriptions.some((sub) =>
			sub?.applicationId === applicationId && sub.event === event))
			continue;

		const activity = activityFor(entry, find);

		if (!activity)
			continue;

		const user = { id: String(action === "ask" ? guest : host), username: from, discriminator: "0", avatar: null };
		let data;

		if (action === "ask")
			data = { user };
		else if (action === "invite")
			data = { user, type: 1, activity: withoutSecrets(activity), channel_id: "0", message_id: id };
		else
			data = { secret: activity.secrets?.[action] };

		// A completed HTTP write alone cannot tell us whether the IPC write succeeded.
		entry.receipt ??= randomBytes(16).toString("hex");
		poll.finish({ applicationId, event, data, id, receipt: entry.receipt });

		return;
	}
}

export function pollEvents(userId: number, subscriptions: unknown, res: ServerResponse, find: Find, push: Push, ack?: unknown) {
	if (!Array.isArray(subscriptions) || subscriptions.length > 128) {
		sendJson(res, 400, { error: "invalid subscriptions" });

		return;
	}

	if (typeof ack === "string")
		for (const [id, entry] of entries) {
			if (entry.recipient !== userId || entry.receipt !== ack)
				continue;

			entry.delivered = true;
			entry.receipt = undefined;

			if (entry.notice.action === "join" || entry.notice.action === "spectate") {
				entries.delete(id);
				notify(userId, push);
				push(userId, { message: `Sent to ${entry.notice.game}.` });
			}

			break;
		}

	if (polls.has(userId)) {
		sendJson(res, 409, { error: "poll already open" });

		return;
	}

	const close = () => {
		clearTimeout(timer);
		res.off("close", close);
		polls.delete(userId);
	};

	const finish = (event?: unknown) => {
		close();

		if (!res.destroyed)
			sendJson(res, 200, { event: event ?? null });
	};

	// A game launched after this request began can only subscribe on the next poll.
	const waiting = [...entries.values()].some((entry) =>
		entry.recipient === userId && !entry.delivered && entry.notice.expires > Date.now());

	const timer = setTimeout(finish, waiting ? SUBSCRIPTION_RETRY_MS : LONG_POLL_MS);

	res.once("close", close);
	polls.set(userId, { subscriptions, finish });
	deliver(userId, find);
}

function add(entry: Entry, find: Find, push: Push): TSessionResult {
	const { recipient, notice } = entry;
	const direct = notice.action === "join" || notice.action === "spectate";
	let count = 0;

	for (const other of entries.values()) {
		if (other.recipient !== recipient)
			continue;

		count++;

		if (direct && ["join", "spectate"].includes(other.notice.action))
			return { status: "busy" };

		if (entry.guest === other.guest && entry.host === other.host && notice.applicationId === other.notice.applicationId)
			return { status: "busy" };
	}

	if (count >= 8)
		return { status: "busy" };

	entries.set(notice.id, entry);
	deliver(recipient, find);

	// Refresh the helper's subscription list if the current poll did not match.
	polls.get(recipient)?.finish();

	if (!direct || !entry.receipt || entry.approved)
		notify(recipient, push);

	return { status: direct ? "queued" : "sent" };
}

export function enterActivity(caller: number, name: string, payload: unknown, find: Find, push: Push): TSessionResult {
	const { userId, applicationId, action, createdAt } = (payload ?? {}) as TSessionRequest;

	if (caller === userId || !Number.isSafeInteger(userId) || typeof action !== "string" || !Object.hasOwn(events, action))
		return { status: "unavailable" };

	const host = action === "invite" ? caller : userId;
	const guest = action === "invite" ? userId : caller;

	const activity = find(host)?.find((item) =>
		item.application_id === applicationId && item.created_at === createdAt);

	const sessionKey = activity?.secrets?.[action === "spectate" ? "spectate" : "join"];

	if (!activity || !sessionKey || !sessionActions(activity).includes(action === "invite" ? "ask" : action))
		return { status: "unavailable" };

	if (!find(guest))
		return { status: "offline" };

	const id = randomBytes(8).readBigUInt64BE().toString();
	const recipient = action === "ask" ? host : guest;
	const notice = { id, action, applicationId, game: activity.name, from: name, expires: Date.now() + SESSION_MS };

	return add({ recipient, host, guest, partyId: activity.party?.id, sessionKey, notice }, find, push);
}

export function answerActivity(userId: number, payload: unknown, find: Find, push: Push, app?: string): TSessionResult {
	const { id, accept } = (payload ?? {}) as { id: string; accept: boolean };
	const entry = entries.get(id);

	if (!entry || entry.recipient !== userId || typeof accept !== "boolean" || (app !== undefined && app !== entry.notice.applicationId))
		return { status: "unavailable" };

	const { host, guest, notice } = entry;
	const offer = notice.action === "ask" || notice.action === "invite";

	if (accept && !offer)
		return { status: "unavailable" };

	if (notice.expires <= Date.now() || !activityFor(entry, find)) {
		entries.delete(id);
		notify(userId, push);

		return { status: "unavailable" };
	}

	const sender = userId === guest ? host : guest;

	if (!accept) {
		entries.delete(id);
		notify(userId, push);

		if (offer)
			push(sender, { message: `Request for ${notice.game} declined.` });

		return { status: "declined" };
	}

	if (!find(guest))
		return { status: "offline" };

	entries.delete(id);

	const next = { ...notice, action: "join" as const, expires: Date.now() + SESSION_MS };
	const result = add({ ...entry, notice: next, approved: true, delivered: false, receipt: undefined, recipient: guest }, find, push);

	if (result.status === "queued") {
		if (userId !== guest)
			notify(userId, push);

		push(sender, { message: `Request for ${notice.game} accepted.` });
	} else
		entries.set(id, entry);

	return result;
}

export function expireSessions(find: Find, push: Push) {
	for (const [id, entry] of entries)
		if (entry.notice.expires <= Date.now() || !activityFor(entry, find)) {
			entries.delete(id);
			notify(entry.recipient, push);

			if (entry.notice.action === "join" || entry.notice.action === "spectate")
				push(entry.guest, { message: `Session for ${entry.notice.game} expired.` });
		}
}

export function cancelSessions(userId?: number, push?: Push) {
	for (const [id, entry] of entries)
		if (userId === undefined || entry.host === userId || entry.guest === userId) {
			entries.delete(id);

			if (push)
				notify(entry.recipient, push);
		}

	for (const [id, poll] of polls)
		if (userId === undefined || userId === id)
			poll.finish();
}
