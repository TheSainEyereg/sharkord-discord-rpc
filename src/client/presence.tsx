import { actions, useClientEvent, usePush, useStoreSelector, useToast, useUserData } from "@sharkord/plugin-sdk/client";
import { AlertDot, Button, Popover, PopoverContent, PopoverTrigger, TooltipContent, TooltipRoot, TooltipTrigger } from "@sharkord/ui";
import { useCallback, useEffect, useReducer } from "react";
import { createPortal } from "react-dom";
import type { TPresencePush, TPublicPush, TSessionNotice, TSharkord } from "../contract";
import { ActivityCard, ActivityHint, ActivityIcon, TypeIcon } from "./activity-card";
import { memberOffline, shortLabel, snapshot, updatePresence, type PublicActivity } from "./display";
import { clearArtwork, loadArtwork, setArtworkProxy, syncImages } from "./artwork";
import { SessionButtons, SessionInbox, noticeText } from "./session-buttons";
import { clientBuild } from "./client-build";
import { createPresenceRefresh } from "./refresh";
import { HelperAccessNotice } from "./helper-access";
import { needsPermission } from "./helper-permission";
import { useLocalHelperPresence } from "./local-helper";
import { useHelperDownloadUrl } from "./releases";
import styles from "./presence.css" with { type: "text" };

type Slot = { userId: number; kind: "short" | "voice" | "control" | "badge" | "profile" | "hint" | "actions" | "inbox" };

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

	if (kind === "control" || kind === "profile" || kind === "hint" || kind === "actions" || kind === "inbox")
		return <div ref={attach} style={{ display: "contents" }} />;

	// Keep the trigger in the row's React tree so clicks reach Sharkord's popover.
	const className = kind === "short"
		? "rpc-trigger rpc-short inline-flex min-w-0 items-center"
		: "rpc-trigger inline-flex shrink-0 items-center";

	return (
		<TooltipRoot delayDuration={200} disableHoverableContent>
			<TooltipTrigger asChild>
				<span ref={attach} className={className} />
			</TooltipTrigger>
			<TooltipContent className="rpc-tooltip pointer-events-none" sideOffset={4}>
				<Target userId={userId} kind="hint" />
			</TooltipContent>
		</TooltipRoot>
	);
}

export const ShortActivity = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="short" />;

export const VoiceIcon = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="voice" />;

export const ControlIcon = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="control" />;

function DownloadHelper() {
	const downloadUrl = useHelperDownloadUrl();

	return (
		<>
			<p className="text-sm text-muted-foreground">RPC helper is not connected</p>
			<p className="text-sm text-muted-foreground">It may not be installed or running.</p>
			<Button asChild size="sm">
				<a href={downloadUrl} target="_blank" rel="noopener noreferrer">Download</a>
			</Button>
		</>
	);
}

type LocalHelper = ReturnType<typeof useLocalHelperPresence>;

function ActivityMenu({ activities, helper }: { activities: PublicActivity[]; helper: LocalHelper }) {
	const attention = needsPermission(helper.access);
	const [first] = activities;
	const label = "Activities";

	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					className="rpc-control relative h-8 w-8 hover:bg-muted/50 pointer-coarse:size-10 text-muted-foreground hover:text-foreground"
					title={label}
					aria-label={attention ? "Activities, local access required" : label}
				>
					<span className="rpc-icon">
						{first ? <ActivityIcon activity={first} /> : <TypeIcon type={0} />}
					</span>
					{attention && <AlertDot label="Local access required" className="absolute top-1 right-1 animate-pulse" />}
				</Button>
			</PopoverTrigger>
			<PopoverContent side="top">
				<strong>{label}</strong>
				{(attention || helper.access === "unsupported" || !first) && (
					<div className="flex flex-col items-center gap-3 py-4 text-center">
						{helper.access !== "granted"
							? <HelperAccessNotice {...helper} />
							: helper.connected === false
								? <DownloadHelper />
								: <p className="text-sm text-muted-foreground">No activities</p>}
					</div>
				)}
				{activities.map((activity, index) =>
					<ActivityCard key={activityKey(activity, index)} activity={activity} own />)}
			</PopoverContent>
		</Popover>
	);
}

export const VoiceBadge = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="badge" />;

export const Inbox = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="inbox" />;

export const UserActions = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="actions" />;

export const Profile = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="profile" />;

// An application can publish multiple activities without a unique ID.
function activityKey(activity: PublicActivity, position: number) {
	return `${activity.sourceId ?? "direct"}-${activity.application_id ?? activity.name}-${position}`;
}

let sessions: TSessionNotice[] = [];
let members: { id: number; status?: string }[] = [];
let ownId: number | undefined;

function hiddenActivity(userId: number) {
	return userId !== ownId && memberOffline(userId, members);
}

