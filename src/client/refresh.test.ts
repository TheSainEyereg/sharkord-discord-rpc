import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { createPresenceRefresh } from "./refresh";

afterEach(() => {
	mock.restore();
});

test("presence retries back off until success and reset on reconnect", async () => {
	spyOn(console, "warn").mockImplementation(() => {});

	const timers = spyOn(globalThis, "setTimeout");
	let online = false;

	const load = mock(async () => {
		if (!online)
			throw new Error("offline");
	});

	const { refresh, stop } = createPresenceRefresh(load);

	try {
		await refresh();

		for (const expected of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
			const [retry, delay] = timers.mock.calls.at(-1)!;

			expect(delay).toBe(expected);
			clearTimeout(timers.mock.results.at(-1)!.value as ReturnType<typeof setTimeout>);
			online = timers.mock.calls.length === 7;
			await retry();
		}

		expect(load).toHaveBeenCalledTimes(8);
		expect(timers).toHaveBeenCalledTimes(7);

		online = false;
		await refresh();
		expect(timers.mock.calls.at(-1)![1]).toBe(1000);
	} finally {
		stop();
	}
});

test("reconnect replaces pending retries and unmount cancels the last one", async () => {
	spyOn(console, "warn").mockImplementation(() => {});

	const timers = spyOn(globalThis, "setTimeout");
	const cancel = spyOn(globalThis, "clearTimeout");

	const { refresh, stop } = createPresenceRefresh(async () => {
		throw new Error("offline");
	});

	await refresh();
	await refresh();
	expect(cancel).toHaveBeenCalledWith(timers.mock.results[0].value);
	stop();
	expect(cancel).toHaveBeenCalledWith(timers.mock.results[1].value);
});

test("an aborted request cannot schedule another retry", async () => {
	const load = mock(async (signal: AbortSignal) => {
		await Promise.resolve();
		signal.throwIfAborted();
	});

	const warn = spyOn(console, "warn");
	const { refresh, stop } = createPresenceRefresh(load);

	await Promise.all([refresh(), refresh()]);
	expect(load.mock.calls[0][0].aborted).toBe(true);
	stop();
	expect(load.mock.calls[1][0].aborted).toBe(true);
	expect(warn).not.toHaveBeenCalled();
});
