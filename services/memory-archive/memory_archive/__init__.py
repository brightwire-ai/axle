"""Axle memory archive (MemPalace plan unit MP19).

Read-only exporters that turn chat history into redacted Pi-format convo JSONL
on a staging prefix. The hub-chat source reads Mattermost's Postgres database
directly, never its REST API (which hides posts before the Entry cap cutoff).
"""
