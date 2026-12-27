import { clientBuild, tabId } from "./client-build";
import { startPresenceRelay } from "./presence-relay";
import { useEffect, useRef, useState } from "react";
import { discover, openHelper, receive, validCode, type LocalSocket } from "./helper-socket";
import { watchHelperAccess, type HelperAccess } from "./helper-permission";
import { createGameRelay } from "./game-relay";
import type { TSessionNotice, TSharkord } from "../contract";
import { createCallAction, useClientEvent } from "@sharkord/plugin-sdk/client";

const callAction = createCallAction<TSharkord>();
const ports = [16460, 16461, 16462, 16463, 16464];
let lastPort: number | undefined;

const bytes = (value: string) =>
	new TextEncoder().encode(value);

const hex = (value: ArrayBuffer | Uint8Array) =>
	Array.from(value instanceof Uint8Array ? value : new Uint8Array(value), (byte) =>
		byte.toString(16).padStart(2, "0")).join("");

const fromHex = (value: string) =>
	Uint8Array.from(value.match(/../g) ?? [], (byte) =>
		Number.parseInt(byte, 16));

function hmac(key: Uint8Array<ArrayBuffer>) {
	return crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function exchange(socket: WebSocket, message: object, signal: AbortSignal) {
	socket.send(JSON.stringify(message));

	return receive(socket, signal);
}

export function createLocalPairingCode() {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

	const code = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
		alphabet[byte % alphabet.length]).join("");

	return `${code.slice(0, 4)}-${code.slice(4)}`;
}

async function tryPairLocalHelper(
	{ socket, challenge, port }: LocalSocket,
	server: string,
	userId: number,
	code: string,
	getToken: () => Promise<string>,
	claim: () => boolean,
	signal: AbortSignal
) {
	let verified = false;

	try {
		const keys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
		const publicKey = hex(await crypto.subtle.exportKey("raw", keys.publicKey));

		socket.send(JSON.stringify({ type: "pair", userId: String(userId), publicKey }));

		const approved = await receive(socket, signal, 120_000);

		if (approved.type !== "approved" || !validCode(approved.proof)
			|| typeof approved.publicKey !== "string" || !/^04[0-9a-f]{128}$/.test(approved.publicKey))
			return false;

		const peer = await crypto.subtle.importKey("raw", fromHex(approved.publicKey), {
			name: "ECDH", namedCurve: "P-256"
		}, false, []);

		const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, keys.privateKey, 256);
		const transcript = `sharkord-pair-v1:${server}:${publicKey}:${approved.publicKey}:${challenge}`;
		const password = await crypto.subtle.importKey("raw", bytes(code), "PBKDF2", false, ["deriveBits"]);

		const stretched = await crypto.subtle.deriveBits({
			name: "PBKDF2", hash: "SHA-256", salt: bytes(transcript), iterations: 200_000
		}, password, 256);

		const base = await hmac(new Uint8Array(stretched));
		const key = await hmac(new Uint8Array(await crypto.subtle.sign("HMAC", base, shared)));

		if (!await crypto.subtle.verify("HMAC", key, fromHex(approved.proof), bytes("helper")))
			return false;

		signal.throwIfAborted();

		if (!claim())
			return false;

		verified = true;

		const token = await getToken();
		const credentialKey = await crypto.subtle.sign("HMAC", key, bytes("credential"));
		const encryptionKey = await crypto.subtle.importKey("raw", credentialKey, "AES-GCM", false, ["encrypt"]);

		const credential = await crypto.subtle.encrypt({
			name: "AES-GCM",
			iv: fromHex(challenge).slice(0, 12),
			additionalData: bytes(transcript)
		}, encryptionKey, bytes(token));

		signal.throwIfAborted();

		const result = await exchange(socket, { credential: hex(credential) }, signal);

		if (result.type !== "paired")
			throw new Error("The helper did not save the pairing");

		lastPort = port;

		return true;
	} catch (error) {
		if (verified || signal.aborted)
			throw error;

		return false;
	}
}

