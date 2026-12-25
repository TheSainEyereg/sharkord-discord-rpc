import { Button, Group, Input } from "@sharkord/ui";
import { createCallAction, useStoreSelector, useUserData } from "@sharkord/plugin-sdk/client";
import { useState } from "react";
import type { TSharkord } from "../contract";
import { githubUrl } from "../releases";
import { useHelperDownloadUrl } from "./releases";

const callAction = createCallAction<TSharkord>();

function helperExecutable() {
	if (typeof navigator === "undefined")
		return "sharkord-rpc-helper";

	const { platform, userAgent } = navigator;

	if (/^Win/i.test(platform) || /Windows/i.test(userAgent))
		return ".\\sharkord-rpc-helper.exe";

	if (/^(Mac|Linux)/i.test(platform) || /Macintosh|Linux/i.test(userAgent))
		return "./sharkord-rpc-helper";

	return "sharkord-rpc-helper";
}

const UserSettings = () => {
	const userId = useStoreSelector((state) =>
		state.ownUserId);

	const downloadUrl = useHelperDownloadUrl();
	const { data, loading, save } = useUserData<TSharkord>();
	const [token, setToken] = useState("");
	const [busy, setBusy] = useState(false);
	const linked = Boolean(data.helperToken) || Boolean(token);
	const shown = token || data.helperToken || "";

	const server = typeof window !== "undefined" && userId !== undefined
		? `${window.location.protocol}//${userId}@${window.location.host}`
		: undefined;

	const command = server ? `${helperExecutable()} --server ${server} --token ${shown}` : "";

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
			<Group
				label="RPC helper"
				description="Run the helper on the same computer as the game. Stop the official Discord client if it already owns the local RPC socket."
			>
				{linked
					? (
						<>
							<Input readOnly value={shown} />
							{command && <Input readOnly value={command} />}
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
				<Button asChild>
					<a href={downloadUrl} target="_blank" rel="noopener noreferrer">
						Download latest RPC helper
					</a>
				</Button>
			</Group>
		</>
	);
};

export { UserSettings };
