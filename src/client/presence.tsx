import { actions, useClientEvent, usePush, useStoreSelector } from "@sharkord/plugin-sdk/client";
import { TooltipContent, TooltipRoot, TooltipTrigger } from "@sharkord/ui";
import { useCallback, useEffect, useReducer } from "react";
import { createPortal } from "react-dom";
import type { TPresencePush, TSharkord } from "../contract";
import { ActivityCard, ActivityHint, ActivityIcon } from "./activity-card";
import { shortLabel, snapshot, updatePresence } from "./display";
import { clearArtwork, loadArtwork, setArtworkProxy, syncImages } from "./artwork";
import styles from "./presence.css" with { type: "text" };

type Slot = { userId: number; kind: "short" | "voice" | "badge" | "profile" | "hint" };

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

	if (kind === "profile" || kind === "hint")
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

export const Profile = ({ userId }: { userId: number }) =>
	<Target userId={userId} kind="profile" />;

function content({ userId, kind }: Slot, ownUserId?: number) {
	const activities = snapshot.get(userId);

	if (!activities?.length)
		return null;

	if (kind === "profile") {
		const cards = [];

		// The same application can publish more than one activity without a unique ID.
		for (const [position, activity] of activities.entries()) {
			const key = `${activity.application_id ?? activity.name}-${position}`;

			cards.push(<ActivityCard key={key} activity={activity} own={userId === ownUserId} />);
		}

		return <div className="rpc-profile">{cards}</div>;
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

type PresenceResponse = { users: TPresencePush[]; cdnEnabled?: boolean };

let cdnEnabled: boolean | undefined;

let request: {
	controller: AbortController;
	changedUsers: Set<number>;
	proxyChanged: boolean;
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

function receive(push: TSharkord["push"]) {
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

	request = { controller, changedUsers, proxyChanged: false };

	try {
		const response = await fetchRoute("/presence", { signal });

		if (!response.ok)
			throw new Error(`Presence request failed (${response.status})`);

		const { users, cdnEnabled: enabled = false }: PresenceResponse = await response.json();

		if (signal.aborted)
			return;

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
	const ownUserId = useStoreSelector((state) =>
		state.ownUserId);

	const [, renderSlots] = useReducer((revision: number) =>
		revision + 1, 0);

	usePush<TSharkord>(receive);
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
