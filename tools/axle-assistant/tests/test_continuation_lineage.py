"""Tests for the pure continuation lineage module (issue #2656)."""

from __future__ import annotations

import copy
import hashlib
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import codex_sessions  # noqa: E402
import continuation_lineage as cl  # noqa: E402

BINDING = "binding-1"
MARKER = cl.CONTINUE_MARKER


def _u(text: str) -> str:
    return cl.input_history_hash(text)


def _a(text: str) -> str:
    return cl.assistant_history_hash(text)


def _turn(
    reply_id: str,
    text: str,
    history: list[str],
    *,
    binding: str = BINDING,
    truncated: bool = False,
) -> dict:
    return {
        "bindingKey": binding,
        "replyId": reply_id,
        "text": text,
        "historyHashes": list(history),
        "conversationTruncated": truncated,
    }


def _hop(root: str, hop: int, history: list[str], **kwargs) -> dict:
    return _turn(f"{root}:cont:{hop}", cl.HOP_TEXT, history, **kwargs)


def _input_hash(text: str) -> str:
    """The 24-hex ``inputHash`` that codex_sessions stores for a user text."""
    return hashlib.sha256(f"user\0{text}".encode()).hexdigest()[:24]


def _linear(state: cl.LineageState, turn: dict, prev_text: str) -> bool:
    """Run ``codex_sessions.is_linear_continuation`` on an equivalent record."""
    record = {
        "status": "active",
        "bindingKey": state.binding_key,
        "lastInputHash": _input_hash(prev_text),
        "lastHistoryHashes": list(state.prior_history),
    }
    ctx = {
        "bindingKey": turn["bindingKey"],
        "historyHashes": list(turn["historyHashes"]),
    }
    if "conversationTruncated" in turn:
        ctx["conversationTruncated"] = turn["conversationTruncated"]
    return codex_sessions.is_linear_continuation(record, ctx)


class HashTests(unittest.TestCase):
    def test_input_history_hash_matches_control_api_shape(self):
        digest = hashlib.sha256(b"user\0hello").hexdigest()
        self.assertEqual(cl.input_history_hash("hello"), f"u:{digest[:16]}")

    def test_assistant_history_hash(self):
        digest = hashlib.sha256(b"assistant\0hi").hexdigest()
        self.assertEqual(cl.assistant_history_hash("hi"), f"a:{digest[:16]}")

    def test_start_lineage_stores_unprefixed_digest(self):
        state = cl.start_lineage(BINDING, "r1", "hello", [_u("x"), _a("y")])
        self.assertEqual(state.last_user_hash, _input_hash("hello")[:16])
        self.assertEqual(state.prior_history, (_u("x"), _a("y")))
        self.assertEqual(state.root_reply_id, "r1")
        self.assertEqual(state.hop_count, 0)
        self.assertEqual(state.checkpoints, ())


class HopReplyIdTests(unittest.TestCase):
    def test_parse_hop_reply_id(self):
        self.assertEqual(cl.parse_hop_reply_id("r1:cont:1"), ("r1", 1))
        self.assertEqual(cl.parse_hop_reply_id("r1:cont:12"), ("r1", 12))

    def test_parse_hop_reply_id_rejects_non_hops(self):
        for reply_id in ("r1", "r1:cont:0", "r1:cont:x", ":cont:1", "r1:cont:1\n"):
            with self.subTest(reply_id=reply_id):
                self.assertIsNone(cl.parse_hop_reply_id(reply_id))
        self.assertIsNone(cl.parse_hop_reply_id(None))

    def test_is_hop_turn(self):
        self.assertTrue(cl.is_hop_turn("r1:cont:1", cl.HOP_TEXT))
        self.assertFalse(cl.is_hop_turn("r1", cl.HOP_TEXT))
        self.assertFalse(cl.is_hop_turn("r1:cont:1", "something else"))


class PlainSequenceTests(unittest.TestCase):
    """No hops: decisions match ``codex_sessions.is_linear_continuation``."""

    def setUp(self):
        self.first = _turn("r1", "first", [])
        started = cl.classify_lineage(None, self.first)
        self.assertEqual(started["decision"], "started")
        self.state = started["next_state"]

    def _assert_parity(self, turn: dict, expected: str):
        result = cl.classify_lineage(self.state, turn)
        self.assertEqual(result["decision"], expected)
        self.assertEqual(
            result["decision"] == "resumed", _linear(self.state, turn, "first")
        )
        return result

    def test_next_admin_message_resumes(self):
        turn = _turn("r2", "second", [_u("first"), _a("reply one")])
        result = self._assert_parity(turn, "resumed")
        state = result["next_state"]
        self.assertEqual(state.root_reply_id, "r2")
        self.assertEqual(state.hop_count, 0)
        self.assertEqual(state.prior_history, (_u("first"), _a("reply one")))

        third = _turn(
            "r3",
            "third",
            [_u("first"), _a("reply one"), _u("second"), _a("reply two")],
        )
        self.assertEqual(cl.classify_lineage(state, third)["decision"], "resumed")
        self.assertTrue(_linear(state, third, "second"))

    def test_divergent_history_forks(self):
        cases = {
            "edited": [_u("first edited"), _a("reply one")],
            "empty": [],
            "no-assistant-reply": [_u("other"), _u("first")],
            "extra-prefix": [_u("zero"), _a("r0"), _u("first"), _a("reply one")],
            "not-at-tail": [_u("first"), _a("reply one"), _u("x"), _a("y")],
        }
        for name, history in cases.items():
            with self.subTest(name=name):
                result = self._assert_parity(_turn("r2", "second", history), "forked")
                self.assertIs(result["next_state"], self.state)

    def test_parity_with_prior_history(self):
        prior = [_u("p1"), _a("p2"), _u("p3"), _a("p4")]
        state = cl.start_lineage(BINDING, "r5", "fifth", prior)
        tail = [_u("fifth"), _a("reply five")]
        cases = [
            (prior + tail, False, "resumed"),
            (prior[2:] + tail, False, "resumed"),
            (prior[:2] + tail, False, "forked"),
            ([_u("p0"), _a("p0")] + prior + tail, False, "forked"),
            (tail, True, "resumed"),
            (tail, False, "forked"),
        ]
        for history, truncated, expected in cases:
            with self.subTest(history=history, truncated=truncated):
                turn = _turn("r6", "sixth", history, truncated=truncated)
                result = cl.classify_lineage(state, turn)
                self.assertEqual(result["decision"], expected)
                self.assertEqual(expected == "resumed", _linear(state, turn, "fifth"))

    def test_typed_hop_text_with_ordinary_reply_id_is_not_a_hop(self):
        turn = _turn("r2", cl.HOP_TEXT, [_u("first"), _a("reply one")])
        result = self._assert_parity(turn, "resumed")
        self.assertEqual(result["next_state"].hop_count, 0)
        self.assertEqual(result["next_state"].root_reply_id, "r2")


