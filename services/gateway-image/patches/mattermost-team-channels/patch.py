#!/usr/bin/env python3
"""Team-qualified Mattermost channel targets.

@openclaw/mattermost lists directory channels by bare name, so on a server with
several teams every team's `town-square` matches and a send to "town-square"
fails as ambiguous (Brightwire, 9 teams, 2026-10-08). This patch names each
directory entry `<team-name>/<channel-name>` and also matches
`<team-id>/<channel-name>`, so an agent can target the Town Square of the team
it is in from the inbound `group_space` (the team id). `channel:<name>` targets skip the
directory and resolved by name to the first team that had the channel (Brightwire test B posted
to marketing's Town Square, 2026-10-08); they now take the same team forms and refuse a bare name
that exists in several teams. See README.md.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

MARK = "/* axle mattermost-team-channels */"

OLD = """		const me = await fetchMattermostMe(client);
		const channels = await client.request(`/users/${me.id}/channels?per_page=200`);
		for (const ch of channels) {
			if (ch.type !== "O" && ch.type !== "P") continue;
			if (seenIds.has(ch.id)) continue;
			if (q) {
				const name = normalizeLowercaseStringOrEmpty(ch.name);
				const display = normalizeLowercaseStringOrEmpty(ch.display_name);
				if (!name.includes(q) && !display.includes(q)) continue;
			}
			seenIds.add(ch.id);
			entries.push({
				kind: resolveMattermostTrustedChatKind({ channelType: ch.type }) === "group" ? "group" : "channel",
				id: `channel:${ch.id}`,
				name: ch.name ?? void 0,
				handle: ch.display_name ?? void 0
			});
		}"""

NEW = """		const me = await fetchMattermostMe(client);
		const channels = await client.request(`/users/${me.id}/channels?per_page=200`);
		""" + MARK + """
		const teamNames = /* @__PURE__ */ new Map();
		try {
			for (const team of await fetchMattermostUserTeams(client, me.id)) if (team?.id) teamNames.set(team.id, team.name ?? team.id);
		} catch (err) {
			console.debug?.("[mattermost-directory] listGroups: team names unavailable:", err?.message);
		}
		for (const ch of channels) {
			if (ch.type !== "O" && ch.type !== "P") continue;
			if (seenIds.has(ch.id)) continue;
			const teamName = ch.team_id ? teamNames.get(ch.team_id) : void 0;
			const qualified = teamName && ch.name ? `${teamName}/${ch.name}` : void 0;
			const qualifiedById = ch.team_id && ch.name ? `${ch.team_id}/${ch.name}` : void 0;
			if (q) {
				const name = normalizeLowercaseStringOrEmpty(ch.name);
				const display = normalizeLowercaseStringOrEmpty(ch.display_name);
				const byTeam = normalizeLowercaseStringOrEmpty(qualified);
				const byTeamId = normalizeLowercaseStringOrEmpty(qualifiedById);
				if (!name.includes(q) && !display.includes(q) && !(byTeam && byTeam.includes(q)) && !(byTeamId && byTeamId === q)) continue;
			}
			seenIds.add(ch.id);
			entries.push({
				kind: resolveMattermostTrustedChatKind({ channelType: ch.type }) === "group" ? "group" : "channel",
				id: `channel:${ch.id}`,
				name: qualified ?? ch.name ?? void 0,
				handle: ch.display_name ? (qualifiedById ? `${ch.display_name} ${qualifiedById}` : ch.display_name) : qualifiedById
			});
		}"""


NAME_MARK = "/* axle mattermost-team-channels: by-name */"

NAME_OLD = """async function resolveChannelIdByName(params) {
	const { client, name } = params;
	const key = `${cacheKey(client.baseUrl, client.token)}::channel::${normalizeLowercaseStringOrEmpty(name)}`;
	const cached = channelByNameCache.get(key);
	if (cached) return cached;
	const me = await fetchMattermostMe(client);
	const teams = await fetchMattermostUserTeams(client, me.id);
	for (const team of teams) try {
		const channel = await fetchMattermostChannelByName(client, team.id, name);
		if (channel?.id) {
			cacheOutboundEntry(channelByNameCache, key, channel.id, MATTERMOST_TARGET_CACHE_MAX_ENTRIES);
			return channel.id;
		}
	} catch (error) {
		if (parseMattermostApiStatus(error) !== 404) throw error;
	}
	throw new Error(`Mattermost channel "#${name}" not found in any team the bot belongs to`);
}"""

NAME_NEW = """async function resolveChannelIdByName(params) {
	""" + NAME_MARK + """
	const { client, name } = params;
	const key = `${cacheKey(client.baseUrl, client.token)}::channel::${normalizeLowercaseStringOrEmpty(name)}`;
	const cached = channelByNameCache.get(key);
	if (cached) return cached;
	const me = await fetchMattermostMe(client);
	const teams = await fetchMattermostUserTeams(client, me.id);
	const slash = name.indexOf("/");
	if (slash > 0) {
		const teamPart = name.slice(0, slash).trim();
		const channelName = name.slice(slash + 1).trim();
		const team = teams.find((t) => t.id === teamPart || normalizeLowercaseStringOrEmpty(t.name) === normalizeLowercaseStringOrEmpty(teamPart));
		if (!team || !channelName) throw new Error(`Mattermost team "${teamPart}" not found among the teams the bot belongs to (${teams.map((t) => t.name).join(", ")})`);
		try {
			const channel = await fetchMattermostChannelByName(client, team.id, channelName);
			if (channel?.id) {
				cacheOutboundEntry(channelByNameCache, key, channel.id, MATTERMOST_TARGET_CACHE_MAX_ENTRIES);
				return channel.id;
			}
		} catch (error) {
			if (parseMattermostApiStatus(error) !== 404) throw error;
		}
		throw new Error(`Mattermost channel "#${channelName}" not found in team ${team.name}`);
	}
	const hits = [];
	for (const team of teams) try {
		const channel = await fetchMattermostChannelByName(client, team.id, name);
		if (channel?.id) hits.push({ id: channel.id, team: team.name });
	} catch (error) {
		if (parseMattermostApiStatus(error) !== 404) throw error;
	}
	if (hits.length === 1) {
		cacheOutboundEntry(channelByNameCache, key, hits[0].id, MATTERMOST_TARGET_CACHE_MAX_ENTRIES);
		return hits[0].id;
	}
	if (hits.length > 1) throw new Error(`Mattermost channel "#${name}" exists in ${hits.length} teams (${hits.map((h) => h.team).join(", ")}); name the team: <team>/${name}, or <group_space>/${name} for the team of this conversation`);
	throw new Error(`Mattermost channel "#${name}" not found in any team the bot belongs to`);
}"""


def main() -> None:
    args = parse_args("team-qualified Mattermost channel targets")
    if not os.path.isdir(os.path.join(args.dist, "extensions", "mattermost")):
        print("  extensions/mattermost is not in this dist; skipped")
        return
    path = find_one(args.dist, "extensions/mattermost/dist/.setup/channel.runtime-*.js", "async function listMattermostDirectoryGroups")
    replace_once(path, OLD, NEW, MARK, args.mode)
    slash = find_one(args.dist, "extensions/mattermost/dist/.setup/send-*.js", "async function resolveChannelIdByName")
    replace_once(slash, NAME_OLD, NAME_NEW, NAME_MARK, args.mode)


if __name__ == "__main__":
    main()