export async function pairLocalHelper(
	server: string,
	userId: number,
	code: string,
	getToken: () => Promise<string>,
	signal: AbortSignal
) {
	if (!globalThis.crypto?.subtle || !/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(code))
		throw new Error("A secure Sharkord page and a valid pairing code are required");

	const controller = new AbortController();
	const deadline = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(120_000)]);

	let claimed = false;

	function claim() {
		if (claimed)
			return false;

		claimed = true;

		return true;
	}

	async function waitOnPort(port: number) {
		while (!deadline.aborted) {
			const local = await openHelper(port, deadline);

			if (local)
				try {
					if (await tryPairLocalHelper(local, server, userId, code, getToken, claim, deadline))
						return;
				} finally {
					local.socket.close();
				}

			await new Promise<void>((resolve) => {
				const finish = () => {
					clearTimeout(timer);
					deadline.removeEventListener("abort", finish);
					resolve();
				};

				const timer = setTimeout(finish, 1000);

				deadline.addEventListener("abort", finish, { once: true });

				if (deadline.aborted)
					finish();
			});
		}

		deadline.throwIfAborted();
	}

	try {
		// A waiting socket on one port must not hide a second helper on another port.
		await Promise.race(ports.map(waitOnPort));
	} finally {
		controller.abort();
	}
}

function waitForClose(socket: WebSocket, signal: AbortSignal) {
	return new Promise<void>((resolve) => {
		const close = () => {
			signal.removeEventListener("abort", close);
			socket.removeEventListener("close", close);
			resolve();
		};

		signal.addEventListener("abort", close, { once: true });
		socket.addEventListener("close", close, { once: true });

		if (signal.aborted || socket.readyState >= WebSocket.CLOSING)
			close();
	});
}

export function useHelperAccess() {
	const [access, setAccess] = useState<HelperAccess>("checking");
	const [request, setRequest] = useState<AbortController>();
	const [check, setCheck] = useState(0);

	useEffect(() =>
		watchHelperAccess(setAccess), [check]);

	useEffect(() =>
		() =>
			request?.abort(), [request, access]);

	async function requestAccess() {
		if (request)
			return;

		if (access !== "prompt") {
			setCheck((count) =>
				count + 1);

			return;
		}

		const controller = new AbortController();

		setRequest(controller);

		try {
			// A user-initiated loopback connection lets the browser ask for access.
			const local = await openHelper(lastPort ?? ports[0], controller.signal, 90_000);

			local?.socket.close();
		} finally {
			setRequest(undefined);

			if (!controller.signal.aborted)
				setCheck((count) =>
					count + 1);
		}
	}

	return { access, requestAccess, requesting: Boolean(request) };
}

