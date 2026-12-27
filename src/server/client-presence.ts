import { randomUUID } from "node:crypto";
import { parsePresenceUpdate } from "../activity";
import type { TActivity, TClientLink, TClientSnapshot, THelperConnections } from "../contract";

const HEARTBEAT = 10_000;
const TIMEOUT = 3 * HEARTBEAT;
const HANDOFF = 3000;
const accounts = new Map<number, Map<string, Source>>();

type Tab = TClientLink & {
	connectionId: string;
	seenAt: number;
	sequence: number;
};

type Source = {
	id: string;
	tabs: Map<string, Tab>;
	publisher?: string;
	sequence: number;
	expires: number;
	activities: TActivity[];
};

export const validVersion = (value: string) =>
	typeof value === "string" && value.length <= 64 && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(value);

export function readRevision(value?: string | null) {
	return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

export function validId(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

export function openTab(userId: number, payload: unknown) {
	const { helperId, tabId, helperVersion, clientBuild } = (payload ?? {}) as TClientLink;

	if (!validId(helperId) || !validId(tabId) || !validVersion(helperVersion) || !validVersion(clientBuild?.version))
		throw new Error("Invalid helper connection");

	const sources = accounts.get(userId) ?? new Map<string, Source>();
	let source = sources.get(helperId);

	if (!source) {
		if (sources.size >= 32)
			throw new Error("Too many helpers");

		source = { id: randomUUID(), tabs: new Map(), activities: [], sequence: 0, expires: 0 };
		sources.set(helperId, source);
		accounts.set(userId, sources);
	}

	if (source.tabs.size >= 32 && !source.tabs.has(tabId))
		throw new Error("Too many helper connections");

	const connectionId = randomUUID();

	source.tabs.set(tabId, {
		tabId, helperId, connectionId, helperVersion,
		clientBuild: { version: clientBuild.version, revision: readRevision(clientBuild.revision) },
		seenAt: Date.now(), sequence: 0
	});

	return { connectionId };
}

function lookup(userId: number, id: string) {
	const sources = accounts.get(userId);

	if (sources && validId(id))
		for (const source of sources.values())
			for (const tab of source.tabs.values())
				if (tab.connectionId === id)
					return { tab, source };
}

export function syncTab(userId: number, payload: unknown) {
	const { connectionId, sequence, activities } = (payload ?? {}) as TClientSnapshot;
	const link = lookup(userId, connectionId);

	if (!link || !Number.isSafeInteger(sequence) || sequence <= link.tab.sequence)
		return false;

	const { source, tab } = link;
	const now = Date.now();

	if (now - tab.seenAt >= TIMEOUT)
		return false;

	if (activities !== undefined) {
		// The helper numbers snapshots across all tabs, including publisher changes.
		if (sequence <= source.sequence || !Array.isArray(activities) || JSON.stringify(activities).length > 65536)
			return false;

		const parsed = parsePresenceUpdate({ activities });

		if (!parsed)
			return false;

		source.activities = parsed.map((activity) =>
			({ ...activity, sourceId: source.id }));
		source.sequence = sequence;
		source.publisher = connectionId;
		source.expires = now + TIMEOUT;
	}

	tab.seenAt = now;
	tab.sequence = sequence;

	return true;
}

export function closeTab(userId: number, id: string) {
	const link = lookup(userId, id);

	if (!link)
		return;

	const { source, tab } = link;

	source.tabs.delete(tab.tabId);

	if (source.publisher === id)
		source.expires = Math.min(source.expires, Date.now() + HANDOFF);

	if (!source.tabs.size) {
		const sources = accounts.get(userId)!;

		sources.delete(tab.helperId);

		if (!sources.size)
			accounts.delete(userId);
	}
}

export function expireTabs(userId: number) {
	const now = Date.now();

	for (const source of accounts.get(userId)?.values() ?? []) {
		for (const tab of source.tabs.values())
			if (now - tab.seenAt >= TIMEOUT)
				closeTab(userId, tab.connectionId);

		if (source.expires <= now) {
			source.activities = [];
			source.publisher = undefined;
		}
	}
}

export function clientActivities(userId: number, includeExpired = false) {
	const now = Date.now();
	const activities: TActivity[] = [];
	let connected = false;

	for (const source of accounts.get(userId)?.values() ?? []) {
		if (includeExpired || source.expires > now)
			activities.push(...source.activities);

		for (const tab of source.tabs.values())
			if (includeExpired || now - tab.seenAt < TIMEOUT)
				connected = true;
	}

	return connected ? activities : undefined;
}

export function clientConnections(now: number) {
	const connections: THelperConnections["connections"] = [];

	for (const [userId, sources] of accounts)
		for (const source of sources.values())
			for (const tab of source.tabs.values()) {
				if (now - tab.seenAt >= TIMEOUT)
					continue;

				const publishing = source.publisher === tab.connectionId && source.expires > now;

				connections.push({
					userId, route: "client", helperId: tab.helperId, tabId: tab.tabId, publishing,
					heartbeatMs: HEARTBEAT, activityCount: publishing ? source.activities.length : 0,
					helperVersion: tab.helperVersion, clientBuild: tab.clientBuild, seenAt: tab.seenAt
				});
			}

	return connections;
}

export function hasPublisher(userId: number, helperId: string) {
	return (accounts.get(userId)?.get(helperId)?.expires ?? 0) > Date.now();
}

export function clientUsers() {
	return accounts.keys();
}

export function clearTabs(userId?: number) {
	if (userId === undefined)
		accounts.clear();
	else
		accounts.delete(userId);
}

export function sourceForTab(userId: number, tabId?: string) {
	if (validId(tabId))
		for (const source of accounts.get(userId)?.values() ?? []) {
			const tab = source.tabs.get(tabId);

			if (tab && Date.now() - tab.seenAt < TIMEOUT)
				return source.id;
		}
}

export function publishingSource(userId: number, connectionId: string) {
	const link = lookup(userId, connectionId);

	if (link && link.source.publisher === connectionId && link.source.expires > Date.now())
		return link.source.id;
}

export function sourceConnected(userId: number, sourceId: string) {
	for (const source of accounts.get(userId)?.values() ?? [])
		if (source.id === sourceId)
			return true;

	return false;
}
