import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { GAME_DELIVERY_MS, gameEvents as events } from "../contract";
import type { TGameCommand, TGameDelivery, TActivity, TPrivatePush, TSessionNotice, TSessionRequest, TSessionResult } from "../contract";
import { sessionActions, withoutSecrets } from "../activity";
import { publishingSource, sourceConnected, sourceForTab } from "./client-presence";
import { sendJson } from "./http";

type Entry = {
	notice: TSessionNotice;
	host: number;
	hostSource?: string;
	// Unclaimed invitations can go to the first subscribed game. Null pins a legacy helper.
	guestSource?: string | null;
	guest: number;
	recipient: number;
	partyId?: string;
	sessionKey: string;
	approved?: boolean;
	delivered?: boolean;
	receipt?: string;
	delivery?: { route: "direct" | "client"; until: number };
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
		&& activity.sourceId === entry.hostSource
		&& activity.party?.id === entry.partyId
		&& activity.secrets?.[key] === entry.sessionKey
		&& sessionActions(activity).includes(required));
}

function commandFor(entry: Entry, find: Find, route: "direct" | "client"): TGameCommand | undefined {
	const activity = activityFor(entry, find);

	if (!activity)
		return;

	const { applicationId, action, id, from } = entry.notice;
	const user = { id: String(action === "ask" ? entry.guest : entry.host), username: from, discriminator: "0", avatar: null };
	let data;

	if (action === "ask")
		data = { user };
	else if (action === "invite")
		data = { user, type: 1, activity: withoutSecrets(activity), channel_id: "0", message_id: id };
	else
		data = { secret: activity.secrets?.[action] };

	// Keep the receipt across retries. An accepted invite becomes a separate join command.
	entry.receipt ??= randomBytes(16).toString("hex");
	entry.delivery = { route, until: Date.now() + GAME_DELIVERY_MS };

	return { applicationId, event: events[action], data, id, receipt: entry.receipt };
}

function acknowledge(entry: Entry, push: Push) {
	entry.delivered = true;
	entry.receipt = undefined;
	entry.delivery = undefined;

	if (entry.notice.action === "join" || entry.notice.action === "spectate") {
		entries.delete(entry.notice.id);
		notify(entry.recipient, push);
		push(entry.recipient, { message: `Sent to ${entry.notice.game}.` });
	}
}

function addressedTo(entry: Entry, source: string | null) {
	if (entry.recipient === entry.host)
		return (entry.hostSource ?? null) === source;

	return entry.guestSource === undefined || entry.guestSource === source;
}

export function gameEvent(userId: number, payload: unknown, find: Find, push: Push): TGameDelivery {
	const { id, action, applicationId, ack, connectionId } = (payload ?? {}) as Partial<TSessionNotice> & { ack?: string; connectionId?: string };
	const entry = id && entries.get(id);

	if (!entry || entry.recipient !== userId || entry.delivered || entry.notice.expires <= Date.now()
		|| entry.notice.applicationId !== applicationId || entry.notice.action !== action)
		return {};

	const source = connectionId === undefined ? null : publishingSource(userId, connectionId);

	if (source === undefined || !addressedTo(entry, source))
		return {};

	if (ack !== undefined) {
		if (typeof ack === "string" && ack === entry.receipt)
			acknowledge(entry, push);

		return {};
	}

	// Several tabs can receive the same notice. Only one should forward the command.
	const retryAfter = (entry.delivery?.until ?? 0) - Date.now();

	if (retryAfter > 0)
		return { retryAfter };

	const command = commandFor(entry, find, "client");

	if (command && entry.recipient === entry.guest)
		entry.guestSource = source;

	return command ? { command } : {};
}

function deliver(userId: number, find: Find) {
	const poll = polls.get(userId);

	if (!poll)
		return;

	for (const entry of entries.values()) {
		const { notice, recipient, delivered } = entry;

		if (!addressedTo(entry, null) || recipient !== userId || delivered || notice.expires <= Date.now())
			continue;

		const { applicationId, action } = notice;

		if (!poll.subscriptions.some((sub) =>
			sub?.applicationId === applicationId && sub.event === events[action]))
			continue;

		if (entry.delivery?.route === "client" && entry.delivery.until > Date.now())
			continue;

		const command = commandFor(entry, find, "direct");

		if (!command)
			continue;

		if (entry.recipient === entry.guest)
			entry.guestSource = null;

		poll.finish(command);

		return;
	}
}

export function pollEvents(userId: number, subscriptions: unknown, res: ServerResponse, find: Find, push: Push, ack?: unknown) {
	if (!Array.isArray(subscriptions) || subscriptions.length > 128) {
		sendJson(res, 400, { error: "invalid subscriptions" });

		return;
	}

	if (typeof ack === "string")
		for (const entry of entries.values()) {
			if (!addressedTo(entry, null) || entry.recipient !== userId || entry.receipt !== ack)
				continue;

			acknowledge(entry, push);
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
	const { userId, applicationId, action, createdAt, sourceId, tabId } = (payload ?? {}) as TSessionRequest;

	if (caller === userId || !Number.isSafeInteger(userId) || typeof action !== "string" || !Object.hasOwn(events, action))
		return { status: "unavailable" };

	const host = action === "invite" ? caller : userId;
	const guest = action === "invite" ? userId : caller;

	const matches = find(host)?.filter((item) =>
		item.application_id === applicationId && item.created_at === createdAt);

	const activity = matches?.find((item) =>
		item.sourceId === sourceId) ?? (sourceId === undefined && matches?.length === 1 ? matches[0] : undefined);

	const sessionKey = activity?.secrets?.[action === "spectate" ? "spectate" : "join"];

	if (!activity || !sessionKey || !sessionActions(activity).includes(action === "invite" ? "ask" : action))
		return { status: "unavailable" };

	if (!find(guest))
		return { status: "offline" };

	const id = randomBytes(8).readBigUInt64BE().toString();
	const recipient = action === "ask" ? host : guest;
	const notice = { id, action, applicationId, game: activity.name, from: name, expires: Date.now() + SESSION_MS };

	const guestSource = action === "invite" ? undefined : sourceForTab(caller, tabId);

	return add({ recipient, host, guest, hostSource: activity.sourceId, guestSource, partyId: activity.party?.id, sessionKey, notice }, find, push);
}

export function answerActivity(userId: number, payload: unknown, find: Find, push: Push, app?: string): TSessionResult {
	const { id, accept, action, tabId, connectionId } = (payload ?? {}) as { id: string; accept: boolean; action?: string; tabId?: string; connectionId?: string };
	const entry = entries.get(id);

	if (!entry || entry.recipient !== userId || typeof accept !== "boolean" || (app !== undefined && app !== entry.notice.applicationId))
		return { status: "unavailable" };

	if (app !== undefined) {
		const source = connectionId === undefined ? null : publishingSource(userId, connectionId);

		if (source === undefined || !addressedTo(entry, source))
			return { status: "unavailable" };
	}

	const { host, guest, notice } = entry;
	const offer = notice.action === "ask" || notice.action === "invite";

	if ((action !== undefined && action !== notice.action) || ((accept || app !== undefined) && !offer))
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
	const guestSource = userId === guest ? sourceForTab(userId, tabId) ?? entry.guestSource : entry.guestSource;
	const result = add({ ...entry, guestSource, notice: next, approved: true, delivered: false, receipt: undefined, delivery: undefined, recipient: guest }, find, push);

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
		if (entry.notice.expires <= Date.now() || !activityFor(entry, find) || (entry.guestSource && !sourceConnected(entry.guest, entry.guestSource))) {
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