class HopSequenceTests(unittest.TestCase):
    def setUp(self):
        self.prior = [_u("earlier"), _a("earlier reply")]
        self.first = _turn("r1", "do the work", self.prior)
        self.state0 = cl.classify_lineage(None, self.first)["next_state"]
        self.hop_history = [*self.prior, _u("do the work"), _a("checkpoint 1")]
        self.state1 = cl.classify_lineage(self.state0, _hop("r1", 1, self.hop_history))[
            "next_state"
        ]

    def test_reported_defect_sequence_never_forks(self):
        decisions = ["started"]
        state = self.state0

        hop1 = cl.classify_lineage(state, _hop("r1", 1, self.hop_history))
        decisions.append(hop1["decision"])
        state = hop1["next_state"]
        self.assertEqual(state.hop_count, 1)

        hop2_history = [*self.prior, _u("do the work"), _a("checkpoint 2")]
        hop2 = cl.classify_lineage(state, _hop("r1", 2, hop2_history))
        decisions.append(hop2["decision"])
        state = hop2["next_state"]
        self.assertEqual(state.hop_count, 2)
        self.assertEqual(state.root_reply_id, "r1")
        self.assertEqual(state.last_user_hash, self.state0.last_user_hash)
        self.assertEqual(state.prior_history, self.state0.prior_history)

        saved = [*self.prior, _u("do the work"), _a("final combined reply")]
        after = cl.classify_lineage(state, _turn("r2", "next message", saved))
        decisions.append(after["decision"])
        self.assertEqual(
            decisions, ["started", "hop-continued", "hop-continued", "resumed"]
        )
        self.assertNotIn("forked", decisions)

        new_state = after["next_state"]
        self.assertEqual(new_state.hop_count, 0)
        self.assertEqual(new_state.root_reply_id, "r2")
        self.assertEqual(new_state.last_user_hash, _u("next message")[2:])
        self.assertEqual(new_state.prior_history, tuple(saved))
        self.assertEqual(new_state.checkpoints, ())

    def test_admin_message_after_hops_with_saved_hop_inputs_resumes(self):
        saved = [
            *self.prior,
            _u("do the work"),
            _a("checkpoint 1"),
            _u(cl.HOP_TEXT),
            _a("final"),
        ]
        result = cl.classify_lineage(self.state1, _turn("r2", "next", saved))
        self.assertEqual(result["decision"], "resumed")

    def test_hop_with_wrong_root_reply_id_forks(self):
        result = cl.classify_lineage(self.state0, _hop("other", 1, self.hop_history))
        self.assertEqual(result["decision"], "forked")
        self.assertEqual(result["reason"], "hop-root-mismatch")
        self.assertIs(result["next_state"], self.state0)

    def test_hop_with_skipped_or_repeated_number_forks(self):
        skipped = cl.classify_lineage(self.state0, _hop("r1", 2, self.hop_history))
        self.assertEqual(skipped["decision"], "forked")
        self.assertEqual(skipped["reason"], "hop-out-of-sequence")
        self.assertIs(skipped["next_state"], self.state0)

        repeated = cl.classify_lineage(self.state1, _hop("r1", 1, self.hop_history))
        self.assertEqual(repeated["decision"], "forked")
        self.assertIs(repeated["next_state"], self.state1)

    def test_hop_with_different_binding_is_rejected(self):
        turn = _hop("r1", 1, self.hop_history, binding="binding-2")
        result = cl.classify_lineage(self.state0, turn)
        self.assertEqual(result["decision"], "rejected")
        self.assertEqual(result["reason"], "binding-mismatch")
        self.assertIs(result["next_state"], self.state0)

    def test_admin_message_with_different_binding_is_rejected(self):
        saved = [*self.prior, _u("do the work"), _a("final")]
        turn = _turn("r2", "next", saved, binding="binding-2")
        result = cl.classify_lineage(self.state1, turn)
        self.assertEqual(result["decision"], "rejected")
        self.assertEqual(result["reason"], "binding-mismatch")

    def test_hop_history_must_hold_chain_message_then_assistant_entry(self):
        cases = {
            "missing-user-entry": [*self.prior, _u("something else"), _a("cp")],
            "no-assistant-after": [*self.prior, _u("do the work")],
            "assistant-only-before": [_a("cp"), _u("do the work")],
            "empty": [],
        }
        for name, history in cases.items():
            with self.subTest(name=name):
                result = cl.classify_lineage(self.state0, _hop("r1", 1, history))
                self.assertEqual(result["decision"], "forked")
                self.assertEqual(result["reason"], "hop-history-mismatch")
                self.assertIs(result["next_state"], self.state0)

    def test_hop_after_repeated_message_without_reply_forks(self):
        prior = [_u("status"), _a("ok")]
        state = cl.start_lineage(BINDING, "r1", "status", prior)
        result = cl.classify_lineage(state, _hop("r1", 1, [*prior, _u("status")]))
        self.assertEqual(result["decision"], "forked")
        self.assertEqual(result["reason"], "hop-history-mismatch")
        self.assertIs(result["next_state"], state)

        replied = _hop("r1", 1, [*prior, _u("status"), _a("cp1")])
        self.assertEqual(
            cl.classify_lineage(state, replied)["decision"], "hop-continued"
        )

    def test_hop_with_divergent_tail_forks(self):
        history = [*self.hop_history, _u("unrelated"), _a("other")]
        for state, hop in ((self.state0, 1), (self.state1, 2)):
            with self.subTest(hop=hop):
                result = cl.classify_lineage(state, _hop("r1", hop, history))
                self.assertEqual(result["decision"], "forked")
                self.assertEqual(result["reason"], "hop-history-mismatch")
                self.assertIs(result["next_state"], state)

    def test_hop_with_prefix_that_diverges_from_prior_history_forks(self):
        tail = [_u("do the work"), _a("checkpoint 1")]
        cases = {
            "edited-prior-message": [_u("earlier edited"), _a("earlier reply"), *tail],
            "longer-prefix": [_u("zero"), _a("zero reply"), *self.prior, *tail],
            "empty-prefix-not-truncated": tail,
        }
        for name, history in cases.items():
            with self.subTest(name=name):
                result = cl.classify_lineage(self.state0, _hop("r1", 1, history))
                self.assertEqual(result["decision"], "forked")
                self.assertEqual(result["reason"], "hop-history-mismatch")
                self.assertIs(result["next_state"], self.state0)

    def test_hop_prefix_follows_the_prefix_rule(self):
        tail = [_u("do the work"), _a("checkpoint 1")]
        partial = _hop("r1", 1, [self.prior[-1], *tail])
        self.assertEqual(
            cl.classify_lineage(self.state0, partial)["decision"], "hop-continued"
        )
        truncated = _hop("r1", 1, tail, truncated=True)
        self.assertEqual(
            cl.classify_lineage(self.state0, truncated)["decision"], "hop-continued"
        )

    def test_hop_with_saved_hop_inputs_continues(self):
        history = [*self.hop_history, _u(cl.HOP_TEXT), _a("checkpoint 2")]
        result = cl.classify_lineage(self.state1, _hop("r1", 2, history))
        self.assertEqual(result["decision"], "hop-continued")
        self.assertEqual(result["next_state"].hop_count, 2)

    def test_admin_message_equal_to_hop_text_with_saved_hop_inputs(self):
        state = cl.start_lineage(BINDING, "r1", cl.HOP_TEXT, self.prior)
        chain = [*self.prior, _u(cl.HOP_TEXT), _a("cp1")]
        hop1 = cl.classify_lineage(state, _hop("r1", 1, chain))
        self.assertEqual(hop1["decision"], "hop-continued")
        state = hop1["next_state"]

        saved = [*chain, _u(cl.HOP_TEXT), _a("cp2")]
        hop2 = cl.classify_lineage(state, _hop("r1", 2, saved))
        self.assertEqual(hop2["decision"], "hop-continued")
        state = hop2["next_state"]

        after = cl.classify_lineage(state, _turn("r2", "next", [*saved, _a("final")]))
        self.assertEqual(after["decision"], "resumed")

        unseen = [*saved, _u("unseen"), _a("unseen reply")]
        forked = cl.classify_lineage(state, _turn("r2", "next", unseen))
        self.assertEqual(forked["decision"], "forked")
        edited = [_u("earlier edited"), *saved[1:]]
        forked = cl.classify_lineage(state, _turn("r2", "next", edited))
        self.assertEqual(forked["decision"], "forked")

    def test_admin_edits_earlier_message_after_hops_forks(self):
        cases = {
            "edited-chain-message": [*self.prior, _u("do other work"), _a("final")],
            "edited-prior-message": [
                _u("earlier edited"),
                _a("earlier reply"),
                _u("do the work"),
                _a("final"),
            ],
            "longer-prefix": [
                _u("zero"),
                _a("zero reply"),
                *self.prior,
                _u("do the work"),
                _a("final"),
            ],
            "no-assistant-reply": [*self.prior, _u("do the work")],
            "unseen-admin-message": [
                *self.prior,
                _u("do the work"),
                _a("final"),
                _u("unseen"),
                _a("unseen reply"),
            ],
        }
        for name, history in cases.items():
            with self.subTest(name=name):
                result = cl.classify_lineage(self.state1, _turn("r2", "next", history))
                self.assertEqual(result["decision"], "forked")
                self.assertIs(result["next_state"], self.state1)

    def test_truncated_conversation_with_empty_prefix(self):
        history = [_u("do the work"), _a("final")]
        truncated = _turn("r2", "next", history, truncated=True)
        self.assertEqual(
            cl.classify_lineage(self.state1, truncated)["decision"], "resumed"
        )
        untruncated = _turn("r2", "next", history, truncated=False)
        self.assertEqual(
            cl.classify_lineage(self.state1, untruncated)["decision"], "forked"
        )

    def test_partial_prefix_after_hops_matches_suffix_of_prior_history(self):
        history = [self.prior[-1], _u("do the work"), _a("final")]
        result = cl.classify_lineage(self.state1, _turn("r2", "next", history))
        self.assertEqual(result["decision"], "resumed")

    def test_empty_prior_history_requires_empty_prefix_after_hops(self):
        state = cl.start_lineage(BINDING, "r1", "work", [])
        state = cl.classify_lineage(state, _hop("r1", 1, [_u("work"), _a("cp")]))[
            "next_state"
        ]
        ok = _turn("r2", "next", [_u("work"), _a("final")])
        self.assertEqual(cl.classify_lineage(state, ok)["decision"], "resumed")
        extra = _turn("r2", "next", [_u("x"), _a("y"), _u("work"), _a("final")])
        self.assertEqual(cl.classify_lineage(state, extra)["decision"], "forked")

    def test_malformed_hop_tails_fork(self):
        missing_reply = [*self.prior, _u("do the work"), _u(cl.HOP_TEXT), _a("reply")]
        unanswered_hop = [
            *self.prior,
            _u("do the work"),
            _a("checkpoint 1"),
            _u(cl.HOP_TEXT),
        ]
        for name, history in (
            ("missing-reply-before-hop", missing_reply),
            ("unanswered-trailing-hop", unanswered_hop),
        ):
            with self.subTest(name=name):
                hop1 = cl.classify_lineage(self.state0, _hop("r1", 1, history))
                self.assertEqual(hop1["decision"], "forked")
                self.assertEqual(hop1["reason"], "hop-history-mismatch")
                self.assertIs(hop1["next_state"], self.state0)

                hop2 = cl.classify_lineage(self.state1, _hop("r1", 2, history))
                self.assertEqual(hop2["decision"], "forked")
                self.assertEqual(hop2["reason"], "hop-history-mismatch")
                self.assertIs(hop2["next_state"], self.state1)

                after = cl.classify_lineage(self.state1, _turn("r2", "next", history))
                self.assertEqual(after["decision"], "forked")
                self.assertEqual(after["reason"], "history-diverged")
                self.assertIs(after["next_state"], self.state1)

        hop2_history = [
            *self.prior,
            _u("do the work"),
            _a("checkpoint 1"),
            _u(cl.HOP_TEXT),
            _a("checkpoint 2"),
        ]
        state2 = cl.classify_lineage(self.state1, _hop("r1", 2, hop2_history))[
            "next_state"
        ]
        consecutive_hops = [
            *self.prior,
            _u("do the work"),
            _a("checkpoint 1"),
            _u(cl.HOP_TEXT),
            _u(cl.HOP_TEXT),
            _a("checkpoint 2"),
        ]
        with self.subTest(name="consecutive-hop-inputs"):
            hop3 = cl.classify_lineage(state2, _hop("r1", 3, consecutive_hops))
            self.assertEqual(hop3["decision"], "forked")
            self.assertEqual(hop3["reason"], "hop-history-mismatch")
            self.assertIs(hop3["next_state"], state2)

            after = cl.classify_lineage(state2, _turn("r2", "next", consecutive_hops))
            self.assertEqual(after["decision"], "forked")
            self.assertEqual(after["reason"], "history-diverged")
            self.assertIs(after["next_state"], state2)

        two_saved_hops = [*hop2_history, _u(cl.HOP_TEXT), _a("checkpoint 3")]
        with self.subTest(name="saved-hops-exceed-hop-count"):
            hop1_extra = cl.classify_lineage(self.state0, _hop("r1", 1, hop2_history))
            self.assertEqual(hop1_extra["decision"], "forked")
            self.assertEqual(hop1_extra["reason"], "hop-history-mismatch")
            self.assertIs(hop1_extra["next_state"], self.state0)

            hop2_extra = cl.classify_lineage(self.state1, _hop("r1", 2, two_saved_hops))
            self.assertEqual(hop2_extra["decision"], "forked")
            self.assertEqual(hop2_extra["reason"], "hop-history-mismatch")
            self.assertIs(hop2_extra["next_state"], self.state1)

            hop3_ok = cl.classify_lineage(state2, _hop("r1", 3, two_saved_hops))
            self.assertEqual(hop3_ok["decision"], "hop-continued")
            after_ok = cl.classify_lineage(state2, _turn("r2", "next", two_saved_hops))
            self.assertEqual(after_ok["decision"], "resumed")

        hop_prior = [_u(cl.HOP_TEXT), _a("r0")]
        hop_state0 = cl.start_lineage(BINDING, "r1", cl.HOP_TEXT, hop_prior)
        with self.subTest(name="repeated-hop-text-admin-message-without-reply"):
            unreplied = [*hop_prior, _u(cl.HOP_TEXT)]
            hop1 = cl.classify_lineage(hop_state0, _hop("r1", 1, unreplied))
            self.assertEqual(hop1["decision"], "forked")
            self.assertEqual(hop1["reason"], "hop-history-mismatch")
            self.assertIs(hop1["next_state"], hop_state0)

            hop_state1 = cl.classify_lineage(
                hop_state0, _hop("r1", 1, [*hop_prior, _u(cl.HOP_TEXT), _a("cp1")])
            )["next_state"]
            for bad in (
                [*hop_prior, _u(cl.HOP_TEXT), _u(cl.HOP_TEXT), _a("cp2")],
                [*hop_prior, _u(cl.HOP_TEXT), _a("cp1"), _u(cl.HOP_TEXT)],
            ):
                hop2 = cl.classify_lineage(hop_state1, _hop("r1", 2, bad))
                self.assertEqual(hop2["decision"], "forked")
                self.assertEqual(hop2["reason"], "hop-history-mismatch")
                self.assertIs(hop2["next_state"], hop_state1)

                after = cl.classify_lineage(hop_state1, _turn("r2", "next", bad))
                self.assertEqual(after["decision"], "forked")
                self.assertEqual(after["reason"], "history-diverged")
                self.assertIs(after["next_state"], hop_state1)

    def test_orphan_hop_with_no_state_is_rejected(self):
        hop1 = cl.classify_lineage(None, _hop("r1", 1, self.hop_history))
        self.assertEqual(hop1["decision"], "rejected")
        self.assertEqual(hop1["reason"], "orphan-hop")
        self.assertIsNone(hop1["next_state"])

        hop2_history = [*self.prior, _u("do the work"), _a("checkpoint 2")]
        hop2 = cl.classify_lineage(hop1["next_state"], _hop("r1", 2, hop2_history))
        self.assertEqual(hop2["decision"], "rejected")
        self.assertEqual(hop2["reason"], "orphan-hop")
        self.assertIsNone(hop2["next_state"])

        saved = [*self.prior, _u("do the work"), _a("final")]
        started = cl.classify_lineage(
            hop2["next_state"], _turn("r2", "next message", saved)
        )
        self.assertEqual(started["decision"], "started")
        self.assertEqual(started["reason"], "no-lineage")
        self.assertEqual(started["next_state"].root_reply_id, "r2")
        self.assertEqual(started["next_state"].hop_count, 0)

        next_hop = cl.classify_lineage(
            started["next_state"],
            _hop("r2", 1, [*saved, _u("next message"), _a("cp1")]),
        )
        self.assertEqual(next_hop["decision"], "hop-continued")
        self.assertEqual(next_hop["next_state"].hop_count, 1)

        for label, turn in (
            (
                "hop-id-ordinary-text",
                _turn("r1:cont:1", "ordinary message", self.hop_history),
            ),
            ("ordinary-id-hop-text", _turn("r1", cl.HOP_TEXT, self.hop_history)),
        ):
            with self.subTest(case=label):
                result = cl.classify_lineage(None, turn)
                self.assertEqual(result["decision"], "started")

        malformed = cl.classify_lineage(
            None, _hop("r1", 1, self.hop_history, truncated="false")
        )
        self.assertEqual(malformed["decision"], "rejected")
        self.assertEqual(malformed["reason"], "malformed-conversationTruncated")
        self.assertIsNone(malformed["next_state"])


