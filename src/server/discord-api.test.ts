import { expect, test } from "bun:test";
import {
	applicationIdFromUrl,
	parseSettings,
	proxyUrlError,
	settingsError
} from "./discord-api";

test("proxy URL accepts http and https with optional login", () => {
	expect(proxyUrlError("http://login:pass@127.0.0.1:8080")).toBeUndefined();
	expect(proxyUrlError("https://proxy.example/path")).toBeUndefined();
	expect(proxyUrlError("socks5://127.0.0.1:1080")).toBe("proxy URL must start with http:// or https://");
	expect(proxyUrlError("not a url")).toBe("proxy URL is invalid");
});

test("settings clamp the rate limit and keep the proxy off by default", () => {
	expect(parseSettings(undefined)).toEqual({
		enabled: false,
		rateLimit: 30,
		useProxy: false,
		proxyUrl: "",
		cdnEnabled: false,
		cdnUseProxy: false
	});
	expect(parseSettings({ enabled: true, rateLimit: 0 }).rateLimit).toBe(1);
	expect(settingsError({
		enabled: true,
		rateLimit: 30,
		useProxy: true,
		proxyUrl: "",
		cdnEnabled: false,
		cdnUseProxy: false
	})).toBe("proxy URL is empty");
});

test("application id comes from the last path segment", () => {
	expect(applicationIdFromUrl("/discord/application/1506330530394804254")).toBe("1506330530394804254");
	expect(applicationIdFromUrl("/plugins/sharkord-rpc/discord/application/1506330530394804254")).toBe("1506330530394804254");
	expect(applicationIdFromUrl("/discord/application/abc")).toBeUndefined();
});
