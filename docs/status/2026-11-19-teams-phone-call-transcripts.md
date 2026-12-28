# Teams Phone call transcripts

**Not an offering.** A spoke agent cannot read a Microsoft Teams Phone call transcript or a call recording. Do not tell a customer that signing up for Teams Phone makes that true.

This note is the runbook record. It sits under docs/status because a hub persona runner may write docs/plan, docs/prd, and docs/status only, not docs/runbooks. A later human move does not mean the read works.

Meeting transcripts are a different skill and stay as they are.

## Owner

Diego — Deployment owns the customer conversation. Elena — Engineering owns the missing tools. A human merges this note.

## Preconditions

- Meeting-transcript consent on mcp-ms-teams does not cover phone calls.
- Do not add a call-content Graph permission from this note. The server permission table has no call-recording or call-transcript scope.
- A customer number needs inbound PSTN: pay-as-you-go calling, a Microsoft calling plan, Operator Connect, or Direct Routing. Teams Phone Standard alone includes no Microsoft number. This note does not copy prices. The hub fetch of the Teams Phone pricing page returned proxy 403 on 2026-11-19.
- Call recording and call transcription are a Teams calling policy, separate from meeting transcription. This note does not copy Microsoft cmdlets. The hub fetch of learn.microsoft.com returned the same proxy 403.
- Recording a customer call needs a notice that fits the caller's jurisdiction. This note is not legal advice.

## What a reader does

1. If a customer asks for phone-call transcripts or recordings in the spoke, say the offering is not on.
2. If they ask what was said in a scheduled Teams meeting, use teams-meeting-transcripts. Do not point that skill at a phone call.
3. Do not grant the meeting application access policy to the whole tenant to cover calls. That policy is for organizers of scheduled meetings. Granting it globally can read every scheduled meeting, including private one-to-one meetings.
4. Do not store a pasted transcript in the spoke to get around the missing tool.

## Why phone calls are not meeting transcripts

teams-meeting-transcripts starts from a calendar event, reads the join URL, then calls teams_find_online_meeting, teams_list_transcripts, and teams_get_transcript. The Graph path is the organizer onlineMeetings transcripts route. A phone call has no organizer join URL.

teams_get_transcript returns WebVTT for that online meeting. The Teams server does not download recording content. There is no tool that lists a PSTN call, reads a call transcript, or fetches a call recording.

A later change is a new skill, not an edit that tells the meeting skill to try a phone number. Tool names and permissions belong in that change.

## Verification

On a Microsoft spoke that already has meeting transcripts, ask for the transcript of a phone call that was not a Teams meeting. Pass: the agent says call transcripts are not available and does not quote a meeting. Fail: it claims it read the call. Spoke check is a human in that tenant.

## Rollback

Nothing on the spoke changes when this note lands. If a customer was told the offering is live, correct that in the same thread. Do not revoke meeting-transcript consent.

## Sources

- brightwire-ai/axle:services/mcp/ms-teams/README.md
- your-org/packs-repo:spoke-base/skills/teams-meeting-transcripts/SKILL.md
- your-org/fleet-repo:hub/values.yaml
