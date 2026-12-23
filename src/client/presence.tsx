import { actions, useClientEvent, usePush, useStoreSelector, useToast } from "@sharkord/plugin-sdk/client";
import { TooltipContent, TooltipRoot, TooltipTrigger } from "@sharkord/ui";
import { useCallback, useEffect, useReducer } from "react";
import { createPortal } from "react-dom";
import type { TPresencePush, TSessionNotice, TSharkord } from "../contract";
import { ActivityCard, ActivityHint, ActivityIcon } from "./activity-card";
import { shortLabel, snapshot, updatePresence } from "./display";
import { clearArtwork, loadArtwork } from "./artwork";
import { SessionButtons, SessionInbox, noticeText } from "./session-buttons";
import styles from "./presence.css" with { type: "text" };

type Slot = { userId: number; kind: "short" | "voice" | "badge" | "profile" | "hint" | "actions" | "inbox" };

// Sharkord mounts slots outside Background. Only Background renders their contents.
let nextTarget = 0;
const targets = new Map<HTMLElement, Slot & { key: string }>();
let redraw: (() => void) | undefined;

function Target({ userId, kind }: Slot) {
	const attach = useCallback((node: HTMLElement | null) => {
		if (!node)
			return;

		targets.set(node, { userId, kind, key: String(nextTarget++) });
		redraw?.();

		return () => {
			targets.delete(node);
			redraw?.();
		};
	}, [userId, kind]);

	if (kind === "profile" || kind === "hint" || kind === "actions" || kind === "inbox")
		return <div ref={attach} style={{ display: "contents" }} />;

	// Keep the trigger in the row's React tree so clicks reach Sharkord's popover.
	const className = kind === "short" ? "rpc-trigger rpc-short" : "rpc-trigger";

	return (
		<TooltipRoot delayDuration={200} disableHoverableContent>
			<TooltipTrigger asChild>
				<span ref={attach} className={className} />
			</TooltipTrigger>
			<TooltipContent className="rpc-tooltip" sideOffset={4}>
				<Target userId={userId} kind="hint" />
			</TooltipContent>
		</TooltipRoot>
	);
}

export const ShortActivity = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="short" />;

export const VoiceIcon = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="voice" />;

export const VoiceBadge = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="badge" />;

export const Inbox = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="inbox" />;

export const UserActions = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="actions" />;

export const Profile = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="profile" />;

let sessions: TSessionNotice[] = [];
let sessionsChanged = false;

function content({ userId, kind }: Slot, ownUserId?: number) {
	if (kind === "inbox")
		return sessions.length ? <SessionInbox sessions={sessions} /> : null;

	const activities = snapshot.get(userId) ?? [];
	const own = userId === ownUserId || ownUserId === undefined;
	const multiple = activities.length > 1;

	if (!activities.length && kind !== "profile")
		return null;

	if (kind === "actions") {
		if (own || multiple || !activities[0].sessionActions?.length)
			return null;

		return <SessionButtons compact userId={userId} activity={activities[0]} />;
	}

	if (kind === "profile") {
		const cards = [];

		// The same application can publish more than one activity without a unique ID.
		for (const [position, activity] of activities.entries()) {
			const key = `${activity.application_id ?? activity.name}-${position}`;

			cards.push(<ActivityCard key={key} activity={activity} own={own} sessionUserId={multiple && !own ? userId : undefined} />);
		}

		const invites = own
			? []
			: snapshot.get(ownUserId)?.filter((activity) =>
				activity.sessionActions?.includes("ask")) ?? [];

		if (!cards.length && !invites.length)
			return null;

		return (
			<div className="rpc-profile">
				{cards}
				{invites.length > 0 && (
					<div className="rpc-invites">
						{invites.map((activity) =>
							<SessionButtons key={`${activity.application_id}-${activity.created_at}`} userId={userId} activity={activity} invite />)}
					</div>
				)}
			</div>
		);
	}

	const [activity] = activities;

	if (kind === "hint")
		return <ActivityHint activity={activity} />;

	const label = shortLabel(activity);

	if (kind !== "short")
		return (
			<span className={`rpc-icon rpc-${kind}`} role="img" aria-label={label}>
				<ActivityIcon activity={activity} />
			</span>
		);

	return (
		<span className="rpc-label">
			<span className="rpc-icon"><ActivityIcon activity={activity} /></span>
			<span>{label}</span>
		</span>
	);
}

function renderPresence() {
	redraw?.();
}

function receive(push: TPresencePush) {
	updatePresence(push);

	for (const activity of snapshot.get(push.userId) ?? [])
		void loadArtwork(activity, renderPresence);
}

let request: AbortController | undefined;
const changed = new Set<number>();

async function refresh() {
	request?.abort();
	request = new AbortController();

	const { signal } = request;

	changed.clear();
	sessionsChanged = false;

	try {
		const response = await actions.fetchPluginRoute("sharkord-rpc", "/presence", { signal });

		if (!response.ok)
			throw new Error(`Presence request failed (${response.status})`);

		const { users, sessions: inbox }: { users: TPresencePush[]; sessions?: TSessionNotice[] } = await response.json();

		if (signal.aborted)
			return;

		if (!sessionsChanged)
			sessions = inbox ?? [];

		// Pushes received during the fetch take precedence, including clears.
		for (const id of snapshot.keys())
			if (!changed.has(id))
				snapshot.delete(id);

		for (const user of users)
			if (!changed.has(user.userId))
				receive(user);

		redraw?.();
	} catch (error) {
		if (!signal.aborted)
			console.warn("Could not load Sharkord presence", error);
	} finally {
		if (!signal.aborted) {
			request = undefined;
			changed.clear();
		}
	}
}

export function Background() {
	const toast = useToast();

	const ownUserId = useStoreSelector((state) =>
		state.ownUserId);

	const [, renderSlots] = useReducer((revision: number) =>
		revision + 1, 0);

	usePush<TSharkord>((push) => {
		if ("message" in push) {
			toast.info(push.message);

			return;
		}

		if ("sessions" in push) {
			sessionsChanged = true;

			for (const item of push.sessions)
				if (!sessions.some((old) =>
					old.id === item.id && old.action === item.action))
					toast.info(`${noticeText(item)} Open Game requests next to your microphone.`);

			sessions = push.sessions;
			redraw?.();

			return;
		}

		if (request)
			changed.add(push.userId);

		receive(push);
		redraw?.();
	});
	useClientEvent("connection:restored", refresh);

	useEffect(() => {
		redraw = renderSlots;
		redraw();
		void refresh();

		return () => {
			redraw = undefined;
			request?.abort();
			request = undefined;
			changed.clear();
			snapshot.clear();
			sessions = [];
			clearArtwork();
		};
	}, [renderSlots]);

	const portals = [];

	for (const [node, slot] of targets) {
		const children = content(slot, ownUserId);

		if (children)
			portals.push(createPortal(children, node, slot.key));
	}

	return (
		<>
			<style>{styles}</style>
			{portals}
		</>
	);
}
