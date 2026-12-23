import type {
	TActivity,
	TActivityAssets,
	TActivityButton,
	TActivityParty,
	TActivitySecrets,
	TActivityTimestamps,
	TSessionAction
} from "./contract";

const ACTIVITY_TYPES = new Set([0, 2, 3, 5]);
const MAX_TEXT = 128;
const MAX_BUTTONS = 2;

const asRecord = (value: unknown): Record<string, unknown> | null => {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return null;

	return value as Record<string, unknown>;
};

const asString = (value: unknown, max = MAX_TEXT): string | undefined => {
	if (typeof value !== "string")
		return undefined;

	const trimmed = value.trim();

	if (!trimmed)
		return undefined;

	return trimmed.slice(0, max);
};

const asInt = (value: unknown): number | undefined => {
	if (typeof value !== "number" || !Number.isFinite(value))
		return undefined;

	return Math.trunc(value);
};

const asUrl = (value: unknown): string | undefined => {
	const text = asString(value, 512);

	if (!text)
		return undefined;

	if (!/^https?:\/\//i.test(text))
		return undefined;

	return text;
};

const toMillis = (value: unknown): number | undefined => {
	const time = asInt(value);

	if (time === undefined || time <= 0)
		return undefined;

	return time < 1_000_000_000_000 ? time * 1000 : time;
};

const parseTimestamps = (value: unknown): TActivityTimestamps | undefined => {
	const record = asRecord(value);

	if (!record)
		return undefined;

	const start = toMillis(record.start);
	const end = toMillis(record.end);

	if (start === undefined && end === undefined)
		return undefined;

	return { start, end };
};

const parseParty = (value: unknown): TActivityParty | undefined => {
	const record = asRecord(value);

	if (!record)
		return undefined;

	const id = asString(record.id);
	const { size } = record;
	let pair: [number, number] | undefined;

	if (Array.isArray(size) && size.length >= 2) {
		const current = asInt(size[0]);
		const max = asInt(size[1]);

		if (current !== undefined && max !== undefined && current >= 0 && max >= 0)
			pair = [current, max];
	}

	if (!id && !pair && record.privacy !== 0)
		return undefined;

	return { id, size: pair, privacy: record.privacy === 0 || record.privacy === 1 ? record.privacy : undefined };
};

const parseAssets = (value: unknown): TActivityAssets | undefined => {
	const record = asRecord(value);

	if (!record)
		return undefined;

	const assets: TActivityAssets = {
		large_image: asString(record.large_image, 256),
		large_text: asString(record.large_text),
		large_url: asUrl(record.large_url),
		small_image: asString(record.small_image, 256),
		small_text: asString(record.small_text),
		small_url: asUrl(record.small_url),
		invite_cover_image: asString(record.invite_cover_image, 256)
	};

	if (!Object.values(assets).some(Boolean))
		return undefined;

	return assets;
};

const parseSecrets = (value: unknown): TActivitySecrets | undefined => {
	const record = asRecord(value);

	if (!record)
		return undefined;

	const secrets: TActivitySecrets = {
		join: asString(record.join),
		spectate: asString(record.spectate),
		match: asString(record.match)
	};

	if (!secrets.join && !secrets.spectate && !secrets.match)
		return undefined;

	return secrets;
};

const parseButtons = (value: unknown): TActivityButton[] | undefined => {
	if (!Array.isArray(value))
		return undefined;

	const buttons: TActivityButton[] = [];

	for (const entry of value.slice(0, MAX_BUTTONS)) {
		const record = asRecord(entry);

		if (!record)
			continue;

		const label = asString(record.label, 32);
		const url = asUrl(record.url);

		if (label && url)
			buttons.push({ label, url });
	}

	return buttons.length ? buttons : undefined;
};

const parsePlatforms = (value: unknown): string[] | undefined => {
	if (!Array.isArray(value))
		return undefined;

	const platforms = value
		.map((entry) =>
			asString(entry, 32))
		.filter((entry): entry is string =>
			Boolean(entry))
		.slice(0, 10);

	return platforms.length ? platforms : undefined;
};

const parseActivity = (value: unknown, now = Date.now()): TActivity | null => {
	const record = asRecord(value);

	if (!record)
		return null;

	const type = asInt(record.type) ?? 0;

	if (!ACTIVITY_TYPES.has(type))
		return null;

	const applicationId = asString(record.application_id, 32);
	const name = asString(record.name) ?? applicationId ?? "Unknown";
	const flags = asInt(record.flags);
	const statusDisplay = asInt(record.status_display_type);

	return {
		name,
		type,
		created_at: asInt(record.created_at) ?? now,
		application_id: applicationId,
		status_display_type: statusDisplay !== undefined && statusDisplay >= 0 && statusDisplay <= 2
			? statusDisplay
			: undefined,
		details: asString(record.details),
		details_url: asUrl(record.details_url),
		state: asString(record.state),
		state_url: asUrl(record.state_url),
		timestamps: parseTimestamps(record.timestamps),
		party: parseParty(record.party),
		assets: parseAssets(record.assets),
		secrets: parseSecrets(record.secrets),
		instance: record.instance === true ? true : undefined,
		flags: flags !== undefined && flags >= 0 ? flags : undefined,
		buttons: parseButtons(record.buttons),
		supported_platforms: parsePlatforms(record.supported_platforms)
	};
};

const parsePresenceUpdate = (value: unknown, now = Date.now()): TActivity[] | null => {
	const record = asRecord(value);

	if (!record || !Array.isArray(record.activities))
		return null;

	if (record.activities.length === 0)
		return [];

	const activities: TActivity[] = [];

	for (const entry of record.activities.slice(0, 10)) {
		const activity = parseActivity(entry, now);

		if (activity)
			activities.push(activity);
	}

	if (activities.length === 0)
		return null;

	return activities;
};

const activitySummary = (activities: TActivity[]): string => {
	if (activities.length === 0)
		return "cleared";

	return activities.map((activity) => {
		const bits = [activity.name];

		if (activity.details)
			bits.push(activity.details);

		if (activity.state)
			bits.push(activity.state);

		return bits.join(" · ");
	}).join("; ");
};

const sessionActions = (activity: TActivity): TSessionAction[] => {
	const { application_id: app, party, secrets } = activity;
	const actions: TSessionAction[] = [];

	if (!app || !/^[1-9]\d{0,31}$/.test(app))
		return actions;

	const size = party?.size;

	if (secrets?.join && (!size || size[0] < size[1])) {
		if (party?.privacy !== 0)
			actions.push("join");

		actions.push("ask");
	}

	if (secrets?.spectate)
		actions.push("spectate");

	return actions;
};

const withoutSecrets = (activity: TActivity): TActivity => {
	const copy = { ...activity };

	delete copy.secrets;

	return copy;
};

export {
	activitySummary,
	parseActivity,
	parsePresenceUpdate,
	sessionActions,
	withoutSecrets
};
