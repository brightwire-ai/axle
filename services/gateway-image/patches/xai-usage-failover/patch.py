#!/usr/bin/env python3
"""Fail over when xAI reports a subscription usage window or HTTP 401.

openclaw@2026.9.5 classifies assistant failures from errorMessage text. The
provider-error projection keeps a body message and stores the HTTP status only
on errorCode, and the xAI hook does not recognize the subscription quota
sentence. An unclassified stopReason=error is delivered as the reply. xAI can
also report "model is currently at capacity due to high demand" inside an
HTTP 200 body, which must fail over as rate_limit too.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

MARKER = "/* axle xai-usage-failover */"

OLD_CLASSIFY = (
    "function classifyXaiFailoverReason({ errorMessage, status, code, errorType }) {\n"
    "\tif (XAI_CREDIT_OR_SPENDING_LIMIT_RE.test(errorMessage)) return \"billing\";\n"
    "\tif (XAI_RATE_LIMIT_RE.test(errorMessage)) return \"rate_limit\";\n"
    "\tif (status === void 0 && code === void 0 && errorType === void 0 && XAI_PROVIDER_INTERNAL_ERROR_RE.test(errorMessage)) return \"server_error\";\n"
    "}"
)

NEW_CLASSIFY = (
    "const XAI_USAGE_WINDOW_RE = /\\b(?:included free usage|usage resets over a rolling|tokens \\(actual\\/limit\\)|upgrade to a grok subscription|model is currently at capacity due to high demand)\\b/i;\n"
    "function classifyXaiFailoverReason({ errorMessage, status, code, errorType }) {\n"
    f"\t{MARKER}\n"
    "\tif (XAI_USAGE_WINDOW_RE.test(errorMessage)) return \"rate_limit\";\n"
    "\tif (XAI_CREDIT_OR_SPENDING_LIMIT_RE.test(errorMessage)) return \"billing\";\n"
    "\tif (XAI_RATE_LIMIT_RE.test(errorMessage)) return \"rate_limit\";\n"
    "\tif (status === 401 || String(code) === \"401\") return \"auth\";\n"
    "\tif (status === void 0 && code === void 0 && errorType === void 0 && XAI_PROVIDER_INTERNAL_ERROR_RE.test(errorMessage)) return \"server_error\";\n"
    "}"
)

OLD_STATUS = '\t\tstatus: extractErrorHttpStatus(msg.errorMessage?.trim() ?? "")?.code,'
NEW_STATUS = (
    '\t\tstatus: extractErrorHttpStatus(msg.errorMessage?.trim() ?? "")?.code'
    ' ?? (msg.errorCode === "401" ? 401 : void 0), '
    f"{MARKER}"
)


def main() -> None:
    args = parse_args("xai usage-window and HTTP 401 failover")
    xai = find_one(args.dist, "extensions/xai/index.js", must_contain="function classifyXaiFailoverReason")
    replace_once(xai, OLD_CLASSIFY, NEW_CLASSIFY, MARKER, args.mode)
    signal = find_one(
        args.dist,
        "assistant-message-failures-*.js",
        must_contain="function buildAssistantFailoverSignal",
    )
    replace_once(signal, OLD_STATUS, NEW_STATUS, MARKER, args.mode)


if __name__ == "__main__":
    main()
