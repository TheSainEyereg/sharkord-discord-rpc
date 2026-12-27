type TActivityTimestamps = {
	start?: number;
	end?: number;
};

type TActivityParty = {
	privacy?: number;
	id?: string;
	size?: [number, number];
};

type TActivityAssets = {
	large_image?: string;
	large_text?: string;
	large_url?: string;
	small_image?: string;
	small_text?: string;
	small_url?: string;
	invite_cover_image?: string;
};

type TSessionAction = "join" | "spectate" | "ask" | "invite";

type TSessionNotice = {
	id: string;
	action: TSessionAction;
	applicationId: string;
	game: string;
	from: string;
	expires: number;
};

type TPrivatePush = { helperConnected: boolean } | { sessions: TSessionNotice[] } | { message: string };

type TSessionResult = { status: "queued" | "sent" | "unavailable" | "offline" | "busy" | "declined" };

type TSessionRequest = {
	userId: number;
	applicationId: string;
	createdAt: number;
	action: TSessionAction;
};

type TActivitySecrets = {
	join?: string;
	spectate?: string;
	match?: string;
};

type TActivityButton = {
	label: string;
	url: string;
};

/** Gateway-shaped activity. Timestamps are Unix milliseconds. */
type TActivity = {
	name: string;
	type: number;
	created_at: number;
	application_id?: string;
	status_display_type?: number;
	details?: string;
	details_url?: string;
	state?: string;
	state_url?: string;
	timestamps?: TActivityTimestamps;
	party?: TActivityParty;
	assets?: TActivityAssets;
	secrets?: TActivitySecrets;
	sessionActions?: TSessionAction[];
	instance?: boolean;
	flags?: number;
	buttons?: TActivityButton[];
	supported_platforms?: string[];
};

type TPresenceUpdate = {
	activities: TActivity[];
};

type TUserData = {
	helperToken?: string;
};

type TDiscordApiSettings = {
	enabled: boolean;
	rateLimit: number;
	useProxy: boolean;
	proxyUrl: string;
	cdnEnabled: boolean;
	cdnUseProxy: boolean;
};

type TPresencePush = {
	userId: number;
	activities: TActivity[];
};

type TPublicPush = TPresencePush | { cdnEnabled: boolean };

type TPluginBuild = { version: string; revision?: string };

type THelperConnection = {
	route: "direct" | "client";
	userId: number;
	helperVersion?: string;
	clientBuild?: TPluginBuild;
	seenAt: number;
};

type THelperConnections = {
	connections: THelperConnection[];
	serverBuild: TPluginBuild;
	serverTime: number;
	heartbeatMs: number;
};

type TSharkord = {
	actions: {
		enterActivity: {
			payload: TSessionRequest;
			response: TSessionResult;
		};
		answerActivity: {
			payload: { id: string; accept: boolean };
			response: TSessionResult;
		};
		linkHelper: { payload: Record<string, never>; response: { token: string } };
		unlinkHelper: { payload: Record<string, never>; response: { linked: boolean } };
		getHelperConnections: { payload: Record<string, never>; response: THelperConnections };
		getDiscordApiSettings: { payload: Record<string, never>; response: TDiscordApiSettings };
		saveDiscordApiSettings: { payload: TDiscordApiSettings; response: TDiscordApiSettings };
		checkDiscordApi: { payload: Record<string, never>; response: { ok: boolean } };
	};
	userData: TUserData;
	push: TPublicPush | TPrivatePush;
};

export type {
	TActivity,
	TActivityAssets,
	TActivityButton,
	TActivityParty,
	TActivitySecrets,
	TActivityTimestamps,
	TDiscordApiSettings,
	THelperConnections,
	TPluginBuild,
	TPresencePush,
	TPresenceUpdate,
	TSessionAction,
	TSessionRequest,
	TSessionResult,
	TSessionNotice,
	TPrivatePush,
	TPublicPush,
	TSharkord,
	TUserData
};
