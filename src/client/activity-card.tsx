import { Button, Card, CardTitle, Tooltip } from "@sharkord/ui";
import { useEffect, useRef, useState } from "react";
import { SessionButtons } from "./session-buttons";
import { activityName, applicationIcon, assetUrl } from "./artwork";
import { heading, hintLines, partyHint, partyLabel, timeLabel, type PublicActivity } from "./display";
import type { TActivityTimestamps } from "../contract";

const webLink = (url?: string) =>
	url && /^https?:\/\//i.test(url);

function linkedText(text?: string, url?: string) {
	if (!text)
		return null;

	if (!webLink(url))
		return text;

	return (
		<Tooltip content={<span className="rpc-hint">{url}</span>}>
			<a className="hover:underline" href={url} target="_blank" rel="noopener noreferrer">{text}</a>
		</Tooltip>
	);
}

function TimeHint({ timestamps }: { timestamps: TActivityTimestamps }) {
	const { start, end } = timestamps;
	const startText = start && `Start · ${new Date(start).toLocaleString()}`;
	const endText = end && `End · ${new Date(end).toLocaleString()}`;

	return (
		<div className="rpc-hint">
			{startText && <div>{startText}</div>}
			{endText && <div>{endText}</div>}
		</div>
	);
}

function Timer({ timestamps }: { timestamps: TActivityTimestamps }) {
	const [now, setNow] = useState(Date.now);
	const finished = Boolean(timestamps.end && timestamps.end <= now);

	useEffect(() => {
		if (finished)
			return;

		const timer = setInterval(() =>
			setNow(Date.now()), 1000);

		return () =>
			clearInterval(timer);
	}, [finished]);

	const label = timeLabel(timestamps, now);

	return <span className="tabular-nums">{label}</span>;
}

export function ActivityHint({ activity }: { activity: PublicActivity }) {
	const title = `${heading(activity)} ${activityName(activity)}`;
	const lines = hintLines(activity);

	return (
		<div className="rpc-hint">
			<strong>{title}</strong>
			{lines.map((line) =>
				<div key={line}>{line}</div>)}
			{activity.timestamps && (
				<span className="block w-fit opacity-80"><Timer timestamps={activity.timestamps} /></span>
			)}
		</div>
	);
}

const paths: Record<number, string> = {
	0: "M8 6h8c3 0 4 2 5 7l1 5c0 3-3 3-5 0l-2-2H9l-2 2c-2 3-5 3-5 0l1-5c1-5 2-7 5-7Z M6 11h4m-2-2v4m7-1h.1m2-2h.1",
	2: "M3 15v-3a9 9 0 0 1 18 0v3M3 14h4v7H5a2 2 0 0 1-2-2Zm18 0h-4v7h2a2 2 0 0 0 2-2Z",
	3: "M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm5 17h6m-5-13 5 3-5 3Z",
	5: "M7 3h10v6a5 5 0 0 1-10 0ZM7 5H3v2a5 5 0 0 0 5 5m9-7h4v2a5 5 0 0 1-5 5m-4 2v6m-4 1h8"
};

export function TypeIcon({ type }: { type: number }) {
	return (
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<path d={paths[type] ?? paths[0]} />
		</svg>
	);
}

export function ActivityIcon({ activity, profile = false }: { activity: PublicActivity; profile?: boolean }) {
	const { application_id: app, assets } = activity;
	const large = assetUrl(app, assets?.large_image);
	const small = assetUrl(app, assets?.small_image);
	const icon = applicationIcon(app);

	return (
		<ActivityPicture
			key={`${large ?? ""}|${icon ?? ""}|${small ?? ""}`}
			activity={activity}
			profile={profile}
			large={large}
			icon={icon}
			small={small}
		/>
	);
}