class MalformedTurnTests(unittest.TestCase):
    def test_malformed_turns_are_rejected(self):
        state = cl.start_lineage(BINDING, "r1", "first", [])
        good = _turn("r2", "second", [_u("first"), _a("reply")])
        bad_entries = [
            "x:0123456789abcdef",
            "u:0123456789abcde",
            "u:0123456789abcdef0",
            "u:0123456789ABCDEF",
            "a:0123456789abcdef\n",
            "",
            7,
            None,
        ]
        cases: list[object] = [None, "turn", [], {}]
        for field in ("bindingKey", "replyId", "text", "historyHashes"):
            missing = dict(good)
            del missing[field]
            cases.append(missing)
            cases.append({**good, field: 5})
        cases.append({**good, "bindingKey": ""})
        cases.append({**good, "replyId": ""})
        cases.append({**good, "historyHashes": tuple(good["historyHashes"])})
        cases.extend(
            {**good, "historyHashes": [_u("first"), entry]} for entry in bad_entries
        )
        for prior in (None, state):
            for turn in cases:
                with self.subTest(prior=prior is not None, turn=turn):
                    result = cl.classify_lineage(prior, turn)
                    self.assertEqual(result["decision"], "rejected")
                    self.assertIs(result["next_state"], prior)

    def test_state_of_wrong_type_is_rejected(self):
        good = _turn("r2", "second", [_u("first"), _a("reply")])
        result = cl.classify_lineage({"binding_key": BINDING}, good)
        self.assertEqual(result["decision"], "rejected")

    def test_conversation_truncated_validation_and_default(self):
        prior = [_u("earlier"), _a("earlier reply")]
        state = cl.start_lineage(BINDING, "r1", "first", prior)
        tail = [_u("first"), _a("reply")]
        base = _turn("r2", "second", tail)
        del base["conversationTruncated"]

        omitted = cl.classify_lineage(state, base)
        self.assertEqual(omitted["decision"], "forked")
        self.assertEqual(omitted["reason"], "history-diverged")
        self.assertIs(omitted["next_state"], state)

        started = cl.classify_lineage(None, base)
        self.assertEqual(started["decision"], "started")

        explicit_false = cl.classify_lineage(
            state, {**base, "conversationTruncated": False}
        )
        self.assertEqual(explicit_false["decision"], "forked")
        self.assertEqual(explicit_false["reason"], "history-diverged")

        explicit_true = cl.classify_lineage(
            state, {**base, "conversationTruncated": True}
        )
        self.assertEqual(explicit_true["decision"], "resumed")

        bad_values = ("false", "true", 1, 0, None, [], {})
        for prior_state in (None, state):
            for bad in bad_values:
                with self.subTest(prior=prior_state is not None, truncated=bad):
                    result = cl.classify_lineage(
                        prior_state, {**base, "conversationTruncated": bad}
                    )
                    self.assertEqual(result["decision"], "rejected")
                    self.assertEqual(
                        result["reason"], "malformed-conversationTruncated"
                    )
                    self.assertIs(result["next_state"], prior_state)

        hop_state = cl.classify_lineage(
            state, _hop("r1", 1, [*prior, _u("first"), _a("cp1")])
        )["next_state"]
        for label, bad_turn in (
            ("hop", _hop("r1", 2, tail, truncated="false")),
            ("post-hop", _turn("r2", "next", tail, truncated="false")),
        ):
            with self.subTest(turn=label):
                result = cl.classify_lineage(hop_state, bad_turn)
                self.assertEqual(result["decision"], "rejected")
                self.assertEqual(result["reason"], "malformed-conversationTruncated")
                self.assertIs(result["next_state"], hop_state)


