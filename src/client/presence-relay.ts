import type { TClientSnapshot } from "../contract";

type Server = {
	open: () => Promise<{ connectionId: string }>;
	sync: (snapshot: TClientSnapshot) => Promise<{ accepted: boolean }>;
	close: (connectionId: string) => Promise<void>;
};

export function startPresenceRelay(socket: WebSocket, server: Server, reconnect: () => void) {
	let stopped = false;
	let connectionId: string | undefined;
	let deadline = Date.now() + 7000;
	let timer = setTimeout(reconnect, 7000);

	const opening = server.open().catch(() => {
		if (!stopped)
			reconnect();
	});

	function checkDeadline() {
		if (!stopped && Date.now() >= deadline)
			reconnect();
	}

	async function message(event: MessageEvent) {
		try {
			const frame = JSON.parse(event.data);

			if (frame?.type !== "snapshot" || !Number.isSafeInteger(frame.sequence))
				return;

			checkDeadline();

			const link = await opening;

			if (!link || stopped || socket.readyState !== WebSocket.OPEN)
				return;

			connectionId = link.connectionId;

			const { sequence, activities } = frame;
			const { accepted } = await server.sync({ connectionId: link.connectionId, sequence, activities });

			if (stopped)
				return;

			if (!accepted)
				return reconnect();

			socket.send(JSON.stringify({ type: "snapshotAck", sequence }));
			deadline = Date.now() + 18_000;
			clearTimeout(timer);
			timer = setTimeout(reconnect, 18_000);
		} catch {
			if (!stopped)
				reconnect();
		}
	}

	socket.addEventListener("message", message);

	function stop() {
		if (stopped)
			return;

		stopped = true;
		clearTimeout(timer);
		socket.removeEventListener("message", message);
		void opening.then((link) =>
			link && server.close(link.connectionId)).catch(() => {
			// The server expires the link if Sharkord is already disconnected.
		});
	}

	return {
		stop, checkDeadline,
		get connectionId() {
			return connectionId;
		}
	};
}
