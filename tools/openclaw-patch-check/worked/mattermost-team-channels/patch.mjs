#!/usr/bin/env node
// mattermost-team-channels, re-expressed by top-level name for
// @openclaw/mattermost 2026.11.34 and the 2026.12 builds.
//
// Same behavior as services/gateway-image/patches/mattermost-team-channels/patch.py
// (see its README.md): directory entries are named <team-name>/<channel-name>
// and also match <team-id>/<channel-name>, and a channel:<name> target takes
// the same team forms and refuses a bare name that exists in several teams.
//
// This plugin package is still published formatted. The pin's script fails on
// it because upstream changed the code, not because of minification:
//   - listMattermostDirectoryGroups now compares NFC-normalized text;
//   - resolveChannelIdByName no longer exists: its body is inlined into
//     sendMessageMattermost.
// Forms shown:
//   replace        listMattermostDirectoryGroups is replaced whole, guarded by
//                  the fingerprint of the upstream text it was ported from.
//   import         fetchMattermostUserTeams is imported into the runtime chunk
//                  under whatever alias the client chunk exports it.
//   scoped anchor  the inlined channel-name block inside sendMessageMattermost
//                  becomes a call to a named function this patch adds back.
//
//   node patch.mjs --dist <openclaw dist> [--root <package root>] --mode apply|check
import path from 'node:path';

import { commitAll, findModule, main } from '../lib/named-patch.mjs';

const MARK = '/* axle mattermost-team-channels */';
const NAME_MARK = '/* axle mattermost-team-channels: by-name */';
const SETUP = 'extensions/mattermost/dist/.setup';

// Upstream text this port was made from (2026.11.34, 2026.12.17, 2026.12.20).
const LIST_REVIEWED = ['546827b078a1edd0'];

const LIST_NEW = `async function listMattermostDirectoryGroups(params) {
	const clients = buildClients(params);
	if (!clients.length) return [];
	const q = normalizeLowercaseStringOrEmpty(params.query).normalize("NFC");
	const seenIds = /* @__PURE__ */ new Set();
	const entries = [];
	for (const client of clients) try {
		const me = await fetchMattermostMe(client);
		const channels = await client.request(\`/users/\${me.id}/channels?per_page=200\`);
		${MARK}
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
			const qualified = teamName && ch.name ? \`\${teamName}/\${ch.name}\` : void 0;
			const qualifiedById = ch.team_id && ch.name ? \`\${ch.team_id}/\${ch.name}\` : void 0;
			if (q) {
				const name = normalizeLowercaseStringOrEmpty(ch.name).normalize("NFC");
				const display = normalizeLowercaseStringOrEmpty(ch.display_name).normalize("NFC");
				const byTeam = normalizeLowercaseStringOrEmpty(qualified).normalize("NFC");
				const byTeamId = normalizeLowercaseStringOrEmpty(qualifiedById).normalize("NFC");
				if (!name.includes(q) && !display.includes(q) && !(byTeam && byTeam.includes(q)) && !(byTeamId && byTeamId === q)) continue;
			}
			seenIds.add(ch.id);
			entries.push({
				kind: resolveMattermostTrustedChatKind({ channelType: ch.type }) === "group" ? "group" : "channel",
				id: \`channel:\${ch.id}\`,
				name: qualified ?? ch.name ?? void 0,
				handle: ch.display_name ? (qualifiedById ? \`\${ch.display_name} \${qualifiedById}\` : ch.display_name) : qualifiedById
			});
		}
	} catch (err) {
		console.debug?.("[mattermost-directory] listGroups: skipping account:", err?.message);
		continue;
	}
	return params.limit && params.limit > 0 ? entries.slice(0, params.limit) : entries;
}`;

// The block upstream inlined into sendMessageMattermost. Written as upstream
// formats it; the anchor matcher ignores whitespace.
const INLINE_OLD = `if (target.kind === "channel-name") {
	const name = target.name;
	const key = \`\${cacheKey(client.baseUrl, client.token)}::channel::\${normalizeLowercaseStringOrEmpty(name)}\`;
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
	throw new Error(\`Mattermost channel "#\${name}" not found in any team the bot belongs to\`);
}`;

const INLINE_NEW = `if (target.kind === "channel-name") return await resolveChannelIdByName({
				client,
				name: target.name
			});`;

const NAME_NEW = `async function resolveChannelIdByName(params) {
	${NAME_MARK}
	const { client, name } = params;
	const key = \`\${cacheKey(client.baseUrl, client.token)}::channel::\${normalizeLowercaseStringOrEmpty(name)}\`;
	const cached = channelByNameCache.get(key);
	if (cached) return cached;
	const me = await fetchMattermostMe(client);
	const teams = await fetchMattermostUserTeams(client, me.id);
	const slash = name.indexOf("/");
	if (slash > 0) {
		const teamPart = name.slice(0, slash).trim();
		const channelName = name.slice(slash + 1).trim();
		const team = teams.find((t) => t.id === teamPart || normalizeLowercaseStringOrEmpty(t.name) === normalizeLowercaseStringOrEmpty(teamPart));
		if (!team || !channelName) throw new Error(\`Mattermost team "\${teamPart}" not found among the teams the bot belongs to (\${teams.map((t) => t.name).join(", ")})\`);
		try {
			const channel = await fetchMattermostChannelByName(client, team.id, channelName);
			if (channel?.id) {
				cacheOutboundEntry(channelByNameCache, key, channel.id, MATTERMOST_TARGET_CACHE_MAX_ENTRIES);
				return channel.id;
			}
		} catch (error) {
			if (parseMattermostApiStatus(error) !== 404) throw error;
		}
		throw new Error(\`Mattermost channel "#\${channelName}" not found in team \${team.name}\`);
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
	if (hits.length > 1) throw new Error(\`Mattermost channel "#\${name}" exists in \${hits.length} teams (\${hits.map((h) => h.team).join(", ")}); name the team: <team>/\${name}, or <group_space>/\${name} for the team of this conversation\`);
	throw new Error(\`Mattermost channel "#\${name}" not found in any team the bot belongs to\`);
}`;

await main('team-qualified Mattermost channel targets (name-scoped)', ({ dist, mode }) => {
  const runtime = findModule(dist, {
    dir: SETUP,
    declares: 'listMattermostDirectoryGroups',
    fileRe: /^channel\.runtime-/,
    marker: MARK,
  });
  runtime.expectFingerprint('listMattermostDirectoryGroups', LIST_REVIEWED);
  runtime.replaceFunction('listMattermostDirectoryGroups', LIST_NEW);
  // The runtime chunk does not import fetchMattermostUserTeams. Without this
  // import the lookup throws ReferenceError inside the try and team names are
  // never used.
  const client = findModule(dist, {
    dir: SETUP,
    declares: 'fetchMattermostUserTeams',
    marker: MARK,
  });
  const alias = client.exportAlias('fetchMattermostUserTeams');
  const binding =
    alias === 'fetchMattermostUserTeams' ? alias : `${alias} as fetchMattermostUserTeams`;
  runtime.addImport(`import { ${binding} } from "./${path.basename(client.file)}"; ${MARK}`);

  const send = findModule(dist, {
    dir: SETUP,
    declares: 'sendMessageMattermost',
    marker: NAME_MARK,
  });
  send.replaceInFunction('sendMessageMattermost', INLINE_OLD, INLINE_NEW);
  send.insertAfterFunction('sendMessageMattermost', NAME_NEW);

  commitAll([runtime, send], mode);
});