class CheckpointTests(unittest.TestCase):
    def setUp(self):
        self.state = cl.start_lineage(BINDING, "r1", "work", [])

    def test_three_hops_keep_all_checkpoints_in_order(self):
        state = self.state
        for text in ("step one", "step two", "step three"):
            state = cl.record_checkpoint(state, text)
        self.assertEqual(state.checkpoints, ("step one", "step two", "step three"))
        self.assertEqual(self.state.checkpoints, ())
        self.assertEqual(
            cl.carry_checkpoints(state, max_chars=1000),
            "step one\n\nstep two\n\nstep three",
        )

    def test_hop_keeps_checkpoints(self):
        state = cl.record_checkpoint(self.state, "step one")
        result = cl.classify_lineage(state, _hop("r1", 1, [_u("work"), _a("cp")]))
        self.assertEqual(result["next_state"].checkpoints, ("step one",))

    def test_duplicate_of_last_and_empty_checkpoints_are_skipped(self):
        state = cl.record_checkpoint(self.state, "step one")
        self.assertIs(cl.record_checkpoint(state, "step one"), state)
        self.assertIs(cl.record_checkpoint(state, ""), state)
        self.assertIs(cl.record_checkpoint(state, "  \n"), state)
        self.assertIs(cl.record_checkpoint(state, None), state)
        state = cl.record_checkpoint(state, "step two")
        state = cl.record_checkpoint(state, "step one")
        self.assertEqual(state.checkpoints, ("step one", "step two", "step one"))

    def test_over_budget_drops_oldest_whole_checkpoints(self):
        state = self.state
        for text in ("a" * 40, "b" * 40, "c" * 40):
            state = cl.record_checkpoint(state, text)
        note = cl.CHECKPOINTS_OMITTED_NOTE
        self.assertEqual(note, "[earlier checkpoints omitted]")

        full = cl.carry_checkpoints(state, max_chars=124)
        self.assertEqual(full, "\n\n".join(["a" * 40, "b" * 40, "c" * 40]))

        two = cl.carry_checkpoints(state, max_chars=123)
        self.assertEqual(two, "\n\n".join([note, "b" * 40, "c" * 40]))
        self.assertLessEqual(len(two), 123)

        one = cl.carry_checkpoints(state, max_chars=112)
        self.assertEqual(one, "\n\n".join([note, "c" * 40]))

    def test_note_is_dropped_before_a_fitting_checkpoint_is_cut(self):
        state = cl.record_checkpoint(self.state, "a" * 40)
        state = cl.record_checkpoint(state, "b" * 40)
        self.assertEqual(cl.carry_checkpoints(state, max_chars=50), "b" * 40)

    def test_single_oversized_checkpoint_keeps_its_tail(self):
        text = "head-" + "x" * 200 + "-tail"
        state = cl.record_checkpoint(self.state, text)
        note = cl.CHECKPOINTS_OMITTED_NOTE

        carried = cl.carry_checkpoints(state, max_chars=100)
        self.assertEqual(len(carried), 100)
        self.assertTrue(carried.startswith(note + "\n\n"))
        self.assertTrue(carried.endswith("-tail"))
        self.assertTrue(text.endswith(carried[len(note) + 2 :]))

        tiny = cl.carry_checkpoints(state, max_chars=10)
        self.assertEqual(tiny, text[-10:])

    def test_non_positive_budget_and_no_checkpoints(self):
        state = cl.record_checkpoint(self.state, "step one")
        self.assertEqual(cl.carry_checkpoints(state, max_chars=0), "")
        self.assertEqual(cl.carry_checkpoints(state, max_chars=-5), "")
        self.assertEqual(cl.carry_checkpoints(self.state, max_chars=100), "")

    def test_carry_is_deterministic(self):
        state = cl.record_checkpoint(self.state, "a" * 40)
        state = cl.record_checkpoint(state, "b" * 40)
        for max_chars in (0, 1, 30, 50, 71, 72, 82, 500):
            with self.subTest(max_chars=max_chars):
                first = cl.carry_checkpoints(state, max_chars=max_chars)
                self.assertEqual(
                    first, cl.carry_checkpoints(state, max_chars=max_chars)
                )
                self.assertLessEqual(len(first), max(max_chars, 0))


