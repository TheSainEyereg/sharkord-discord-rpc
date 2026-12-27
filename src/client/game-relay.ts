import { GAME_DELIVERY_MS, gameEvents, type TSessionNotice, type TSharkord } from "../contract";

type EventRequest = TSharkord["actions"]["gameEvent"];
type Answer = TSharkord["actions"]["answerActivity"];

type Delivery = {
	request: EventRequest["payload"];
	receipt?: string;
	timer?: ReturnType<typeof setTimeout>;
};

export function createGameRelay(
	socket: WebSocket,
	gameEvent: (payload: EventRequest["payload"]) => Promise<EventRequest["response"]>,
	answer: (payload: Answer["payload"]) => Promise<Answer["response"]>
) {
	const pending = new Map<string, Delivery>();
	let subscriptions = new Set<string>();
	let notices: TSessionNotice[] = [];
	let stopped = false;

	function subscribed(notice: TSessionNotice) {
		return subscriptions.has(`${notice.applicationId}:${gameEvents[notice.action]}`);
	}

	function active(item: Delivery) {
		return !stopped && pending.get(item.request.id) === item && socket.readyState === WebSocket.OPEN;
	}

	function retry(item: Delivery, delay: number) {
		clearTimeout(item.timer);
		item.timer = setTimeout(() =>
			void forward(item), delay);
	}

	async function forward(item: Delivery) {
		if (!active(item))
			return;

		try {
			const { command, retryAfter } = await gameEvent(item.request);

			if (!active(item) || item.request.ack)
				return;

			if (command) {
				item.receipt = command.receipt;
				socket.send(JSON.stringify({ type: "command", command }));
				retry(item, GAME_DELIVERY_MS);
			} else if (retryAfter)
				retry(item, retryAfter);
		} catch {
			if (active(item))
				retry(item, 1000);
		}
	}

	function update(next: TSessionNotice[]) {
		if (stopped)
			return;

		notices = next;

		for (const [id, item] of pending)
			if (!next.some((notice) =>
				notice.id === id && notice.action === item.request.action && subscribed(notice))) {
				clearTimeout(item.timer);
				pending.delete(id);
			}

		for (const notice of next) {
			if (!subscribed(notice) || pending.has(notice.id))
				continue;

			const { id, action, applicationId } = notice;
			const item = { request: { id, action, applicationId } };

			pending.set(id, item);
			void forward(item);
		}
	}

	async function reply(id: string, applicationId: string, accept: boolean) {
		let ok = false;

		try {
			const { status } = await answer({ id, applicationId, accept });

			ok = status === "queued" || status === "declined";
		} catch {
			// The game must receive an error if Sharkord did not confirm the response.
		}

		if (!stopped && socket.readyState === WebSocket.OPEN)
			socket.send(JSON.stringify({ type: "answerResult", id, ok }));
	}

	function message(event: MessageEvent) {
		let data;

		try {
			data = JSON.parse(event.data);
		} catch {
			return;
		}

		if (data?.type === "subscriptions" && Array.isArray(data.subscriptions)) {
			subscriptions = new Set();

			for (const sub of data.subscriptions)
				if (typeof sub?.applicationId === "string" && typeof sub.event === "string")
					subscriptions.add(`${sub.applicationId}:${sub.event}`);

			update(notices);
		} else if (data?.type === "ack" && typeof data.receipt === "string") {
			for (const item of pending.values())
				if (item.receipt === data.receipt) {
					clearTimeout(item.timer);
					item.request.ack = data.receipt;
					void forward(item);

					break;
				}
		} else if (data?.type === "answer" && typeof data.id === "string"
			&& typeof data.applicationId === "string" && typeof data.accept === "boolean")
			void reply(data.id, data.applicationId, data.accept);
	}

	function stop() {
		stopped = true;
		socket.removeEventListener("message", message);

		for (const item of pending.values())
			clearTimeout(item.timer);

		pending.clear();
	}

	socket.addEventListener("message", message);
	socket.send(JSON.stringify({ type: "events" }));

	return { update, subscribed, stop };
}
