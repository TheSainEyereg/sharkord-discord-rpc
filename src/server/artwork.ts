import type { ServerResponse } from "node:http";
import type { TDiscordApiSettings } from "../contract";
import { sendJson } from "./http";

const MAX_BYTES = 8 * 1024 * 1024;
const requests = new Set<AbortController>();

export function stopArtwork() {
	for (const controller of requests)
		controller.abort();

	requests.clear();
}

function destination(resource: string) {
	if (/^api\/(?:applications\/\d{1,32}\/rpc|oauth2\/applications\/\d{1,32}\/assets)$/.test(resource))
		return `https://discord.com/api/v10/${resource.slice(4)}`;

	if (resource.startsWith("cdn/"))
		return `https://cdn.discordapp.com/${resource.slice(4)}`;

	if (resource.startsWith("media/"))
		return `https://media.discordapp.net/${resource.slice(6)}`;
}

async function readArtwork(response: Response) {
	if (!response.body || Number(response.headers.get("content-length")) > MAX_BYTES)
		throw new Error("Invalid artwork size");

	const chunks: Uint8Array[] = [];
	let size = 0;

	const reader = response.body.getReader();

	while (true) {
		const { done, value: chunk } = await reader.read();

		if (done)
			break;

		size += chunk.byteLength;

		if (size > MAX_BYTES)
			throw new Error("Artwork too large");

		chunks.push(chunk);
	}

	return Buffer.concat(chunks, size);
}

export async function serveArtwork(
	url: string | undefined,
	res: ServerResponse,
	userId: number | undefined,
	settings: TDiscordApiSettings
) {
	if (userId === undefined)
		return sendJson(res, 401, { error: "authentication required" });

	if (!settings.cdnEnabled)
		return sendJson(res, 403, { error: "Discord artwork proxy is off" });

	const resource = new URLSearchParams(url?.split("?")[1]).get("resource") ?? "";
	const target = destination(resource);

	if (!target || resource.length > 2048)
		return sendJson(res, 400, { error: "invalid artwork resource" });

	const api = resource.startsWith("api/");
	const controller = new AbortController();

	const cancel = () =>
		controller.abort();

	requests.add(controller);
	res.once("close", cancel);

	try {
		const init: RequestInit & { proxy?: string } = {
			signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
			redirect: "error"
		};

		if (settings.useProxy && (api || settings.cdnUseProxy))
			init.proxy = settings.proxyUrl;

		const response = await fetch(target, init);
		const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
		const allowed = api ? type === "application/json" : /^image\/(png|jpeg|gif|webp|avif)$/.test(type ?? "");

		if (!response.ok || !allowed || !type)
			throw new Error("Invalid Discord response");

		const body = await readArtwork(response);

		if (controller.signal.aborted)
			return;

		res.writeHead(200, {
			"Content-Type": type,
			"Cache-Control": "private, max-age=300",
			"X-Content-Type-Options": "nosniff"
		});
		res.end(body);
	} catch {
		if (!res.destroyed)
			sendJson(res, 502, { error: "Discord artwork unavailable" });
	} finally {
		res.off("close", cancel);
		requests.delete(controller);
		controller.abort();
	}
}