class ClassifyContinuationTests(unittest.TestCase):
    def _classify(self, reply, typed_state=None):
        return cl.classify_continuation(reply, typed_state)

    def test_marker_at_end_continues(self):
        result = self._classify(f"Step 1 done.\n\n{MARKER}\n")
        self.assertEqual(
            result,
            {"state": "continue", "source": "marker", "cleaned_reply": "Step 1 done."},
        )

    def test_no_marker_is_done(self):
        result = self._classify("All done.  ")
        self.assertEqual(
            result,
            {"state": "done", "source": "marker", "cleaned_reply": "All done.  "},
        )

    def test_marker_quoted_in_fence_is_done(self):
        for fence in ("```", "~~~", "````", "```text"):
            closing = fence[0] * len(fence.rstrip("tex"))
            reply = f"The marker is:\n{fence}\n{MARKER}\n{closing}\nThat is all."
            with self.subTest(fence=fence):
                result = self._classify(reply)
                self.assertEqual(result["state"], "done")
                self.assertEqual(result["source"], "marker-quoted")
                self.assertEqual(result["cleaned_reply"], reply)

    def test_marker_in_unclosed_fence_is_done(self):
        reply = f"Example:\n```\n{MARKER}\n"
        result = self._classify(reply)
        self.assertEqual(result["source"], "marker-quoted")
        self.assertEqual(result["cleaned_reply"], reply)

    def test_marker_quoted_inline_is_done(self):
        for reply in (
            f"The agent writes `{MARKER}` to continue.",
            f"Use ``{MARKER} with a ` inside`` here.",
        ):
            with self.subTest(reply=reply):
                result = self._classify(reply)
                self.assertEqual(result["state"], "done")
                self.assertEqual(result["source"], "marker-quoted")
                self.assertEqual(result["cleaned_reply"], reply)

    def test_quoted_marker_plus_real_marker_continues(self):
        reply = f"I will end with `{MARKER}`.\n\n```\n{MARKER}\n```\n\n{MARKER}"
        result = self._classify(reply)
        self.assertEqual(result["state"], "continue")
        self.assertEqual(result["source"], "marker")
        self.assertEqual(
            result["cleaned_reply"],
            f"I will end with `{MARKER}`.\n\n```\n{MARKER}\n```",
        )

    def test_typed_state_preserves_quoted_markers_and_strips_unquoted(self):
        quoted_only = f"See `{MARKER}` and:\n```\n{MARKER}\n```"
        for typed in ("done", "continue", "waiting_approval", "unknown"):
            with self.subTest(typed=typed):
                result = self._classify(quoted_only, typed)
                self.assertEqual(result["cleaned_reply"], quoted_only)

        mixed = f"See `{MARKER}`.\n{MARKER}\n"
        result = self._classify(mixed, "done")
        self.assertEqual(result["cleaned_reply"], f"See `{MARKER}`.")

        unquoted_first = f"{MARKER}\nExample: `{MARKER}`"
        result = self._classify(unquoted_first)
        self.assertEqual(result["state"], "continue")
        self.assertEqual(result["source"], "marker")
        self.assertEqual(result["cleaned_reply"], f"\nExample: `{MARKER}`")

    def test_marker_outside_code_is_not_quoted(self):
        cases = (
            f"`code` then {MARKER}",
            f"```\ncode\n```\n{MARKER}",
            f"an unmatched ` then {MARKER}",
            f"`open\n\n{MARKER} close`",
            f"``mismatched {MARKER} `",
            f"~~~\ncode\n```\n~~~\n{MARKER}\n```",
        )
        for reply in cases:
            with self.subTest(reply=reply):
                result = self._classify(reply)
                self.assertEqual(result["state"], "continue")
                self.assertEqual(result["source"], "marker")

    def test_crlf_blank_line_ends_a_paragraph(self):
        reply = f"an unmatched ` here\r\n\r\n{MARKER}\r\n\r\nanother ` there"
        result = self._classify(reply)
        self.assertEqual(result["state"], "continue")
        self.assertEqual(result["source"], "marker")

        quoted = self._classify(f"first\r\n\r\nthe `{MARKER}` marker\r\n")
        self.assertEqual(quoted["source"], "marker-quoted")

    def test_escaped_backticks_follow_markdown_code_span_rules(self):
        unquoted_cases = (
            (f"\\`{MARKER}`", "\\``"),
            (f"\\\\\\`{MARKER}`", "\\\\\\``"),
            (f"\\``{MARKER}``", "\\````"),
            (f"`C:\\` {MARKER} `next`", "`C:\\`  `next`"),
            (f"\\`{MARKER}` and `other`", "\\`` and `other`"),
        )
        for reply, expected_cleaned in unquoted_cases:
            with self.subTest(reply=reply):
                result = self._classify(reply)
                self.assertEqual(result["state"], "continue")
                self.assertEqual(result["source"], "marker")
                self.assertEqual(result["cleaned_reply"], expected_cleaned)

        quoted_cases = (
            f"\\\\`{MARKER}`",
            f"\\\\\\\\`{MARKER}`",
            f"`{MARKER}\\`",
            f"\\``{MARKER}`",
        )
        for reply in quoted_cases:
            with self.subTest(reply=reply):
                result = self._classify(reply)
                self.assertEqual(result["state"], "done")
                self.assertEqual(result["source"], "marker-quoted")
                self.assertEqual(result["cleaned_reply"], reply)

    def test_typed_waiting_states_never_continue(self):
        for typed in ("waiting_approval", "waiting_background"):
            with self.subTest(typed=typed):
                result = self._classify(f"Paused.\n{MARKER}", typed)
                self.assertEqual(
                    result,
                    {"state": typed, "source": "typed", "cleaned_reply": "Paused."},
                )

    def test_typed_continue_and_done(self):
        result = self._classify("More to do.", "continue")
        self.assertEqual(
            result,
            {"state": "continue", "source": "typed", "cleaned_reply": "More to do."},
        )
        done = self._classify(f"Finished.\n{MARKER}", "done")
        self.assertEqual(done["state"], "done")
        self.assertEqual(done["source"], "typed")
        self.assertEqual(done["cleaned_reply"], "Finished.")

    def test_unknown_typed_value_fails_closed(self):
        for typed in ("CONTINUE", "continue ", "", "later", 1, ["continue"]):
            with self.subTest(typed=typed):
                result = self._classify(f"Text.\n{MARKER}", typed)
                self.assertEqual(
                    result,
                    {
                        "state": "done",
                        "source": "invalid-typed",
                        "cleaned_reply": "Text.",
                    },
                )

    def test_cleaned_reply_strips_every_marker(self):
        reply = f"{MARKER}one {MARKER} two\n{MARKER}  \n"
        self.assertEqual(self._classify(reply)["cleaned_reply"], "one  two")

    def test_non_string_reply_is_done(self):
        result = self._classify(None)
        self.assertEqual(
            result, {"state": "done", "source": "marker", "cleaned_reply": ""}
        )

    def test_typed_states_constant(self):
        self.assertEqual(
            cl.TYPED_STATES,
            ("continue", "waiting_approval", "waiting_background", "done"),
        )
        self.assertEqual(cl.CONTINUE_MARKER, "<!-- axle:continue -->")