function ActivityPicture({ activity, profile, large, icon, small }: {
	activity: PublicActivity;
	profile: boolean;
	large?: string;
	icon?: string;
	small?: string;
}) {
	const { assets } = activity;
	const [failed, setFailed] = useState<string[]>([]);
	const retryDelayRef = useRef(new Map<string, number>());
	const retryTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
	const candidates = profile ? [large, icon, small] : [icon, large, small];

	useEffect(() => {
		const timers = retryTimersRef.current;

		return () => {
			for (const timer of timers.values())
				clearTimeout(timer);
		};
	}, []);

	const primary = candidates.find((src) =>
		src && !failed.includes(src));

	if (!primary) {
		const fallback = <TypeIcon type={activity.type} />;

		if (!profile)
			return fallback;

		const label = `${heading(activity)} ${activityName(activity)}`;

		return (
			<Tooltip content={<span className="rpc-hint">{label}</span>}>
				<span className="block">{fallback}</span>
			</Tooltip>
		);
	}

	function picture(src: string, badge = false) {
		const isAsset = src !== icon;
		const title = isAsset ? (src === large ? assets?.large_text : assets?.small_text) : activityName(activity);
		const url = isAsset && profile ? (src === large ? assets?.large_url : assets?.small_url) : undefined;

		const image = (
			<img
				className="object-cover"
				src={src}
				alt={profile ? title || activityName(activity) : ""}
				referrerPolicy="no-referrer"
				onError={() => {
					setFailed((previous) =>
						previous.includes(src) ? previous : [...previous, src]);

					const previousTimer = retryTimersRef.current.get(src);

					if (previousTimer)
						clearTimeout(previousTimer);

					const delay = retryDelayRef.current.get(src) ?? 5000;

					retryDelayRef.current.set(src, Math.min(delay * 2, 60000));

					const timer = setTimeout(() => {
						retryTimersRef.current.delete(src);
						setFailed((previous) =>
							previous.filter((item) =>
								item !== src));
					}, delay);

					retryTimersRef.current.set(src, timer);
				}}
			/>
		);

		if (!profile)
			return image;

		const caption = (
			<span className="rpc-hint">
				{title || activityName(activity)}
				{webLink(url) && <span className="block opacity-80">{url}</span>}
			</span>
		);

		const target = webLink(url)
			? <a href={url} target="_blank" rel="noopener noreferrer">{image}</a>
			: image;

		return (
			<span className={badge ? "rpc-small" : "block"}>
				<Tooltip content={caption}>{target}</Tooltip>
			</span>
		);
	}

	const badge = profile && small && primary !== small && !failed.includes(small);

	return (
		<>
			{picture(primary)}
			{badge && picture(small, true)}
		</>
	);
}

export function ActivityCard({ activity, own, sessionUserId }: { activity: PublicActivity; own: boolean; sessionUserId?: number }) {
	const { timestamps } = activity;
	const name = activityName(activity);
	const title = heading(activity);
	const details = linkedText(activity.details, activity.details_url);
	const state = linkedText(activity.state, activity.state_url);
	const count = partyLabel(activity);
	const spots = partyHint(activity);

	const buttons = own
		? undefined
		: activity.buttons?.filter(({ url }) =>
			webLink(url)).slice(0, 2);

	return (
		<Card className="rpc-activity mt-3 gap-2 p-3 wrap-anywhere shadow-none">
			<CardTitle className="text-xs text-muted-foreground">{title}</CardTitle>
			<div className="rpc-body flex items-center">
				<div className="rpc-art relative shrink-0"><ActivityIcon activity={activity} profile /></div>
				<div>
					<strong>{name}</strong>
					{details && <div>{details}</div>}
					{(state || count) && (
						<div>
							{state}
							{" "}
							{count && <Tooltip content={spots}><span>{count}</span></Tooltip>}
						</div>
					)}
					{timestamps && (
						<Tooltip content={<TimeHint timestamps={timestamps} />}>
							<span className="block w-fit text-muted-foreground"><Timer timestamps={timestamps} /></span>
						</Tooltip>
					)}
				</div>
			</div>
			{sessionUserId !== undefined && activity.sessionActions?.length ? <SessionButtons userId={sessionUserId} activity={activity} /> : null}
			{buttons?.map(({ label, url }) =>
				(
					<Tooltip key={`${label}-${url}`} content={<span className="rpc-hint">{url}</span>}>
						<Button asChild variant="secondary">
							<a href={url} target="_blank" rel="noopener noreferrer"><span className="truncate">{label}</span></a>
						</Button>
					</Tooltip>
				))}
		</Card>
	);
}
