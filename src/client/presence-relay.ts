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
	let timer = setTimeout(fail, 7000);

	function fail() {
		if (stopped)
			return;

		stop();
		reconnect();
	}

	function close(id: string) {
		void server.close(id).catch(() => {
			// The server expires the link if Sharkord is already disconnected.
		});
	}

	const opening = server.open().then((link) => {
		if (stopped)
			close(link.connectionId);
		else
			connectionId = link.connectionId;
	}).catch(fail);

	function checkDeadline() {
		if (Date.now() >= deadline)
			fail();
	}

	async function message(event: MessageEvent) {
		try {
			const frame = JSON.parse(event.data);

			if (frame?.type !== "snapshot" || !Number.isSafeInteger(frame.sequence))
				return;

			await opening;
			checkDeadline();

			if (!connectionId || stopped || socket.readyState !== WebSocket.OPEN)
				return;

			const { sequence, activities } = frame;
			const { accepted } = await server.sync({ connectionId, sequence, activities });

			checkDeadline();

			if (stopped)
				return;

			if (!accepted)
				return fail();

			socket.send(JSON.stringify({ type: "snapshotAck", sequence }));
			deadline = Date.now() + 18_000;
			clearTimeout(timer);
			timer = setTimeout(fail, 18_000);
		} catch {
			fail();
		}
	}

	socket.addEventListener("message", message);

	function stop() {
		if (stopped)
			return;

		stopped = true;
		clearTimeout(timer);
		socket.removeEventListener("message", message);

		if (connectionId)
			close(connectionId);
	}

	return {
		stop, checkDeadline,
		get connectionId() {
			return connectionId;
		}
	};
}