export function useLocalHelperPresence(sessions: TSessionNotice[], userId?: number, token?: string) {
	const [relay, setRelay] = useState<ReturnType<typeof createGameRelay>>();

	useEffect(() =>
		relay?.update(sessions), [relay, sessions]);

	const permission = useHelperAccess();
	const { access } = permission;
	const [connected, setConnected] = useState(true);
	const [helperReachable, setHelperReachable] = useState<boolean>();

	const activeRef = useRef<AbortController | null>(null);
	const [generation, setGeneration] = useState(0);

	useClientEvent("connection:lost", () => {
		activeRef.current?.abort();
		setConnected(false);
		setRelay(undefined);
		setHelperReachable(undefined);
	});
	useClientEvent("connection:restored", () => {
		setConnected(true);
		setGeneration((value) =>
			value + 1);
	});

	useEffect(() => {
		if (!connected || userId === undefined || access !== "granted")
			return;

		const controller = new AbortController();
		const { signal } = controller;
		const credential = token;

		activeRef.current = controller;

		let presence: ReturnType<typeof startPresenceRelay> | undefined;

		let timer: ReturnType<typeof setTimeout> | undefined;
		let socket: WebSocket | undefined;
		let delay = 250;
		let reached = false;

		async function authenticate(local: LocalSocket, attempt: AbortSignal) {
			reached = true;

			if (!credential || !globalThis.crypto?.subtle)
				return true;

			const key = await hmac(bytes(credential));
			const message = bytes(`presence:${window.location.origin}:${userId}:${local.challenge}`);
			const proof = hex(await crypto.subtle.sign("HMAC", key, message));

			attempt.throwIfAborted();

			const eventNonce = hex(crypto.getRandomValues(new Uint8Array(32)));
			const reply = await exchange(local.socket, { type: "presence", userId: String(userId), proof, eventNonce, relayPresence: !!tabId }, attempt);

			// Older helpers only authenticate the browser and keep using their direct event route.
			if (reply.type !== "connected" || reply.eventProof === undefined)
				return reply.type === "connected";

			const suffix = reply.helperId ? `:${reply.helperId}` : "";
			const response = bytes(`events:${window.location.origin}:${userId}:${local.challenge}:${eventNonce}${suffix}`);

			local.gameEvents = validCode(reply.eventProof) && await crypto.subtle.verify("HMAC", key, fromHex(reply.eventProof), response);

			if (local.gameEvents && reply.helperId) {
				local.helperId = reply.helperId;
				local.helperVersion = reply.helperVersion;
			}

			return local.gameEvents;
		}

		async function connect() {
			timer = undefined;
			reached = false;

			const local = await discover(ports, lastPort, signal, authenticate);

			if (signal.aborted) {
				local?.socket.close();

				return;
			}

			setHelperReachable(reached);

			if (!local) {
				timer = setTimeout(connect, delay);
				delay = Math.min(delay * 2, 2000);

				return;
			}

			lastPort = local.port;
			socket = local.socket;

			if (!credential || !globalThis.crypto?.subtle) {
				socket.close();
				timer = setTimeout(connect, 5000);

				return;
			}

			const failed = new AbortController();
			const lifetime = AbortSignal.any([signal, failed.signal]);
			const { helperId, helperVersion } = local;

			if (helperId && helperVersion && tabId)
				presence = startPresenceRelay(socket, {
					open: async () => {
						const pairingId = hex(await crypto.subtle.digest("SHA-256", bytes(credential)));
						const link = await callAction("openHelper", { tabId, helperId, helperVersion, clientBuild, pairingId });

						if (!link.connectionId) {
							signal.throwIfAborted();
							controller.abort();
							setHelperReachable(false);
							setRelay(undefined);

							throw new Error("Helper pairing revoked");
						}

						return { connectionId: link.connectionId };
					},
					sync: (snapshot) =>
						callAction("syncHelper", snapshot),
					close: (connectionId) =>
						callAction("closeHelper", { connectionId })
				}, () =>
					failed.abort());

			const events = local.gameEvents && socket.readyState === WebSocket.OPEN
				? createGameRelay(socket, (request) =>
					callAction("gameEvent", { ...request, connectionId: presence?.connectionId }), (answer) =>
					callAction("answerActivity", { ...answer, connectionId: presence?.connectionId }))
				: undefined;

			setRelay(events);
			await waitForClose(socket, lifetime);
			events?.stop();
			presence?.stop();
			presence = undefined;
			socket.close();

			if (!signal.aborted) {
				setRelay(undefined);

				if (failed.signal.aborted) {
					timer = setTimeout(connect, delay);
					delay = Math.min(delay * 2, 2000);
				} else {
					delay = 250;
					void connect();
				}
			}
		}

		function suspend() {
			controller.abort();
			presence?.stop();
			socket?.close();
			clearTimeout(timer);
		}

		function resume() {
			if (signal.aborted)
				setGeneration((value) =>
					value + 1);
			else
				retryNow();
		}

		function retryNow() {
			presence?.checkDeadline();

			if (signal.aborted || timer === undefined || document.hidden)
				return;

			clearTimeout(timer);
			void connect();
		}

		window.addEventListener("pagehide", suspend);
		window.addEventListener("pageshow", resume);
		document.addEventListener("freeze", suspend);
		document.addEventListener("resume", resume);
		window.addEventListener("focus", retryNow);
		document.addEventListener("visibilitychange", retryNow);
		void connect();

		return () => {
			window.removeEventListener("pagehide", suspend);
			window.removeEventListener("pageshow", resume);
			document.removeEventListener("freeze", suspend);
			document.removeEventListener("resume", resume);
			window.removeEventListener("focus", retryNow);
			document.removeEventListener("visibilitychange", retryNow);
			suspend();
			activeRef.current = null;
		};
	}, [generation, connected, userId, token, access]);

	return { ...permission, relay, connected: connected ? helperReachable : undefined };
}