class PurityTests(unittest.TestCase):
    def test_inputs_are_not_mutated(self):
        history = [_u("earlier"), _a("earlier reply")]
        first = _turn("r1", "work", history)
        first_copy = copy.deepcopy(first)
        state = cl.classify_lineage(None, first)["next_state"]
        self.assertEqual(first, first_copy)

        first["historyHashes"].append(_u("mutated later"))
        self.assertEqual(state.prior_history, tuple(history))

        hop = _hop("r1", 1, [*history, _u("work"), _a("cp")])
        hop_copy = copy.deepcopy(hop)
        before = copy.deepcopy(state)
        hopped = cl.classify_lineage(state, hop)["next_state"]
        self.assertEqual(hop, hop_copy)
        self.assertEqual(state, before)
        self.assertEqual(hopped.hop_count, 1)

        recorded = cl.record_checkpoint(hopped, "cp")
        self.assertEqual(hopped.checkpoints, ())
        cl.carry_checkpoints(recorded, max_chars=1)
        self.assertEqual(recorded.checkpoints, ("cp",))

        reply = f"text `{MARKER}`\n{MARKER}"
        cl.classify_continuation(reply, "done")
        self.assertEqual(reply, f"text `{MARKER}`\n{MARKER}")

        prior_list = list(history)
        incoming_list = [*history, _u("work"), _a("cp")]
        self.assertTrue(
            cl.is_linear_history(incoming_list, _input_hash("work"), prior_list)
        )
        self.assertEqual(prior_list, history)
        self.assertEqual(incoming_list, [*history, _u("work"), _a("cp")])

    def test_state_is_frozen(self):
        state = cl.start_lineage(BINDING, "r1", "work", [])
        with self.assertRaises(AttributeError):
            state.hop_count = 3  # type: ignore[misc]

    def test_same_inputs_give_same_decision(self):
        state = cl.start_lineage(BINDING, "r1", "work", [])
        turn = _hop("r1", 1, [_u("work"), _a("cp")])
        self.assertEqual(
            cl.classify_lineage(state, turn), cl.classify_lineage(state, turn)
        )


