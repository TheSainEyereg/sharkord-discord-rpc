import { createCallAction, useToast } from "@sharkord/plugin-sdk/client";
import { Button, IconButton, Popover, PopoverContent, PopoverTrigger, Tooltip } from "@sharkord/ui";
import { useState } from "react";
import type { TSessionAction, TSessionNotice, TSharkord } from "../contract";
import { tabId } from "./client-build";
import type { PublicActivity } from "./display";

const callAction = createCallAction<TSharkord>();

function JoinIcon() {
	return (
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<path d="M14 3h5a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-5M3 12h13m-5-5 5 5-5 5" />
		</svg>
	);
}

function SpectateIcon() {
	return (
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
			<path d="M2 12Q12 -4 22 12Q12 28 2 12Z" />
			<circle cx="12" cy="12" r="3" />
		</svg>
	);
}

function AskIcon() {
	return (
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<path d="M21 13a5 5 0 0 1-5 5H9l-6 4V8a5 5 0 0 1 5-5h8a5 5 0 0 1 5 5ZM9 10h6m-3-3v6" />
		</svg>
	);
}

const labels = { join: "Join", ask: "Ask to Join", spectate: "Spectate", invite: "Invite" };

type Props = { userId: number; activity: PublicActivity; compact?: boolean; invite?: boolean };

export function SessionButtons({ userId, activity, compact, invite }: Props) {
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const { sessionActions, application_id: applicationId, created_at: createdAt, name } = activity;

	if (!applicationId || !sessionActions?.length)
		return null;

	async function enter(action: TSessionAction) {
		if (!applicationId || busy)
			return;

		setBusy(true);

		try {
			const { status } = await callAction("enterActivity", { userId, applicationId, createdAt, action, sourceId: activity.sourceId, tabId });

			if (status === "queued")
				return;

			if (status === "sent")
				toast.success(action === "invite" ? "Invitation sent." : "Join request sent.");
			else if (status === "offline")
				toast.error(invite ? "Their helper is offline." : "Start your linked helper first.");
			else if (status === "busy")
				toast.error("Another game action is pending.");
			else
				toast.error("This session is no longer available.");
		} catch {
			toast.error("Could not send the game action.");
		} finally {
			setBusy(false);
		}
	}

	const options: TSessionAction[] = invite ? ["invite"] : sessionActions;

	return options.map((action) => {
		const label = invite ? `Invite to ${name}` : labels[action];
		const icon = action === "join" ? JoinIcon : action === "ask" ? AskIcon : SpectateIcon;
		const title = invite ? label : `${label} ${name}`;

		const onClick = () =>
			void enter(action);

		return (
			<Tooltip key={action} content={<span className="rpc-hint">{title}</span>}>
				{compact
					? <IconButton icon={icon} type="button" aria-label={title} size="sm" variant="ghost" disabled={busy} onClick={onClick} />
					: <Button type="button" disabled={busy} onClick={onClick}>{label}</Button>}
			</Tooltip>
		);
	});
}

export function noticeText({ action, from, game }: TSessionNotice) {
	if (action === "ask")
		return `${from} wants to join you in ${game}.`;

	if (action === "invite")
		return `${from} invited you to play ${game}.`;

	return `Waiting for ${game}. Open the game to ${action === "join" ? "join" : "spectate"}.`;
}

function SessionNotice({ notice }: { notice: TSessionNotice }) {
	const [busy, setBusy] = useState(false);
	const toast = useToast();
	const { action, applicationId, id } = notice;
	const offer = action === "ask" || action === "invite";
	const description = noticeText(notice);
	const launch = /^[1-9]\d{0,31}$/.test(applicationId) ? `discord-${applicationId}://` : undefined;

	async function answer(accept: boolean) {
		setBusy(true);

		try {
			const { status } = await callAction("answerActivity", { id, accept, action, tabId });

			if (status === "queued" && action === "ask")
				toast.success("Join request accepted.");
			else if (status === "busy")
				toast.error("Another game action is pending.");
			else if (status === "offline" || status === "unavailable")
				toast.error("This session is no longer available.");
		} catch {
			toast.error("Could not send your response.");
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="mt-3 grid gap-2 text-sm wrap-anywhere">
			<p>{description}</p>
			<div className="flex gap-2">
				{offer
					? (
						<Button
							disabled={busy}
							onClick={() =>
								void answer(true)}
						>
							Accept
						</Button>
					)
					: launch && <Button asChild><a href={launch}>Launch game</a></Button>}
				<Button
					disabled={busy}
					variant="secondary"
					onClick={() =>
						void answer(false)}
				>
					{offer ? "Decline" : "Cancel"}
				</Button>
			</div>
		</div>
	);
}

export function SessionInbox({ sessions }: { sessions: TSessionNotice[] }) {
	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button aria-label="Game requests" title="Game requests" variant="secondary" className="rpc-inbox h-7 px-2">
					<AskIcon />
					{sessions.length}
				</Button>
			</PopoverTrigger>
			<PopoverContent side="top">
				<strong>Game requests</strong>
				{sessions.map((notice) =>
					<SessionNotice key={notice.id} notice={notice} />)}
			</PopoverContent>
		</Popover>
	);
}
