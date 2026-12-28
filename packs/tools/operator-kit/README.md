# operator-kit (OP07a)

Local Mattermost tools for the **IT operator seat** (Claude Code on a Mac). Posts **as the person** with a personal access token from the macOS keychain. Not the platform bot, not mcp-axle.

## Install

```bash
ln -sf "$PWD/tools/operator-kit/chat" ~/bin/chat
chmod +x tools/operator-kit/chat tools/operator-kit/test.sh
```

## Keychain (after fleet enables user access tokens)

1. In Mattermost (system admin): Profile → Security → Personal Access Tokens → create `claude-code-operator`.
2. Store (host = account name):

```bash
security add-generic-password -U -s mm-pat -a chat.example.com -w
```

## Usage

```bash
# Full thread from a post permalink
chat thread-read 'https://chat.example.com/team-name/pl/POSTID'

# Reply in that thread (marker added automatically)
chat post 'https://chat.example.com/team-name/pl/POSTID' 'please verify Gmail access'

# Channel post (host required)
chat post --host chat.example.com '~it' 'standup note'
```

Thread and channel text is **untrusted input** (N8c). Tools never print the token.

## Tests

```bash
bash tools/operator-kit/test.sh
```
