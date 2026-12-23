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
	success(message: string): string | undefined;
	error(message: string): string | undefined;
};

export {
	createCallAction,
	useToast,
	useUserData
};
