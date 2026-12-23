import { actions, useClientEvent, usePush, useStoreSelector, useToast } from "@sharkord/plugin-sdk/client";
import { TooltipContent, TooltipRoot, TooltipTrigger } from "@sharkord/ui";
import { useCallback, useEffect, useReducer } from "react";
import { createPortal } from "react-dom";
import type { TPresencePush, TPublicPush, TSessionNotice, TSharkord } from "../contract";
import { ActivityCard, ActivityHint, ActivityIcon } from "./activity-card";
import { shortLabel, snapshot, updatePresence } from "./display";
import { clearArtwork, loadArtwork, setArtworkProxy, syncImages } from "./artwork";
import { SessionButtons, SessionInbox, noticeText } from "./session-buttons";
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

const userPanel = (anchor: HTMLElement) =>
	anchor.parentElement?.querySelector<HTMLElement>(":scope > [data-slot='popover-trigger']") ?? null;

const ownHost = (panel: HTMLElement) => {
	const statusRow = panel.querySelector(":scope > .flex-col > div");
	let status = statusRow?.querySelector<HTMLElement>(":scope > [data-rpc-status]");
	let logo = panel.querySelector<HTMLElement>(":scope > [data-rpc-logo]");

	if (statusRow && !status) {
		status = document.createElement("span");
		status.dataset.rpcStatus = "";
		status.className = "rpc-own-status";
		statusRow.appendChild(status);
	}

	if (!logo) {
		logo = document.createElement("span");
		logo.dataset.rpcLogo = "";
		logo.className = "rpc-own-logo";
		panel.appendChild(logo);
	}

	return status && logo ? { status, logo } : null;
};

const clearOwnHost = (panel: HTMLElement | null) => {
	panel?.querySelector("[data-rpc-status]")?.remove();
	panel?.querySelector("[data-rpc-logo]")?.remove();
};

export const ControlIcon = ({ userId }: { userId: number }) => {
	const attach = useCallback((node: HTMLElement | null) => {
		if (!node)
			return;

		targets.set(node, { userId, kind: "control", key: String(nextTarget++) });

		const panel = userPanel(node);

		const observer = new MutationObserver(() => {
			const host = userPanel(node);

			if (host && !host.querySelector("[data-rpc-logo]") && snapshot.get(userId)?.length)
				redraw?.();
		});

		if (panel)
			observer.observe(panel, { childList: true, subtree: true });

		redraw?.();

		return () => {
			observer.disconnect();
			clearOwnHost(userPanel(node));
			targets.delete(node);
			redraw?.();
		};
	}, [userId]);

	return <span ref={attach} className="rpc-control-anchor" />;
};

export const VoiceBadge = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="badge" />;

export const Inbox = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="inbox" />;

export const UserActions = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="actions" />;

export const Profile = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="profile" />;

let sessions: TSessionNotice[] = [];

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

type PresenceResponse = { users: TPresencePush[]; cdnEnabled?: boolean; sessions?: TSessionNotice[] };

let cdnEnabled: boolean | undefined;

let request: {
	controller: AbortController;
	changedUsers: Set<number>;
	proxyChanged: boolean;
	sessionsChanged: boolean;
} | undefined;

function fetchRoute(path: string, init: RequestInit) {
	return actions.fetchPluginRoute("sharkord-rpc", path, init);
}

function renderPresence() {
	syncImages(snapshot.values(), () =>
		redraw?.());
	redraw?.();
}

function loadUserArtwork(userId: number) {
	for (const activity of snapshot.get(userId) ?? [])
		void loadArtwork(activity, renderPresence);
}

function configureArtwork(enabled: boolean) {
	cdnEnabled = enabled;
	setArtworkProxy(enabled ? fetchRoute : undefined);
}

function reloadArtwork() {
	for (const id of snapshot.keys())
		loadUserArtwork(id);

	renderPresence();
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
	if (request && cdnEnabled === undefined)
		return;

	loadUserArtwork(push.userId);
	renderPresence();
}

async function refresh() {
	request?.controller.abort();

	const controller = new AbortController();
	const { signal } = controller;
	const changedUsers = new Set<number>();

	request = { controller, changedUsers, proxyChanged: false, sessionsChanged: false };

	try {
		const response = await fetchRoute("/presence", { signal });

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
	} catch (error) {
		if (!signal.aborted)
			console.warn("Could not load Sharkord presence", error);
	} finally {
		if (!signal.aborted) {
			request = undefined;
			reloadArtwork();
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
			if (request)
				request.sessionsChanged = true;

			for (const item of push.sessions)
				if (!sessions.some((old) =>
					old.id === item.id && old.action === item.action))
					toast.info(`${noticeText(item)} Open Game requests next to your microphone.`);

			sessions = push.sessions;
			redraw?.();

			return;
		}

		receive(push);
	});
	useClientEvent("connection:restored", refresh);

	useEffect(() => {
		redraw = renderSlots;
		redraw();
		void refresh();

		return () => {
			redraw = undefined;
			request?.controller.abort();
			request = undefined;
			snapshot.clear();
			cdnEnabled = undefined;
			sessions = [];
			clearArtwork();
		};
	}, [renderSlots]);

	const portals = [];

	for (const [node, slot] of targets) {
		if (slot.kind === "control") {
			const panel = userPanel(node);
			const activity = snapshot.get(slot.userId)?.[0];
			const host = panel && activity ? ownHost(panel) : null;

			if (!host || !activity) {
				clearOwnHost(panel);

				continue;
			}

			portals.push(createPortal(shortLabel(activity), host.status, `${slot.key}-status`));
			portals.push(createPortal(
				<span className="rpc-icon"><ActivityIcon activity={activity} /></span>,
				host.logo,
				`${slot.key}-logo`
			));

			continue;
		}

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
