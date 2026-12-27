import type { TPluginBuild } from "../contract";
import { pluginBuild } from "../build-info";

export const tabId = globalThis.crypto?.randomUUID?.();

export const clientBuild = {
	version: new URL(import.meta.url).searchParams.get("v") || pluginBuild.version,
	revision: pluginBuild.revision
};

export function matchesServerBuild(client: TPluginBuild | undefined, server: TPluginBuild) {
	return !!client?.revision && client.version === server.version && client.revision === server.revision;
}

export function formatBuild(build?: TPluginBuild) {
	return build ? `${build.version} (${build.revision?.slice(0, 9) ?? "unknown"})` : "Unknown";
}
