import { Button, Card, Group, Input } from "@sharkord/ui";
import { createCallAction, useStoreSelector, useToast, useUserData } from "@sharkord/plugin-sdk/client";
import { useEffect, useRef, useState } from "react";
import type { TSharkord } from "../contract";
import { githubUrl } from "../releases";
import { HelperAccessNotice } from "./helper-access";
import { createLocalPairingCode, pairLocalHelper, useHelperAccess } from "./local-helper";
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

	const toast = useToast();
	const downloadUrl = useHelperDownloadUrl();
	const { data, loading, save } = useUserData<TSharkord>();
	const [token, setToken] = useState("");
	const [busy, setBusy] = useState(false);
	const [pairingCommand, setPairingCommand] = useState("");
	const [manual, setManual] = useState(false);
	const [pairing, setPairing] = useState(false);
	const [pairingStatus, setPairingStatus] = useState("");
	const permission = useHelperAccess();
	const pairingRequestRef = useRef<AbortController | null>(null);

	useEffect(() =>
		() =>
			pairingRequestRef.current?.abort(), [userId, permission.access]);

	const linked = Boolean(data.helperToken) || Boolean(token);
	const shown = token || data.helperToken || "";

	const server = typeof window !== "undefined" && userId !== undefined
		? `${window.location.protocol}//${userId}@${window.location.host}`
		: undefined;

	const manualCommand = server && shown ? `${helperExecutable()} --server ${window.location.origin} --token ${shown}` : "";
	const command = manual ? manualCommand : pairingCommand;
	const canPair = Boolean(globalThis.crypto?.subtle) && permission.access === "granted";

	const getToken = async () => {
		if (shown)
			return shown;

		const result = await callAction("linkHelper", {});

		setToken(result.token);
		await save({ ...data, helperToken: result.token });

		return result.token;
	};

	const pair = async () => {
		if (!server || userId === undefined || !canPair)
			return;

		const code = createLocalPairingCode();
		const command = `${helperExecutable()} --pairing-code ${code}`;
		const controller = new AbortController();

		pairingRequestRef.current?.abort();
		pairingRequestRef.current = controller;
		setManual(false);
		setPairing(true);
		setPairingCommand(command);
		setPairingStatus("Run this command to finish pairing.");

		if (navigator.clipboard)
			void navigator.clipboard.writeText(command).then(() =>
				toast.success("Pairing command copied.")).catch(() =>
				toast.info("Copy the pairing command from the field."));

		try {
			await pairLocalHelper(server, userId, code, getToken, controller.signal);

			if (!controller.signal.aborted) {
				setPairingCommand("");
				setPairingStatus("RPC helper linked.");
			}
		} catch {
			if (!controller.signal.aborted) {
				setPairingCommand("");
				setPairingStatus("Pairing did not finish. Try again or pair using a token.");
			}
		} finally {
			if (pairingRequestRef.current === controller) {
				pairingRequestRef.current = null;
				setPairing(false);
			}
		}
	};

	const showManualPairing = async () => {
		pairingRequestRef.current?.abort();
		setPairingCommand("");
		setPairingStatus("");
		setManual(true);
		setBusy(true);

		try {
			await getToken();
		} catch {
			toast.error("Could not get a helper token.");
		} finally {
			setBusy(false);
		}
	};

	const unlink = async () => {
		setBusy(true);

		try {
			await callAction("unlinkHelper", {});
			setToken("");
			setPairingStatus("");
			setManual(false);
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
			<Button asChild variant="outline" className="w-full">
				<a href={downloadUrl} target="_blank" rel="noopener noreferrer">
					Download latest RPC helper
				</a>
			</Button>
			<Card className="mt-2 gap-0 p-4 shadow-none">
				<Group label="Pair RPC helper" description="Run the helper on the computer where you play.">
					{!manual && permission.access !== "granted" && <HelperAccessNotice {...permission} />}
					{canPair && !manual && (
						<Button
							disabled={!server || busy || loading || pairing}
							onClick={() => {
								void pair();
							}}
						>
							Pair
						</Button>
					)}
					{pairingStatus && <p role="status" className="text-sm text-muted-foreground">{pairingStatus}</p>}
					{command && <Input readOnly aria-label="Helper command" value={command} />}
					{manual && canPair
						? (
							<Button
								variant="link"
								className="w-fit p-0 underline"
								disabled={busy || loading}
								onClick={() => {
									setManual(false);
								}}
							>
								Use automatic pairing
							</Button>
						)
						: (
							<Button
								variant="link"
								className="w-fit p-0 underline"
								disabled={!server || busy || loading}
								onClick={() => {
									void showManualPairing();
								}}
							>
								Using an older helper? Pair using a token
							</Button>
						)}
					{linked && (
						<Button
							variant="outline"
							disabled={busy || loading || pairing}
							onClick={() => {
								void unlink();
							}}
						>
							Unlink helper
						</Button>
					)}
				</Group>
			</Card>
		</>
	);
};

export { UserSettings };
