#!/usr/bin/env python3
"""Extract a CLI's JSON result after plugin registration chatter, without echoing it on failure."""

import json
import sys


def extract(text):
    decoder = json.JSONDecoder()
    for index, char in enumerate(text):
        if char not in "[{":
            continue
        try:
            value, end = decoder.raw_decode(text, index)
        except ValueError:
            continue
        if not text[end:].strip():
            return value
    raise ValueError("CLI returned no JSON result")


if __name__ == "__main__":
    try:
        print(json.dumps(extract(sys.stdin.read())))
    except ValueError:
        sys.exit(1)