class ContractParityTests(unittest.TestCase):
    """Verify behavioral parity of the no-hop linear rule with codex_sessions."""

    def test_linear_continuation_full_contract_parity_with_codex_sessions(self):
        non_empty_prior = [_u("p1"), _a("p2"), _u("p3"), _a("p4")]
        tail = [_u("work"), _a("r1")]
        histories = (
            [],
            [_u("work")],
            tail,
            [_u("work"), _a("r1"), _a("r2")],
            [_u("work edited"), _a("r1")],
            [*non_empty_prior, *tail],
            [*non_empty_prior[2:], *tail],
            [_u("other"), *non_empty_prior[-1:], *tail],
            [_u("p0"), _a("p0"), *non_empty_prior, *tail],
            [_u("work"), _a("r1"), _u("work"), _a("r2")],
        )
        for prior in ([], non_empty_prior):
            state = cl.start_lineage(BINDING, "r1", "work", prior)
            for history in histories:
                for truncated in (None, False, True):
                    with self.subTest(
                        prior_len=len(prior), history=history, truncated=truncated
                    ):
                        turn = _turn("r2", "next", history)
                        if truncated is None:
                            del turn["conversationTruncated"]
                        else:
                            turn["conversationTruncated"] = truncated
                        result = cl.classify_lineage(state, turn)
                        self.assertEqual(
                            result["decision"] == "resumed",
                            _linear(state, turn, "work"),
                        )

            mismatch = _turn("r2", "next", [*prior, *tail], binding="binding-2")
            result = cl.classify_lineage(state, mismatch)
            self.assertEqual(result["decision"], "rejected")
            self.assertFalse(_linear(state, mismatch, "work"))

    def test_is_linear_history_valid_and_fail_closed_inputs(self):
        prior = [_u("p1"), _a("p2"), _u("p3"), _a("p4")]
        tail = [_u("work"), _a("r1")]
        full_hash = _input_hash("work")
        self.assertEqual(len(full_hash), 24)

        self.assertTrue(cl.is_linear_history([*prior, *tail], full_hash, prior))
        self.assertTrue(cl.is_linear_history([*prior[2:], *tail], full_hash, prior))
        self.assertTrue(cl.is_linear_history(tail, full_hash, prior, truncated=True))
        self.assertFalse(cl.is_linear_history(tail, full_hash, prior, truncated=False))
        self.assertFalse(
            cl.is_linear_history([_u("other"), *prior, *tail], full_hash, prior)
        )
        self.assertFalse(
            cl.is_linear_history([_u("work"), _a("r1"), _a("r2")], full_hash, prior)
        )

        invalid_cases = (
            ("non-bool-truncated-str", ([*prior, *tail], full_hash, prior, "false")),
            ("non-bool-truncated-int", ([*prior, *tail], full_hash, prior, 1)),
            ("short-hash", ([*prior, *tail], full_hash[:15], prior, False)),
            ("non-str-hash", ([*prior, *tail], None, prior, False)),
            ("non-seq-history", ("not-a-list", full_hash, prior, False)),
            ("non-seq-prior", ([*prior, *tail], full_hash, "not-a-list", False)),
            (
                "non-str-assistant-tail",
                ([*prior, _u("work"), None], full_hash, prior, False),
            ),
        )
        for name, (history, last_hash, prior_hist, truncated) in invalid_cases:
            with self.subTest(name=name):
                self.assertFalse(
                    cl.is_linear_history(
                        history, last_hash, prior_hist, truncated=truncated
                    )
                )

    def test_resumable_sessions_default_remains_disabled(self):
        self.assertIs(
            codex_sessions.parse_codex_resumable_config(None)["enabled"], False
        )


if __name__ == "__main__":
    unittest.main()