function content({ userId, kind }: Slot, ownUserId: number | undefined, helper: LocalHelper) {
	if (kind === "inbox")
		return sessions.length ? <SessionInbox sessions={sessions} /> : null;

	if (hiddenActivity(userId))
		return null;

	const own = userId === ownUserId || ownUserId === undefined;

	const activities = snapshot.get(userId) ?? [];
	const multiple = activities.length > 1;

	if (kind === "control")
		return <ActivityMenu activities={activities} helper={helper} />;

	if (!activities.length && kind !== "profile")
		return null;

	if (kind === "actions") {
		if (own || multiple || !activities[0].sessionActions?.length)
			return null;

		return <SessionButtons compact userId={userId} activity={activities[0]} />;
	}

	if (kind === "profile") {
		const cards = [];

		for (const [position, activity] of activities.entries()) {
			const key = activityKey(activity, position);

			cards.push(<ActivityCard key={key} activity={activity} own={own} sessionUserId={multiple && !own ? userId : undefined} />);
		}

		const invites = own
			? []
			: snapshot.get(ownUserId)?.filter((activity) =>
				activity.sessionActions?.includes("ask")) ?? [];

		if (!cards.length && !invites.length)
			return null;

		return (
			<div className="rpc-profile overflow-y-auto">
				{cards}
				{invites.length > 0 && (
					<div className="rpc-invites grid gap-1.5">
						{invites.map((activity, index) =>
							<SessionButtons key={activityKey(activity, index)} userId={userId} activity={activity} invite />)}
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
			<span className="truncate">{label}</span>
		</span>
	);
}

type PresenceResponse = { users: TPresencePush[]; cdnEnabled?: boolean; sessions?: TSessionNotice[] };

let cdnEnabled: boolean | undefined;

let request: {
	changedUsers: Set<number>;
	proxyChanged: boolean;
	sessionsChanged: boolean;
} | undefined;

function fetchRoute(path: string, init: RequestInit) {
	return actions.fetchPluginRoute("sharkord-rpc", path, init);
}

function visibleActivities() {
	const lists = [];

	for (const [userId, activities] of snapshot)
		if (!hiddenActivity(userId))
			lists.push(activities);

	return lists;
}

function renderPresence() {
	syncImages(visibleActivities(), () =>
		redraw?.());
	redraw?.();
}

function loadUserArtwork(userId: number) {
	if (hiddenActivity(userId))
		return;

	for (const activity of snapshot.get(userId) ?? [])
		void loadArtwork(activity, renderPresence);
}

function configureArtwork(enabled: boolean) {
	cdnEnabled = enabled;
	setArtworkProxy(enabled ? fetchRoute : undefined);
}

function reloadArtwork() {
	renderPresence();

	for (const id of snapshot.keys())
		loadUserArtwork(id);
}

function receive(push: TPublicPush) {
	if ("cdnEnabled" in push) {
		if (request)
			request.proxyChanged = true;

		configureArtwork(push.cdnEnabled);
		reloadArtwork();

		return;
	}

	request?.changedUsers.add(push.userId);
	updatePresence(push);

	// Wait for the initial proxy setting before contacting Discord.
	if (cdnEnabled === undefined)
		return;

	renderPresence();
	loadUserArtwork(push.userId);
}

const { refresh, stop } = createPresenceRefresh(async (signal) => {
	const changedUsers = new Set<number>();

	request = { changedUsers, proxyChanged: false, sessionsChanged: false };

	try {
		const response = await fetchRoute(`/presence?${new URLSearchParams(clientBuild)}`, { signal });

		if (!response.ok)
			throw new Error(`Presence request failed (${response.status})`);

		const { users, cdnEnabled: enabled = false, sessions: inbox }: PresenceResponse = await response.json();

		if (signal.aborted)
			return;

		if (!request.sessionsChanged)
			sessions = inbox ?? [];

		// Pushes received during the fetch take precedence, including clears.
		if (!request.proxyChanged && cdnEnabled !== enabled)
			configureArtwork(enabled);

		for (const id of snapshot.keys())
			if (!changedUsers.has(id))
				snapshot.delete(id);

		for (const user of users)
			if (!changedUsers.has(user.userId))
				updatePresence(user);

		reloadArtwork();
	} finally {
		if (!signal.aborted)
			request = undefined;
	}
});

export function Background() {
	const toast = useToast();
	const { data } = useUserData<TSharkord>();

	const ownUserId = useStoreSelector((state) =>
		state.ownUserId);

	const helper = useLocalHelperPresence(sessions, ownUserId, data.helperToken);

	const users = useStoreSelector((state) =>
		state.users);

	members = users;
	ownId = ownUserId;

	const [, renderSlots] = useReducer((revision: number) =>
		revision + 1, 0);

	usePush<TSharkord>((push) => {
		if ("helperConnected" in push)
			return;

		if ("message" in push) {
			toast.info(push.message);

			return;
		}

		if ("sessions" in push) {
			if (request)
				request.sessionsChanged = true;

			for (const item of push.sessions) {
				if ((item.action === "join" || item.action === "spectate") && helper.relay?.subscribed(item))
					continue;

				if (!sessions.some((old) =>
					old.id === item.id && old.action === item.action))
					toast.info(`${noticeText(item)} Open Game requests next to your microphone.`);
			}

			sessions = push.sessions;
			redraw?.();

			return;
		}

		receive(push);
	});
	useClientEvent("connection:restored", refresh);

	useEffect(() => {
		function restorePage(event: PageTransitionEvent) {
			if (event.persisted)
				void refresh();
		}

		window.addEventListener("pageshow", restorePage);
		document.addEventListener("resume", refresh);
		redraw = renderSlots;
		redraw();
		void refresh();

		return () => {
			window.removeEventListener("pageshow", restorePage);
			document.removeEventListener("resume", refresh);
			redraw = undefined;
			stop();
			request = undefined;
			snapshot.clear();
			cdnEnabled = undefined;
			sessions = [];
			members = [];
			ownId = undefined;
			clearArtwork();
		};
	}, [renderSlots]);

	useEffect(() => {
		renderPresence();

		for (const id of snapshot.keys())
			loadUserArtwork(id);
	}, [users]);

	const portals = [];

	for (const [node, slot] of targets) {
		const children = content(slot, ownUserId, helper);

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
