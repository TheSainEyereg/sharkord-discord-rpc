import { expect, mock, test } from "bun:test";
import { needsPermission, watchHelperAccess } from "./helper-permission";

function browser(query: Permissions["query"]) {
	return Object.assign(new EventTarget(), { navigator: { permissions: { query } } }) as unknown as Window & typeof globalThis;
}

test("only missing permissions draw attention", () => {
	expect(needsPermission("checking")).toBe(false);
	expect(needsPermission("unsupported")).toBe(false);
	expect(needsPermission("granted")).toBe(false);
	expect(needsPermission("prompt")).toBe(true);
	expect(needsPermission("denied")).toBe(true);
});

test("Sharkord Desktop skips permission queries", () => {
	const query = mock();
	const change = mock();
	const page = Object.assign(browser(query), { sharkordDesktop: {} });

	watchHelperAccess(change, page);
	expect(change).toHaveBeenCalledWith("granted");
	expect(query).not.toHaveBeenCalled();
});

test("loopback permission changes are observed only while mounted", async () => {
	const status = Object.assign(new EventTarget(), { state: "prompt" });

	const query = mock(async () =>
		status as PermissionStatus);

	const change = mock();
	const stop = watchHelperAccess(change, browser(query));

	await Bun.sleep(0);
	expect(query).toHaveBeenCalledWith({ name: "loopback-network" });
	expect(change).toHaveBeenCalledWith("prompt");

	status.state = "granted";
	status.dispatchEvent(new Event("change"));
	expect(change).toHaveBeenLastCalledWith("granted");
	stop?.();
	status.dispatchEvent(new Event("change"));
	expect(change).toHaveBeenCalledTimes(2);
});

test("browsers without either permission report unsupported", async () => {
	const query = mock(async () => {
		throw new TypeError("Unknown permission");
	});

	const change = mock();
	const stop = watchHelperAccess(change, browser(query));

	await Bun.sleep(0);
	expect(query).toHaveBeenLastCalledWith({ name: "local-network-access" });
	expect(change).toHaveBeenCalledWith("unsupported");
	stop?.();
});

test("site settings can restore access when the page regains focus", async () => {
	let state: PermissionState = "denied";

	const page = browser(async () =>
		Object.assign(new EventTarget(), { state }) as PermissionStatus);

	const change = mock();
	const stop = watchHelperAccess(change, page);

	await Bun.sleep(0);
	expect(change).toHaveBeenLastCalledWith("denied");
	state = "granted";
	page.dispatchEvent(new Event("focus"));
	await Bun.sleep(0);
	expect(change).toHaveBeenLastCalledWith("granted");
	stop?.();
	page.dispatchEvent(new Event("focus"));
	await Bun.sleep(0);
	expect(change).toHaveBeenCalledTimes(2);
});
