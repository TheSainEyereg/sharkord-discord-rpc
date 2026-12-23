import { Button, Group, Input, Label, Switch } from "@sharkord/ui";
import { createCallAction, useToast, useUserData } from "@sharkord/plugin-sdk/client";
import { useState } from "react";
import type { TSharkord } from "../contract";

export const githubUrl = "https://github.com/TheSainEyereg/sharkord-discord-rpc";

const callAction = createCallAction<TSharkord>();

const UserSettings = () => {
	const toast = useToast();
	const { data, loading, save } = useUserData<TSharkord>();
	const [token, setToken] = useState("");
	const [busy, setBusy] = useState(false);
	const linked = Boolean(data.helperToken) || Boolean(token);
	const shown = token || data.helperToken || "";
	const server = typeof window === "undefined" ? "" : window.location.origin;

	const changePatches = async (enabled: boolean) => {
		setBusy(true);

		try {
			await save({ ...data, enableUiPatches: enabled });
		} catch {
			toast.error("Could not save your interface settings.");
		} finally {
			setBusy(false);
		}
	};

	const link = async () => {
		setBusy(true);

		try {
			const result = await callAction("linkHelper", {});

			setToken(result.token);
			await save({ ...data, helperToken: result.token });
		} finally {
			setBusy(false);
		}
	};

	const unlink = async () => {
		setBusy(true);

		try {
			await callAction("unlinkHelper", {});
			setToken("");
			await save({ ...data, helperToken: undefined });
		} finally {
			setBusy(false);
		}
	};

	return (
		<>
			<Button asChild variant="outline" className="w-full">
				<a href={githubUrl} target="_blank" rel="noreferrer">
					GitHub
				</a>
			</Button>
			<Group label="Interface">
				<Label className="w-full justify-between">
					Enable unofficial UI patches
					<Switch
						checked={data.enableUiPatches === true}
						disabled={busy || loading}
						onCheckedChange={changePatches}
					/>
				</Label>
				<span className="text-xs text-muted-foreground">
					These patches make Sharkord look more like Discord by showing activity below member names and next to your online status. They may break after a Sharkord update.
				</span>
			</Group>
			<Group
				label="Helper"
				description="Run the helper on the same computer as the game. Stop the official Discord client if it already owns the local RPC socket."
			>
				{linked
					? (
						<>
							<Input readOnly value={shown} />
							<Input
								readOnly
								value={`sharkord-rpc-helper --server ${server} --token ${shown}`}
							/>
							<Button
								variant="outline"
								disabled={busy || loading}
								onClick={() => {
									void unlink();
								}}
							>
								Unlink helper
							</Button>
						</>
					)
					: (
						<Button
							disabled={busy || loading}
							onClick={() => {
								void link();
							}}
						>
							Link helper
						</Button>
					)}
			</Group>
		</>
	);
};

export { UserSettings };
