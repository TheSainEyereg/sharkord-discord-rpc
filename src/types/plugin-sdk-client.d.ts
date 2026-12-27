type TActionContract = Record<string, { payload: unknown; response: unknown }>;

type TPluginContract = {
	actions?: TActionContract;
	userData?: Record<string, unknown>;
};

type TContractActions<C extends TPluginContract> = C extends { actions: infer A }
	? A
	: Record<string, never>;

type TContractUserData<C extends TPluginContract> = C extends { userData: infer D }
	? D
	: Record<string, never>;

declare const createCallAction: <C extends TPluginContract>() => <
	K extends keyof TContractActions<C> & string
>(
	name: K,
	payload: TContractActions<C>[K] extends { payload: infer P } ? P : never
) => Promise<TContractActions<C>[K] extends { response: infer R } ? R : never>;

declare const useUserData: <C extends TPluginContract>() => {
	data: TContractUserData<C>;
	loading: boolean;
	save: (data: TContractUserData<C>) => Promise<void>;
};

declare const useToast: () => {
	info(message: string): string | undefined;
	success(message: string): string | undefined;
	error(message: string): string | undefined;
};

declare const actions: {
	openUserProfile(userId: number): void;
	fetchPluginRoute(pluginId: string, path: string, init?: RequestInit): Promise<Response>;
};

declare const usePush: <C extends { push: unknown }>(handler: (data: C["push"]) => void) => void;

type AvatarFile = { name: string; _accessToken?: string; _accessTokenExpiresAt?: number };

declare const useStoreSelector: <T>(selector: (state: {
	ownUserId: number | undefined;
	users: { id: number; name: string; avatar: AvatarFile | null; status?: "online" | "idle" | "offline" }[];
}) => T) => T;

declare const useClientEvent: (event: "connection:lost" | "connection:restored", handler: () => void) => void;

export {
	type AvatarFile,
	actions,
	useClientEvent,
	usePush,
	useStoreSelector,
	createCallAction,
	useToast,
	useUserData
};
