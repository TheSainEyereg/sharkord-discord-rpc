import { useEffect, useState } from "react";
import { watchHelperAccess, type HelperAccess } from "./helper-permission";
import { useClientEvent } from "@sharkord/plugin-sdk/client";

const ports = [16460, 16461, 16462, 16463, 16464];
let lastPort: number | undefined;

type LocalMessage = {
	version?: number;
	challenge?: string;
	type?: string;
	helperVersion?: string;
	proof?: string;
	publicKey?: string;
};

function receive(socket: WebSocket, signal: AbortSignal, wait = 1200) {
	return new Promise<LocalMessage>((resolve, reject) => {
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(wait)]);

		function finish() {
			socket.removeEventListener("message", message);
			socket.removeEventListener("close", closed);
			socket.removeEventListener("error", closed);
			deadline.removeEventListener("abort", closed);
		}

		function closed() {
			finish();
			reject(new Error("Local helper did not respond"));
		}

		function message(event: MessageEvent) {
			finish();

			try {
				resolve(JSON.parse(event.data));
			} catch (error) {
				reject(error);
			}
		}

		socket.addEventListener("message", message);
		socket.addEventListener("close", closed);
		socket.addEventListener("error", closed);
		deadline.addEventListener("abort", closed, { once: true });

		if (deadline.aborted || socket.readyState >= WebSocket.CLOSING)
			closed();
	});
}

type LocalSocket = { socket: WebSocket; challenge: string; port: number };

async function openHelper(port: number, signal: AbortSignal, wait?: number): Promise<LocalSocket | undefined> {
	signal.throwIfAborted();

	let socket: WebSocket | undefined;

	try {
		socket = new WebSocket(`ws://127.0.0.1:${port}/sharkord-rpc/v1`);

		const hello = await receive(socket, signal, wait);

		if (hello.version === 1 && validCode(hello.challenge))
			return { socket, challenge: hello.challenge, port };
	} catch {
		// This port may be free, blocked or in use by another application.
	}

	socket?.close();

	return undefined;
}

async function* discover(signal: AbortSignal): AsyncGenerator<LocalSocket> {
	const order = lastPort === undefined
		? ports
		: [lastPort, ...ports.filter((port) =>
			port !== lastPort)];

	for (const port of order) {
		const local = await openHelper(port, signal);

		if (local)
			try {
				yield local;
			} finally {
				local.socket.close();
			}
	}
}

const bytes = (value: string) =>
	new TextEncoder().encode(value);

const hex = (value: ArrayBuffer | Uint8Array) =>
	Array.from(value instanceof Uint8Array ? value : new Uint8Array(value), (byte) =>
		byte.toString(16).padStart(2, "0")).join("");

const fromHex = (value: string) =>
	Uint8Array.from(value.match(/../g) ?? [], (byte) =>
		Number.parseInt(byte, 16));

function validCode(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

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

export function useLocalHelperPresence(userId?: number, token?: string) {
	const permission = useHelperAccess();
	const { access } = permission;
	const [connected, setConnected] = useState(true);
	const [helperReachable, setHelperReachable] = useState<boolean>();

	useClientEvent("connection:lost", () =>
		setConnected(false));
	useClientEvent("connection:restored", () =>
		setConnected(true));

	useEffect(() => {
		if (!connected || userId === undefined || access !== "granted")
			return;

		const controller = new AbortController();
		const { signal } = controller;
		const credential = token;

		let timer: ReturnType<typeof setTimeout> | undefined;
		let socket: WebSocket | undefined;
		let delay = 1000;

		async function connect() {
			let reached = false;

			try {
				for await (const local of discover(signal)) {
					socket = local.socket;
					signal.throwIfAborted();
					reached = true;
					setHelperReachable(true);

					if (!credential || !globalThis.crypto?.subtle) {
						delay = 30_000;

						return;
					}

					try {
						const key = await hmac(bytes(credential));

						const proof = hex(await crypto.subtle.sign("HMAC", key, bytes(
							`presence:${window.location.origin}:${userId}:${local.challenge}`
						)));

						signal.throwIfAborted();

						const reply = await exchange(socket, { type: "presence", userId: String(userId), proof }, signal);

						if (reply.type !== "connected")
							continue;
					} catch {
						continue;
					}

					lastPort = local.port;
					delay = 1000;
					await waitForClose(socket, signal);

					if (!signal.aborted)
						setHelperReachable(false);

					return;
				}

				if (!reached && !signal.aborted)
					setHelperReachable(false);
			} catch {
				// Closing the page or changing accounts cancels discovery.
			} finally {
				socket?.close();

				if (!signal.aborted) {
					timer = setTimeout(connect, delay);
					delay = Math.min(delay * 2, 30_000);
				}
			}
		}

		void connect();

		return () => {
			controller.abort();
			socket?.close();
			clearTimeout(timer);
		};
	}, [connected, userId, token, access]);

	return { ...permission, connected: connected ? helperReachable : undefined };
}
