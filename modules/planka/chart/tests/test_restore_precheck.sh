#!/usr/bin/env bash
# Table-driven restore precheck cases. The scanner is read from restore.sh so every
# module copy is checked against the same decisions.
source "$(dirname "$0")/lib.sh"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT

extract_scan() {
  awk '
    index($0, "scan.awk") && index($0, "<<'\''AWK'\''") { grab=1; next }
    grab && $0 == "AWK" { exit }
    grab { print }
  ' "$1" > "$2"
}

scan_status() {
  local script=$1 sql=$2 meta=${3:-0}
  printf '%s' "$sql" | awk -v detect_meta="$meta" -f "$script"
}

expect_scan() {
  local want=$1 name=$2 sql=$3 meta=${4:-0} got
  scan_status "$work/scan.awk" "$sql" "$meta" || got=$?
  got=${got:-0}
  [ "$got" = "$want" ] || fail "$name: scanner exit $got, want $want"
}

extract_scan "${MODULE_DIR}/migrations/restore.sh" "$work/scan.awk"
[ -s "$work/scan.awk" ] || fail "could not read the restore precheck scanner"

# Quoting, comments, COPY data, and routine bodies.
expect_scan 0 e_string $'SELECT E\'foo\\\'bar\';\n'
expect_scan 2 e_string_then_commit $'SELECT E\'foo\\\'bar\';\nCOMMIT;\n'
expect_scan 0 e_trailing_backslash $'SELECT E\'foo\\\\\';\n'
expect_scan 2 e_trailing_backslash_then_commit $'SELECT E\'foo\\\\\';\nCOMMIT;\n'
expect_scan 0 scs_off_escape $'SET standard_conforming_strings = off;\nSELECT \'foo\\\'bar\';\n'
expect_scan 2 scs_off_escape_then_commit $'SET standard_conforming_strings = off;\nSELECT \'foo\\\'bar\';\nCOMMIT;\n'
expect_scan 0 doubled_quote $'SELECT \'it\'\'s COMMIT\';\n'
expect_scan 0 quoted_ident $'CREATE TABLE "it\'s" (id int);\n'
expect_scan 2 quoted_ident_then_commit $'CREATE TABLE "it\'s" (id int);\nCOMMIT;\n'
expect_scan 0 dollar_quote $'SELECT $tag$COMMIT;$tag$;\n'
expect_scan 0 nested_dollar $'SELECT $outer$ $inner$ COMMIT; $inner$ $outer$;\n'
expect_scan 0 line_comment $'-- COMMIT;\nSELECT 1;\n'
expect_scan 0 block_comment $'/* COMMIT; */ SELECT 1;\n'
expect_scan 0 nested_block $'/* outer /* inner */ still */ SELECT 1;\n'
expect_scan 2 block_then_commit $'/* c */ COMMIT;\n'
expect_scan 0 copy_data $'COPY t FROM stdin;\nCOMMIT completed\n\\.\n'
expect_scan 2 copy_then_commit $'COPY t FROM stdin;\nnote\n\\.\nCOMMIT;\n'
expect_scan 2 crlf_copy_commit $'COPY t FROM stdin;\r\nnote\r\n\\.\r\nCOMMIT;\r\n'
expect_scan 0 crlf_copy $'COPY t FROM stdin;\r\nCOMMIT completed\r\n\\.\r\n'
expect_scan 0 atomic_body $'CREATE FUNCTION f() RETURNS int LANGUAGE sql\n    BEGIN ATOMIC\n SELECT 1;\nEND;\n'
expect_scan 2 atomic_then_end $'CREATE FUNCTION f() RETURNS int LANGUAGE sql\n    BEGIN ATOMIC\n SELECT 1;\nEND;\nEND;\n'
expect_scan 2 top_level_end $'END;\n'

# Transaction statements in different positions and letter cases.
expect_scan 2 lower_commit $'commit;\n'
expect_scan 2 mixed_commit $'CoMmIt;\n'
expect_scan 2 second_statement $'SELECT 1; COMMIT;\n'
expect_scan 2 begin_stmt $'BEGIN;\n'
expect_scan 2 rollback_stmt $'ROLLBACK;\n'
expect_scan 2 savepoint_stmt $'SAVEPOINT s;\n'
expect_scan 0 commit_word_in_string $'SELECT \'COMMIT\';\n'

# Client commands, checked when the scanner is asked to detect them.
expect_scan 3 meta_line $'\\echo hi\n' 1
expect_scan 3 meta_midline $'SELECT 1; \\! true\n' 1
expect_scan 0 meta_in_string $'SELECT \'\\!\';\n' 1

# Every restore copy must carry the same scanner.
for script in \
  "${REPO_DIR}/modules/planka/migrations/restore.sh" \
  "${REPO_DIR}/modules/mattermost/migrations/restore.sh" \
  "${REPO_DIR}/modules/rag-api/migrations/restore.sh" \
  "${REPO_DIR}/modules/open-webui/migrations/restore.sh" \
  "${REPO_DIR}/modules/twenty/migrations/restore.sh" \
  "${REPO_DIR}/modules/documenso/migrations/restore.sh" \
  "${REPO_DIR}/charts/axle-hub/files/chat/restore.sh"
do
  extract_scan "$script" "$work/other.awk"
  cmp -s "$work/scan.awk" "$work/other.awk" || fail "scanner differs in $script"
done
pass
