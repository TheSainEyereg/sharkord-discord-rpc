import { withoutSecrets } from "../activity";
import type { TActivity, TPresencePush } from "../contract";
import { activityName } from "./artwork";

export type PublicActivity = Omit<TActivity, "secrets">;

export const snapshot = new Map<number, PublicActivity[]>();

export function updatePresence({ userId, activities }: TPresencePush) {
	if (activities.length)
		snapshot.set(userId, activities.map(withoutSecrets));
	else
		snapshot.delete(userId);
}

export function memberOffline(userId: number, users: { id: number; status?: string }[]) {
	const user = users.find((item) =>
		item.id === userId);

	return user?.status !== "online" && user?.status !== "idle";
}

const headings: Record<number, string> = {
	0: "Playing",
	2: "Listening to",
	3: "Watching",
	5: "Competing in"
};

export const heading = (activity: PublicActivity) =>
	headings[activity.type] ?? "Playing";

export function shortLabel(activity: PublicActivity) {
	const name = activityName(activity);
	const { status_display_type: display, state, details } = activity;
	const text = display === 1 ? state : display === 2 ? details : name;

	return `${heading(activity)} ${text?.trim() || name}`;
}

export function partyLabel({ party }: PublicActivity) {
	const size = party?.size;

	return size ? `(${size[0]} of ${size[1]})` : "";
}

export function partyHint({ party }: PublicActivity) {
	if (!party?.size)
		return "";

	const [current, maximum] = party.size;
	const available = maximum - current;

	if (available <= 0)
		return "Party full";

	return available === 1 ? "1 open spot" : `${available} open spots`;
}

export function hintLines(activity: PublicActivity) {
	const name = activityName(activity);
	const { details, state } = activity;
	const count = partyLabel(activity);
	const lines = [];

	if (details && details !== name)
		lines.push(details);

	const status = state !== name && state !== details ? state : undefined;

	if (status || count)
		lines.push([status, count].filter(Boolean).join(" "));

	return lines;
}

export function timeLabel({ start, end }: NonNullable<TActivity["timestamps"]>, now: number) {
	const ms = end ? end - now : now - (start ?? now);
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor(seconds / 60) % 60;

	const pad = (n: number) =>
		String(n).padStart(2, "0");

	const clock = `${hours ? `${hours}:` : ""}${pad(minutes)}:${pad(seconds % 60)}`;

	return `${clock} ${end ? "remaining" : "elapsed"}`;
}
