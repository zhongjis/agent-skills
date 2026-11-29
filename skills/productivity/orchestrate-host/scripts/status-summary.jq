# Final-brief summary line for status.sh --summary.
# Input: $epic ([epic comments]) and $tasks ([{c: child comments, k: [batch target comments]}]),
# both from --slurpfile. Only orchestrator (o-) events count, ordered by full-precision time.
def first_line: .text | split("\n")[0];
def is($name): first_line | test("^event=" + $name + "( |$)");
def by_orchestrator: select(.author // "" | startswith("o-"));
# event.sh reader rule: a quoted value runs to its closing quote, so a key= inside it is not a field.
def field($key): [first_line | scan("(?:^| )([a-z][a-z0-9_-]*)=(\"(?:[^\"\\\\]|\\\\.)*\"(?= |$)|[^ ]*)") |
	select(.[0] == $key) | .[1] | if startswith("\"") then .[1:-1] else . end] | first;
# Order key: whole seconds, then the fraction digits as a fixed-width string, so no float rounding.
def stamp: .created_at | capture("^(?<s>[^.Z]+)(?:[.](?<f>[0-9]+))?Z$") | [(.s + "Z" | fromdateiso8601), ((.f // "") + "000000000")[0:9]];
def ts: stamp[0];
def events($name): map(select(is($name)) | by_orchestrator) | sort_by(stamp);
def latest_result: events("settled") | last | if . == null then null else field("result") end;
def two: tostring | if length < 2 then "0" + . else . end;

($epic[0] | events("mode")) as $modes |
if ($modes | length) == 0 then "no event=mode comment on the epic\n" | halt_error(1) else . end |
($modes[0] | ts) as $start |
($modes | last | field("max")) as $max |
($epic[0] | events("note") | map(field("prs_agreed")) | map(select(. != null)) | last) as $agreed |
([$tasks[] | .c, .k[]] | add // []) as $task_comments |
([$epic[0][], $task_comments[] | select(is("[a-z-]+")) | by_orchestrator | ts] | max) as $end |
[$tasks[] | (if (.k | length) > 0 then .k[] else .c end) | latest_result // "unsettled"] as $units |
([$task_comments | events("merged")[] | select(stamp >= ($modes[0] | stamp)) | field("pr")] | map(select(. != null)) | unique | length) as $merged |
(($end - $start) | floor) as $d |
def count($r): [$units[] | select(. == $r)] | length;
[
	"\($units | length) tasks",
	"\(($d / 3600) | floor)h\((($d % 3600) / 60 | floor) | two)m",
	"\(count("succeeded")) succeeded", "\(count("failed")) failed", "\(count("blocked")) blocked",
	(("abandoned", "uncertain", "unsettled") as $r | count($r) | select(. > 0) | "\(.) \($r)"),
	(if $agreed == null then "PRs merged \($merged) (no agreed count)" else "PRs merged \($merged) of \($agreed) agreed" end),
	(if $max == null or $max == "none" then empty else "max \($max) working" end)
] | join(", ")
