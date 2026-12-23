export function createPresenceRefresh(load: (signal: AbortSignal) => Promise<void>) {
	let controller: AbortController | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let delay = 1000;

	function stop() {
		clearTimeout(timer);
		controller?.abort();
		controller = undefined;
		delay = 1000;
	}

	async function attempt() {
		controller = new AbortController();

		const { signal } = controller;

		try {
			await load(signal);
		} catch (error) {
			if (signal.aborted)
				return;

			console.warn("Could not load Sharkord presence", error);
			timer = setTimeout(attempt, delay);
			delay = Math.min(delay * 2, 30_000);
		}
	}

	function refresh() {
		stop();

		return attempt();
	}

	return { refresh, stop };
}
