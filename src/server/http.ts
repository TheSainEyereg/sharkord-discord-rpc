import type { IncomingMessage, ServerResponse } from "node:http";

const MAX_BODY = 64 * 1024;

const readBody = (req: IncomingMessage): Promise<string> =>
	new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;

		req.on("data", (chunk: Buffer) => {
			size += chunk.length;

			if (size > MAX_BODY) {
				reject(new Error("body too large"));
				req.destroy();

				return;
			}

			chunks.push(chunk);
		});
		req.on("end", () => {
			resolve(Buffer.concat(chunks).toString("utf8"));
		});
		req.on("error", reject);
	});

const bearerToken = (req: IncomingMessage): string | undefined => {
	const header = req.headers.authorization;

	if (!header || !header.toLowerCase().startsWith("bearer "))
		return undefined;

	const token = header.slice(7).trim();

	return token || undefined;
};

const sendJson = (res: ServerResponse, status: number, body: unknown) => {
	res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
	res.end(JSON.stringify(body));
};

export {
	bearerToken,
	readBody,
	sendJson
};
