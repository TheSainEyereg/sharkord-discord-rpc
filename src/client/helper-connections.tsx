import { actions, createCallAction, useStoreSelector } from "@sharkord/plugin-sdk/client";
import { Avatar, AvatarFallback, AvatarImage, Button, SettingsSection } from "@sharkord/ui";
import { useEffect, useState } from "react";
import type { THelperConnections, TSharkord } from "../contract";
import { avatarUrl, initials } from "./member-avatar";
import { formatBuild, matchesServerBuild } from "./client-build";

const callAction = createCallAction<TSharkord>();
const contactTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "long" });
const columns = { gridTemplateColumns: "minmax(0, 1.4fr) minmax(0, .7fr) minmax(0, 1fr) minmax(0, .55fr)" };

export function HelperConnections() {
	const users = useStoreSelector((state) =>
		state.users);

	const [data, setData] = useState<THelperConnections>();
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		async function refresh() {
			try {
				const result = await callAction("getHelperConnections", {});

				if (!stopped) {
					setData(result);
					setFailed(false);
				}
			} catch {
				if (!stopped)
					setFailed(true);
			} finally {
				if (!stopped)
					timer = setTimeout(refresh, 1000);
			}
		}

		void refresh();

		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	}, []);

	const serverTitle = data && `Server plugin ${formatBuild(data.serverBuild)}`;

	const members = new Map(users.map((user) =>
		[user.id, user]));

	return (
		<SettingsSection title="Connected">
			{failed && <p className="text-sm text-destructive">Could not load helper connections.</p>}
			{!failed && !data && <p className="text-sm text-muted-foreground">Loading connections…</p>}
			{!failed && data && (
				<>
					{data.connections.length === 0
						? <p className="text-sm text-muted-foreground">No active helper connections.</p>
						: (
							<>
								<div className="grid gap-3 text-xs text-muted-foreground" style={columns} aria-hidden="true">
									<span>Member</span>
									<span>Helper ver</span>
									<span>Client plugin ver</span>
									<span>Last seen</span>
								</div>
								<ul className="divide-y divide-border">
									{data.connections.map(({ userId, route, helperVersion, clientBuild, seenAt, helperId, tabId, publishing, activityCount, heartbeatMs }) => {
										const age = Math.max(0, data.serverTime - seenAt);
										const seconds = Math.floor(age / 1000);
										const overdue = age > (heartbeatMs ?? data.heartbeatMs);
										const lastSeen = contactTime.format(seenAt);

										const direct = route === "direct";
										const role = direct ? "Direct" : publishing ? "Publishing" : "Standby";
										const count = activityCount === 1 ? "1 activity" : `${activityCount ?? 0} activities`;
										const status = publishing || direct ? `${role} · ${count}` : role;
										const mismatch = !matchesServerBuild(clientBuild, data.serverBuild);

										const version = formatBuild(clientBuild);
										const user = members.get(userId);
										const member = user?.name ?? "Unknown member";
										const avatar = avatarUrl(user?.avatar);
										const label = `${member} (${userId})`;

										return (
											<li key={`${userId}-${helperId}-${tabId}`} className="grid items-center gap-x-3 gap-y-1 py-2 text-sm" style={columns}>
												<Button
													variant="link"
													size="sm"
													className="min-w-0 justify-start px-0"
													title={label}
													aria-label={label}
													onClick={() =>
														actions.openUserProfile(userId)}
												>
													<Avatar className="size-6">
														{avatar && <AvatarImage src={avatar} alt="" />}
														<AvatarFallback className="text-xs">{user ? initials(member) : "?"}</AvatarFallback>
													</Avatar>
													<span className="truncate">{member}</span>
													<span className="shrink-0 text-muted-foreground">{`(${userId})`}</span>
												</Button>
												<span
													className={direct ? "truncate text-destructive" : "truncate"}
													title={direct ? "This helper uses the legacy connection method and sends activity directly to the server." : "Helper connected through the client"}
												>
													{helperVersion ?? "Unknown"}
												</span>
												<span className={mismatch ? "text-destructive wrap-anywhere" : "wrap-anywhere"} title={serverTitle}>
													{version}
												</span>
												<span className={overdue ? "tabular-nums text-destructive" : "tabular-nums"} title={lastSeen}>
													{seconds}
													s ago
												</span>
												<span className="truncate text-xs text-muted-foreground" title={status}>{status}</span>
												<span className="truncate text-xs text-muted-foreground" title={helperId}>
													{helperId && `ID ${helperId.slice(0, 8)}`}
												</span>
												{tabId && (
													<span className="truncate text-xs text-muted-foreground" title={tabId}>
														{`Tab ${tabId.slice(0, 8)}`}
													</span>
												)}
											</li>
										);
									})}
								</ul>
							</>
						)}
				</>
			)}
		</SettingsSection>
	);
}
