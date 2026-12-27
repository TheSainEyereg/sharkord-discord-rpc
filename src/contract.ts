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

export const GAME_DELIVERY_MS = 4000;

const gameEvents = {
	join: "ACTIVITY_JOIN",
	spectate: "ACTIVITY_SPECTATE",
	ask: "ACTIVITY_JOIN_REQUEST",
	invite: "ACTIVITY_INVITE"
} as const;

type TGameCommand = {
	applicationId: string;
	event: typeof gameEvents[TSessionAction];
	id: string;
	receipt: string;
	data: unknown;
};

type TGameDelivery = { command?: TGameCommand; retryAfter?: number };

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
	sourceId?: string;
	tabId?: string;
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
	sourceId?: string;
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

type TClientLink = {
	helperId: string;
	tabId: string;
	helperVersion: string;
	clientBuild: TPluginBuild;
};

type TClientSnapshot = {
	connectionId: string;
	sequence: number;
	activities?: TActivity[];
};

type THelperConnection = {
	helperId?: string;
	tabId?: string;
	publishing?: boolean;
	activityCount?: number;
	heartbeatMs?: number;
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
		openHelper: { payload: TClientLink & { pairingId: string }; response: { connectionId: string | null } };
		syncHelper: { payload: TClientSnapshot; response: { accepted: boolean } };
		closeHelper: { payload: { connectionId: string }; response: void };
		enterActivity: {
			payload: TSessionRequest;
			response: TSessionResult;
		};
		gameEvent: {
			payload: Pick<TSessionNotice, "id" | "applicationId" | "action"> & { ack?: string; connectionId?: string };
			response: TGameDelivery;
		};
		answerActivity: {
			payload: { connectionId?: string; tabId?: string; id: string; accept: boolean; applicationId?: string; action?: TSessionAction };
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

export { gameEvents };

export type {
	TClientLink,
	TClientSnapshot,
	TGameCommand,
	TGameDelivery,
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
