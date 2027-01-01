  def literal: explode | map(. as $c | if [92,46,94,36,124,63,42,43,40,41,91,93,123,125] | index($c)
    then [92,$c] else [$c] end) | flatten | implode;
  def usable: select(type == "string")
    | select(([scan("\\{(?:N|ticket|number|issue-number)\\}")] | length) == 1)
    | select(([scan("\\{(?:description|name)\\}")] | length) <= 1);
  def ticket_pattern($ticket): usable
    | gsub("\\{(?:N|ticket|number|issue-number)\\}"; $ticket)
    | gsub("\\{(?:description|name)\\}"; "\u0000")
    | split("\u0000") | map(literal) | join(".+") | "^" + . + "$";
  def any_ticket_pattern: usable
    | gsub("\\{(?:N|ticket|number|issue-number)\\}"; "\u0001")
    | gsub("\\{(?:description|name)\\}"; "\u0000")
    | split("\u0000") | map(split("\u0001") | map(literal) | join("[1-9][0-9]*")) | join(".+") | "^" + . + "$";
  def ticket_capture_pattern: usable
    | gsub("\\{(?:N|ticket|number|issue-number)\\}"; "\u0001")
    | gsub("\\{(?:description|name)\\}"; "\u0000")
    | split("\u0000") | map(split("\u0001") | map(literal) | join("(?<ticket>[1-9][0-9]*)")) | join(".+") | "^" + . + "$";
  def release_pattern: select(type == "string") | select((split("{version}") | length) == 2)
    | split("{version}") | map(literal) | join(".+") | "^" + . + "$";
  def title_names_ticket($t): (.title // "") | type == "string"
    and test("^\\[#" + $t + "\\](?:\\s|$)|^[[:alnum:]_.-]+\\(#" + $t + "\\)!?:");
  def prefer_titled_release($t):
    if length > 1 and ([.[] | select(.pr | title_names_ticket($t))] | length) == 1
    then [.[] | select(.pr | title_names_ticket($t))] else . end;
