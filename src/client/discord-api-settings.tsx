import { Button, Group, Input, Label, SettingsSection, Switch } from "@sharkord/ui";
import { createCallAction, useToast } from "@sharkord/plugin-sdk/client";
import { useEffect, useState } from "react";
import type { TDiscordApiSettings, TSharkord } from "../contract";

const callAction = createCallAction<TSharkord>();

const emptySettings = (): TDiscordApiSettings =>
	({
		enabled: false,
		rateLimit: 30,
		useProxy: false,
		proxyUrl: ""
	});

const DiscordApiSettings = () => {
	const toast = useToast();
	const [settings, setSettings] = useState(emptySettings);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		void callAction("getDiscordApiSettings", {}).then(setSettings).catch(() => {
			toast.error("Could not load settings. See logs.");
		});
	}, [toast]);

	const save = async () => {
		setBusy(true);

		try {
			const saved = await callAction("saveDiscordApiSettings", settings);

			setSettings(saved);
			toast.success("Saved");
		} catch {
			toast.error("Could not save. See logs.");
		} finally {
			setBusy(false);
		}
	};

	const check = async () => {
		setBusy(true);

		try {
			const result = await callAction("checkDiscordApi", {});

			if (result.ok)
				toast.success("Connected to Discord");
			else
				toast.error("Could not reach Discord. See logs.");
		} catch {
			toast.error("Could not reach Discord. See logs.");
		} finally {
			setBusy(false);
		}
	};

	return (
		<SettingsSection title="Discord API">
			<Label className="w-full justify-between">
				Allow Discord API requests through this server
				<Switch
					checked={settings.enabled}
					onCheckedChange={(enabled) => {
						setSettings({ ...settings, enabled });
					}}
				/>
			</Label>
			{settings.enabled
				? (
					<>
						<Group label="Rate limit" description="Requests per helper per minute.">
							<Input
								type="number"
								min={1}
								max={600}
								value={String(settings.rateLimit)}
								onChange={(event) => {
									setSettings({
										...settings,
										rateLimit: Number(event.target.value)
									});
								}}
							/>
						</Group>
						<Label className="w-full justify-between">
							Use proxy
							<Switch
								checked={settings.useProxy}
								onCheckedChange={(useProxy) => {
									setSettings({ ...settings, useProxy });
								}}
							/>
						</Label>
						{settings.useProxy
							? (
								<Group
									label="Proxy"
									description="http:// or https:// URL, optionally with login and password."
								>
									<Input
										value={settings.proxyUrl}
										placeholder="http://login:pass@127.0.0.1:8080"
										onChange={(event) => {
											setSettings({
												...settings,
												proxyUrl: event.target.value
											});
										}}
									/>
								</Group>
							)
							: null}
					</>
				)
				: null}
			<Button
				variant="outline"
				className="w-full"
				disabled={busy || !settings.enabled}
				onClick={() => {
					void check();
				}}
			>
				Check connection
			</Button>
			<Button
				className="w-full"
				disabled={busy}
				onClick={() => {
					void save();
				}}
			>
				Save
			</Button>
		</SettingsSection>
	);
};

export { DiscordApiSettings };
