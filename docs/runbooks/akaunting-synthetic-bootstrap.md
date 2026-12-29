# Akaunting synthetic company bootstrap (out of tree)

This runbook described a default-off Job that created one empty synthetic
Akaunting company for isolation testing. That Job lived in the Akaunting
module chart.

Akaunting is bring-your-own. This repository does not ship the Akaunting
module, the module chart, or the synthetic-bootstrap tests. Do not treat this
page as an install or test procedure for a module in this tree.

A spoke that runs a bring-your-own Akaunting module follows the bootstrap
procedure that ships with that module. Agents still reach a connected Books
instance through `services/mcp/akaunting` on the governed gateway.

This page does not claim live acceptance on any spoke.
