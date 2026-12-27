type LocalMessage = {
	version?: number;
	challenge?: string;
	type?: string;
	helperVersion?: string;
	helperId?: string;
	eventProof?: string;
	proof?: string;
	publicKey?: string;
};

export function receive(socket: WebSocket, signal: AbortSignal, wait = 1200) {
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

export type LocalSocket = { socket: WebSocket; challenge: string; port: number; gameEvents?: boolean; helperId?: string; helperVersion?: string };

// Chromium may delay the handshake by up to five seconds after failed connections.
export async function openHelper(port: number, signal: AbortSignal, wait = 6500): Promise<LocalSocket | undefined> {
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

export function validCode(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export async function discover(
	ports: number[],
	lastPort: number | undefined,
	signal: AbortSignal,
	authenticate: (local: LocalSocket, signal: AbortSignal) => Promise<boolean>
) {
	const controller = new AbortController();
	const attempt = AbortSignal.any([signal, controller.signal]);
	const preferred = lastPort ?? ports[0];

	async function probe(port: number) {
		const local = await openHelper(port, attempt);

		if (!local)
			throw new Error("No helper on this port");

		try {
			attempt.throwIfAborted();

			if (!await authenticate(local, attempt))
				throw new Error("Helper did not accept this account");

			attempt.throwIfAborted();
			controller.abort();

			return local;
		} catch (error) {
			local.socket.close();

			throw error;
		}
	}

	// Give the usual port a head start without letting a silent listener stall discovery.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const first = probe(preferred);

	const headStart = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, 80);
	});

	try {
		const ready = await Promise.race([first.catch(() =>
			undefined), headStart]);

		if (ready || signal.aborted)
			return ready;

		const others = ports.filter((port) =>
			port !== preferred).map(probe);

		return await Promise.any([first, ...others]);
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}
