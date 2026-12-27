import { Button } from "@sharkord/ui";
import type { useHelperAccess } from "./local-helper";

export function HelperAccessNotice({ access, requesting, requestAccess }: ReturnType<typeof useHelperAccess>) {
	if (access === "unsupported")
		return <p className="text-sm text-muted-foreground">This browser doesn't support local RPC helper permissions.</p>;

	if (access === "checking")
		return <p className="text-sm text-muted-foreground">Checking local access…</p>;

	const blocked = access === "denied";

	return (
		<>
			<p className="text-sm text-muted-foreground">
				{blocked
					? "Local access is blocked. Allow this site to connect to apps on this device in your browser’s site settings."
					: "Sharkord needs permission to connect to the RPC helper on this device."}
			</p>
			<Button size="sm" disabled={requesting} onClick={requestAccess}>
				{blocked ? "Check again" : "Request access"}
			</Button>
		</>
	);
}
