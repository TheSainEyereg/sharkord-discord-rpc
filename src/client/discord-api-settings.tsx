import { Button, Group, Input, Label, SettingsSection, Switch } from "@sharkord/ui";
import { createCallAction, useToast } from "@sharkord/plugin-sdk/client";
import { useEffect, useState } from "react";
import type { TDiscordApiSettings, TSharkord } from "../contract";

const callAction = createCallAction<TSharkord>();

function DiscordApiSettings() {
	const toast = useToast();

	const [settings, setSettings] = useState<TDiscordApiSettings>({
		enabled: false,
		rateLimit: 30,
		useProxy: false,
		proxyUrl: "",
		cdnEnabled: false,
		cdnUseProxy: false
	});

	const [busy, setBusy] = useState(false);
	const proxyEnabled = settings.enabled || settings.cdnEnabled;
	const showProxyUrl = proxyEnabled && settings.useProxy;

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
		<SettingsSection title="Discord API/CDN">
			<Label className="w-full justify-between">
				Allow proxying Discord API requests
				<Switch
					checked={settings.enabled}
					onCheckedChange={(enabled) => {
						setSettings({ ...settings, enabled });
					}}
				/>
			</Label>
			{settings.enabled && (
				<Group label="Rate limit" description="API requests per helper per minute.">
					<Input
						type="number"
						min={1}
						max={600}
						value={String(settings.rateLimit)}
						onChange={(event) => {
							setSettings({ ...settings, rateLimit: Number(event.target.value) });
						}}
					/>
				</Group>
			)}
			<Label className="w-full justify-between">
				Proxy Discord CDN images
				<Switch
					checked={settings.cdnEnabled}
					onCheckedChange={(cdnEnabled) => {
						setSettings({ ...settings, cdnEnabled });
					}}
				/>
			</Label>
			{proxyEnabled && (
				<Label className="w-full justify-between">
					Use an upstream proxy
					<Switch
						checked={settings.useProxy}
						onCheckedChange={(useProxy) => {
							setSettings({ ...settings, useProxy });
						}}
					/>
				</Label>
			)}
			{showProxyUrl && (
				<>
					<Group
						label="Proxy URL"
						description="Used for API requests and image metadata. Supports HTTP and HTTPS with optional credentials."
					>
						<Input
							value={settings.proxyUrl}
							placeholder="http://login:pass@127.0.0.1:8080"
							onChange={(event) => {
								setSettings({ ...settings, proxyUrl: event.target.value });
							}}
						/>
					</Group>
					{settings.cdnEnabled && (
						<Label className="w-full justify-between">
							Also use for CDN images
							<Switch
								checked={settings.cdnUseProxy}
								onCheckedChange={(cdnUseProxy) => {
									setSettings({ ...settings, cdnUseProxy });
								}}
							/>
						</Label>
					)}
				</>
			)}
			<Button
				variant="outline"
				className="w-full"
				disabled={busy || !proxyEnabled}
				onClick={check}
			>
				Check connection
			</Button>
			<Button
				className="w-full"
				disabled={busy}
				onClick={save}
			>
				Save
			</Button>
		</SettingsSection>
	);
}

export { DiscordApiSettings };
