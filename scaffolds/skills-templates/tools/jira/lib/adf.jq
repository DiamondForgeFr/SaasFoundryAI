# Markdown to ADF (Atlassian Document Format, the text of a Jira description or comment) and back (DS-BRD-007).
#
#   jq -n -L <this folder> --rawfile text <file> 'include "adf"; $text | to_adf'
#   jq -r -L <this folder> 'include "adf"; .fields.description | to_markdown'
#   adf_locked names what a document holds and a rewrite would destroy, adf_over writes a text over the document it replaces
#
# The text enters by --rawfile or inside the JSON of an answer, never by --arg (it would show in the process list) and never by -R
# (jq 1.7 breaks a character that falls on a 64 KiB boundary). <file> is a real file, or a pipe of the shell: /dev/stdin cannot be opened
# on Linux when the input is a socket, which is what a Node parent gives. Text is data: nothing here runs it.
#
# What holds, and what a change must keep:
# - Nothing is lost. Markdown this grammar does not know is written as the text it is; an ADF node to_markdown does not know gives its
#   text, or says "[content not shown: <type>]".
# - to_markdown(to_adf(x)) is a normal form: once more changes nothing.
# - The time is linear. No regular expression is searched along a line (each is anchored with \A), none is global (`gsub` and `match`
#   with "g" are quadratic in jq 1.7), and the nesting is bounded.
# - jq 1.7 and 1.8 give the same answer: no builtin newer than 1.7.0 (`trim` and `ltrim` came with 1.7.1). jq 1.7 itself refuses, with an
#   error, a JSON nested deeper than about 80 nodes.

# ── Text ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

# Without the tag characters nobody sees, but where they write the flag of a region (England, Scotland, Wales): a black flag, the few
# letters of its code, and the tag that ends it.
def adf_untag:
  def bare: explode | map(select(. < 917504 or . > 917631)) | implode;
  if any(explode[]; . >= 917504 and . <= 917631) | not then .
  else
    split("\ud83c\udff4")
    | (.[0:1] | map(bare)) + (.[1:] | map((match("\\A[\udb40\udc30-\udb40\udc7a]{3,6}\udb40\udc7f").length // 0) as $flag | .[0:$flag] + (.[$flag:] | bare)))
    | join("\ud83c\udff4")
  end;

# Without what a terminal would act on (C0, DEL, C1), the marks and overrides that show a text in another order than it has, nor what
# nobody sees. The zero-width joiner and the variation selectors stay: emoji need them. A line ends with \n.
# The byte order marks some editors write first are dropped, all of them: a title behind one would be plain text.
def adf_clean:
  def unmarked:
    if startswith("\ufeff") then explode | .[(first(range(length) as $at | select(.[$at] != 65279) | $at) // length):] | implode else . end;
  explode
  | map(select(. == 9 or . == 10 or . == 13 or (. >= 32 and . < 127)
      or (. > 159 and . != 1564 and (. < 8203 or . == 8204 or . == 8205 or (. > 8207 and . < 8234) or (. > 8238 and . < 8294) or . > 8297))))
  | implode
  | split("\r\n") | join("\n")
  | split("\r") | join("\n")
  | adf_untag
  | unmarked;

def adf_indent: if startswith(" ") then (match("\\A +").length) else 0 end;

def adf_rtrim:
  if endswith(" ") then
    explode as $c | .[0:(first(range(($c | length) - 1; -1; -1) | select($c[.] != 32)) // -1) + 1]
  else . end;

def adf_trim: adf_rtrim | .[adf_indent:];

# The consecutive elements with the same f, as arrays.
def adf_runs(f):
  . as $all
  | map(f) as $of
  | [range(length) | select(. == 0 or $of[.] != $of[. - 1])] as $starts
  | range($starts | length)
  | $all[$starts[.]:($starts[. + 1] // ($all | length))];

# "a``b" cut at the runs of one character: {t: "a"}, {n: 2}, {t: "b"}.
def adf_cut($char):
  split($char) as $parts
  | ($parts | length) as $count
  | (if $count > 0 and $parts[0] != "" then {t: $parts[0]} else empty end),
    (foreach range(1; $count) as $i (0;
      if $i > 1 and $parts[$i - 1] == "" then . + 1 else 1 end;
      if $parts[$i] != "" then {n: .}, {t: $parts[$i]} elif $i == $count - 1 then {n: .} else empty end));

# ── A line of text to Markdown ───────────────────────────────────────────────────────────────────────────────────────────────────
#
# A line is an array of atoms: {v: text, c: code, s: strong, e: em, x: strike, h: address of a link}.

# The shortest fence that is not in the code; a space on each side where Markdown would take one away.
def adf_code_md:
  . as $code
  | (reduce (adf_cut("`") | .n // empty) as $n ({}; .[$n | tostring] = true)) as $used
  | ("`" * first(range(1; ($used | length) + 2) | select($used[tostring] | not))) as $fence
  | (if startswith("`") or endswith("`") or (startswith(" ") and endswith(" ") and test("\\A +\\z") == false) then " " else "" end) as $pad
  | $fence + $pad + $code + $pad + $fence;

# A mark never touches a space: "_ a_" is no emphasis.
def adf_wrap($mark):
  adf_trim as $text
  | if $text == "" then . else .[0:adf_indent] + $mark + $text + $mark + .[adf_rtrim | length:] end;

# {md, k: "S" strong | "N" code, which is never strong | "P" plain}. Bold spreads over the code between two strong texts, or next to one
# that has a space on that side, which is how "**a `b` c**" is read.
def adf_strong_md:
  . as $u
  | length as $count
  | [foreach .[] as $x (false; $x.k != "P" and (. or $x.k == "S"); .)] as $before
  | ([foreach (reverse | .[]) as $x (false; $x.k != "P" and (. or $x.k == "S"); .)] | reverse) as $after
  | [range($count) | . as $i
      | ($before[$i] and $after[$i])
        or ($u[$i].k == "N"
          and (($i + 1 < $count and $u[$i + 1].k == "S" and ($u[$i + 1].md | startswith(" ")))
            or ($i > 0 and $u[$i - 1].k == "S" and ($u[$i - 1].md | endswith(" ")))))] as $in
  | [range($count) | . as $i
      | ($in[$i] and ($i == 0 or ($in[$i - 1] | not))) as $open
      | ($in[$i] and ($i + 1 == $count or ($in[$i + 1] | not))) as $close
      | $u[$i].md
      | if $open and $close then adf_wrap("**")
        elif $open then .[0:adf_indent] + "**" + .[adf_indent:]
        elif $close then adf_rtrim + "**" + .[adf_rtrim | length:]
        else . end]
  | join("");

def adf_atom_unit:
  if .c then {md: (.v | adf_code_md), k: "N"}
  else {md: (.v as $v | . as $a | $v | if $a.e then adf_wrap("_") else . end | if $a.x then adf_wrap("~~") else . end), k: (if .s then "S" else "P" end)} end;

# PROJ-1 for the address (http or https) of an issue of any Jira Cloud site, null for another address.
def adf_issue_key:
  capture("\\A(?i:https?://[a-z0-9-]+\\.atlassian\\.net/browse/)(?<key>[A-Za-z][A-Za-z0-9_]*-[0-9]+)(?:[/?#]|\\z)") // null | .key;

def adf_string: if type == "string" then adf_clean else "" end;

# What comes before the account of a person, once ".atlassian." is read: a profile of Jira, of Confluence or of the Atlassian home.
def adf_profile: "(?i:net/(?:(?:jira/|wiki/)?people/|secure/ViewProfile\\.jspa\\?accountId=)|com/o/[A-Za-z0-9-]+/people/)";

# A text of Jira without the accounts it holds, in [~accountid:...] or in the address of a profile, in upper or lower case. The text is
# cut where its lower-case form holds `at`; the cuts are made on its characters, since a cut in a string starts again from its head.
def adf_text:
  def mask($at; $before):
    (ascii_downcase | split($at) | map(length)) as $sizes
    | if ($sizes | length) < 2 then .
      else
        explode as $all
        | [foreach $sizes[] as $size ({end: null}; .start = (if .end == null then 0 else .end + ($at | length) end) | .end = .start + $size)] as $parts
        | [range($parts | length) as $i
            | ($all[$parts[$i].start:$parts[$i].end] | implode)
            | if $i == 0 then .
              else
                ($all[$parts[$i - 1].end:$parts[$i].start] | implode) as $cut
                | (capture("\\A(?<kept>" + $before + ")(?<account>[A-Za-z0-9:_%-]+)") // null) as $found
                | if $found == null then $cut + . else (if $before == "" then "" else $cut + $found.kept end) + "@someone" + .[($found.kept + $found.account | length):] end
              end]
        | join("")
      end;
  adf_string | mask("~accountid:"; "") | mask(".atlassian."; adf_profile);

# What stands for an address that would name a site or a person: the key of an issue, "@someone" for a profile, null for another one.
def adf_short:
  adf_issue_key // (if test("\\A(?i:https?://[a-z0-9-]+\\.atlassian\\.)" + adf_profile) then "@someone" else null end);

def adf_link_unit:
  .[0].h as $href
  | (map(.v) | join("")) as $text
  | ($href | adf_short) as $key
  | any(.[]; .c) as $code
  | map(adf_atom_unit) as $units
  | (if any($units[]; .k == "P") then "P" elif any($units[]; .k == "S") then "S" else "N" end) as $k
  | (if $k == "P" then ($units | adf_strong_md) else ($units | map(.md) | join("")) end) as $md
  | {k: $k, md: (
      if $key != null then (if $text == $href then $key elif $text == $key then $md else "[" + $md + "](" + $key + ")" end)
      elif $text == $href and ($code | not) then $href
      else "[" + $md + "](" + $href + ")" end)};

def adf_line_md:
  [adf_runs(.h) | if .[0].h == null then .[] | adf_atom_unit else adf_link_unit end] | adf_strong_md;

# ── A line of Markdown to atoms ──────────────────────────────────────────────────────────────────────────────────────────────────

# Code first: nothing inside it is Markdown. A run of backticks closes at the next run of the same length; without one it is text.
def adf_read_code:
  if contains("`") | not then [{t: .}]
  else
    [adf_cut("`")] as $k
    | ($k | length) as $count
    | ([foreach range($count - 1; -1; -1) as $i ({seen: {}, at: null};
          ($k[$i].n | if . == null then null else tostring end) as $n
          | if $n == null then .at = null else .at = .seen[$n] | .seen[$n] = $i end;
          .at)] | reverse) as $end
    | [foreach range($count) as $i ({skip: -1, out: null};
          if $i <= .skip then .out = null
          elif $k[$i].t != null then .out = $k[$i]
          elif $end[$i] == null then .out = {t: ("`" * $k[$i].n)}
          else
            .skip = $end[$i]
            | .out = {c: ($k[$i + 1:$end[$i]] | map(.t // ("`" * .n)) | join("")
                | if startswith(" ") and endswith(" ") and (test("\\A +\\z") | not) then .[1:-1] else . end)}
          end;
          .out // empty)]
  end;

def adf_cut_brackets:
  if .t == null then .
  else
    .t | split("[") | . as $parts
    | range(length) as $i
    | (if $i > 0 then {b: "["} else empty end),
      ($parts[$i] | split("]") | . as $in | range(length) as $j
        | (if $j > 0 then {b: "]"} else empty end), (if $in[$j] != "" then {t: $in[$j]} else empty end))
  end;

# The host of a link whose address is only the key of an issue, [text](PROJ-7), which is how to_markdown gives the address of one. The site is a
# private value no program holds: jira_own_links (lib/text.sh) puts it in place of this host, which is no name a site can have, before anything is
# sent. It is as long as the longest one, so that a length counted before is never too short.
def adf_own_host: "https://" + ("-" * 63) + ".atlassian.net/browse/";

# [text](address), for http, https, mailto and the key of an issue only. The text holds no bracket outside code; an image is not a link.
def adf_read_links:
  if any(.[]; .t != null and (.t | contains("]("))) | not then .
  else
    [.[] | adf_cut_brackets] as $k
    | ($k | length) as $count
    | ([foreach range($count - 1; -1; -1) as $i ({open: null, out: null};
          if $k[$i].b == "]" then
            .out = null
            | .open = (($k[$i + 1].t // "")
                | if startswith("(") then (capture("\\A\\((?<href>(?i:https?://|mailto:)(?>(?:[^\\s()<>]|\\([^\\s()<>]*\\))+)|[A-Z][A-Z0-9_]*-[0-9]+)\\)") // null) else null end
                | if . == null then null else {href: (.href | if test("\\A[A-Z][A-Z0-9_]*-") then adf_own_host + . else . end), end: $i, cut: ((.href | length) + 2)} end)
          elif $k[$i].b == "[" then
            .out = (if .open != null
                and (($i > 0 and ($k[$i - 1].t // "" | endswith("!"))) | not)
                and any($k[$i + 1:.open.end][]; .c != null or (.t | test("\\A *[^ ]")))
              then .open else null end)
            | .open = null
          else .out = null end;
          .out)] | reverse) as $links
    | [foreach range($count) as $i ({in: null, id: null, cut: 0, out: null};
          $k[$i] as $x
          | if $links[$i] != null then .in = $links[$i] | .id = $i | .out = null
            elif .in != null and .in.end == $i then .cut = .in.cut | .in = null | .id = null | .out = null
            elif .cut > 0 then .out = {t: $x.t[.cut:]} | .cut = 0
            else .out = (if $x.b != null then {t: $x.b} else $x end) + (if .in != null then {h: .in.href, id: .id} else {} end) end;
          .out // empty | select(.t != ""))]
  end;

# **bold**, inside a link or around it, never across its edge. An opening ** has no space after it, a closing one none before.
def adf_read_strong:
  if any(.[]; .t != null and (.t | contains("**"))) | not then map({v: (.c // .t), c: (.c != null), s: false, h})
  else
    [.[] | . as $x | if .t == null then . else .t | adf_cut("*") | (if .n == 1 then {t: "*"} else . end) + ($x | {h, id}) end] as $k
    | ($k | length) as $count
    | def beside($i; $j; blank):
        if $j < 0 or $j >= $count then false
        elif $k[$j].id != $k[$i].id then $k[$i].id == null
        elif $k[$j].t != null then $k[$j].t | blank | not
        else true end;
      ([foreach range($count - 1; -1; -1) as $i ({id: null, line: null, link: null, out: null};
          $k[$i] as $x
          | (if $x.id == null then "line" else "link" end) as $scope
          | (if $x.id != .id then .link = null | .id = $x.id else . end)
          | if $x.n == null then .out = null
            else .out = .[$scope] | if beside($i; $i - 1; endswith(" ")) then .[$scope] = $i else . end end;
          .out)] | reverse) as $end
    | [foreach range($count) as $i ({line: null, link: null, out: null};
          $k[$i] as $x
          | (if $x.id == null then "line" else "link" end) as $scope
          | if $x.n == null then .out = {v: ($x.c // $x.t), c: ($x.c != null), s: ($x.c == null and (.line != null or .link != null))}
            elif .[$scope] == $i then .out = {v: ("*" * ($x.n - 2)), c: false, s: true} | .[$scope] = null
            elif .[$scope] == null and $end[$i] != null and beside($i; $i + 1; startswith(" ")) then
              .[$scope] = $end[$i] | .out = {v: ("*" * ($x.n - 2)), c: false, s: true}
            else .out = {v: ("*" * $x.n), c: false, s: (.line != null or .link != null)} end
          | .out.h = $x.h;
          .out | select(.v != null and .v != ""))]
  end;

def adf_read_line:
  adf_read_code | adf_read_links | adf_read_strong
  | [adf_runs([.c, .s, .h]) | .[0] + {v: (map(.v) | join(""))}];

# The atoms of a line. When its Markdown would not be read again as itself (marks that touch once others are gone), the whole line stays
# text: that is what makes the normal form stable, whatever the line. Only a link to an issue may change the text on the way.
def adf_atoms:
  if (contains("`") or contains("**") or contains("](")) | not then [{v: ., c: false, s: false, h: null}]
  else
    . as $line
    | adf_read_line as $atoms
    | ($atoms | adf_line_md) as $md
    | any($atoms[]; .h != null and (.h | adf_short) != null) as $shortened
    | def marks: [adf_runs([.c, .s]) | [.[0].c, .[0].s, (if $shortened and (.[0].c | not) then null else map(.v) | join("") end)]];
      if $md == $line or ($md | adf_read_line | adf_line_md == $md and marks == ($atoms | marks)) then $atoms else [{v: $line, c: false, s: false, h: null}] end
  end;

def adf_text_nodes:
  if . == "" then empty
  else
    adf_atoms[]
    | [(if .h != null then {type: "link", attrs: {href: .h}} else empty end), (if .c then {type: "code"} else empty end), (if .s then {type: "strong"} else empty end)] as $marks
    | {type: "text", text: .v} + (if $marks == [] then {} else {$marks} end)
  end;

# ── Blocks of Markdown ───────────────────────────────────────────────────────────────────────────────────────────────────────────
#
# Two contexts, as the schema wants them: the document, and the inside of a quote or of a list item, which takes paragraphs, lists and
# code only. A heading, a rule or a quote stays text there, and so does a list below the sixth level.

def adf_marker($indent; $width; $of):
  ((.[$width:] | adf_indent)) as $spaces
  | if .[$width + $spaces:] == "" then $of + {k: "list", c: ($indent + $width + 1), t: ""}
    elif $spaces > 4 then $of + {k: "list", c: ($indent + $width + 1), t: .[$width + 1:]}
    else $of + {k: "list", c: ($indent + $width + $spaces), t: .[$width + $spaces:]} end;

# The block a line opens, null for text.
def adf_opens($indent; $inside; $depth):
  if $indent > 3 then null
  else
    .[$indent:]
    | .[0:1] as $c
    | if $c == "`" and test("\\A`{3,}[^`]*\\z") or $c == "~" and startswith("~~~") then
        match(if $c == "`" then "\\A`+" else "\\A~+" end).length as $n
        | {k: "code", open: true, char: $c, close: .[0:$n], indent: $indent, info: (.[$n:] | adf_trim), fence: true}
      elif ($inside | not) and $c == "#" and test("\\A#{1,6}(?: |\\z)") then
        match("\\A#+").length as $n | {k: "heading", level: $n, t: (.[$n:] | adf_trim)}
      elif ($inside | not) and $c == ">" then {k: "quote", t: (.[1:] | ltrimstr(" "))}
      elif ($inside | not) and ($c == "-" or $c == "*" or $c == "_") and test("\\A(?:-{3,}|\\*(?: *\\*){2,}|_(?: *_){2,}) *\\z") then {k: "rule"}
      elif $depth < 6 and ($c == "-" or $c == "*" or $c == "+") and (.[1:2] == " " or .[1:2] == "") then
        adf_marker($indent; 1; {ordered: false})
      elif $depth < 6 and test("\\A[0-9]{1,9}\\.(?: |\\z)") then
        match("\\A[0-9]+").length as $n | adf_marker($indent; $n + 1; {ordered: true, order: (.[0:$n] | tonumber)})
      else null end
  end;

# | --- | :--: |
def adf_table_rule:
  contains("|") and contains("-") and test("\\A[ |:-]+\\z")
  and (split("|")
    | (if (.[0] | adf_trim) == "" then .[1:] else . end)
    | (if length > 0 and (.[-1] | adf_trim) == "" then .[0:-1] else . end)
    | length > 0 and all(.[]; test("\\A *:?-+:? *\\z")));

# The next item of a numbered list. Jira counts by itself, so a number that is not the one it will show opens another list; one number
# repeated on every item (1. 1. 1.) means "count for me".
def adf_next_item($was):
  if .ordered | not then {item: true}
  elif .order == $was.first + $was.count or ($was.same and .order == $was.first) then
    {item: true, first: $was.first, count: ($was.count + 1), same: ($was.same and .order == $was.first)}
  else {new: true, first: .order, count: 1, same: true} end;

# Each line with the block it belongs to: `new` opens a block, `item` an item of the list.
def adf_scan($inside; $depth):
  . as $lines
  | foreach range(length) as $i ({k: "none"};
      . as $was
      | $lines[$i] as $l
      | ($l | adf_indent) as $indent
      | if $was.open then
          if $indent < 4 and ($l[$indent:] | startswith($was.close) and (adf_rtrim | split($was.char) | all(.[]; . == "")))
          then {k: "code", fence: true}
          else $was | del(.new, .fence) | .t = $l[([$indent, .indent] | min):] end
        elif $indent == ($l | length) then
          if $was.k == "list" then ($was | del(.new, .item) | .t = $l[$was.c:]) else {k: "none"} end
        # Four spaces are enough to stay in an item: a paragraph that far in would be read as part of it.
        elif $was.k == "list" and $indent >= ([$was.c, 4] | min) then $was | del(.new, .item) | .t = $l[([$was.c, $indent] | min):]
        else
          ($l | adf_opens($indent; $inside; $depth)) as $opens
          | if $opens != null and ($was.k == "paragraph" and $opens.k == "list" and ($opens.t == "" or ($opens.ordered and $opens.order != 1)) | not) then
              if $opens.k == "list" and $was.k == "list" and $opens.ordered == $was.ordered then $opens + ($opens | adf_next_item($was))
              elif $opens.k == "quote" and $was.k == "quote" then $opens
              else $opens + {new: true, first: $opens.order, count: 1, same: true} end
            elif $opens == null and $indent < 4 and $was.k != "table" and ($l | contains("|")) and $i + 1 < ($lines | length) and ($lines[$i + 1] | adf_table_rule)
            then {k: "table", new: true, t: $l}
            elif $was.k == "table" and ($l | contains("|")) then {k: "table", t: $l}
            elif $was.k == "paragraph" then {k: "paragraph", t: $l}
            else {k: "paragraph", new: true, t: $l} end
        end);

# A cut before each element where f holds.
def adf_cut_before(f):
  . as $all
  | [range(length) | select($all[.] | f)] as $starts
  | range($starts | length)
  | $all[$starts[.]:($starts[. + 1] // ($all | length))];

def adf_code_node($language):
  {type: "codeBlock"} + (if $language == null then {} else {attrs: {$language}} end) + {content: (if . == "" then [] else [{type: "text", text: .}] end)};

def adf_blocks($inside; $depth):
  [adf_scan($inside; $depth)]
  | adf_cut_before(.new)
  | .[0] as $first
  | if $first.k == "paragraph" then
      [.[] | select(.k == "paragraph") | .t | adf_rtrim]
      | (if (.[0] | adf_indent) < 4 then .[0] |= .[adf_indent:] else . end)
      | . as $lines
      | {type: "paragraph", content: [range(length) | (if . > 0 then {type: "hardBreak"} else empty end), ($lines[.] | adf_text_nodes)]}
    elif $first.k == "heading" then {type: "heading", attrs: {level: $first.level}, content: [$first.t | adf_text_nodes]}
    elif $first.k == "rule" then {type: "rule"}
    elif $first.k == "table" then map(select(.k == "table") | .t) | join("\n") | adf_code_node(null)
    elif $first.k == "code" then
      # What follows the language on the line of the fence has no place in ADF: it goes before the block, as code.
      (($first.info | split(" ") | .[0] // "") | if test("\\A[A-Za-z0-9+#._-]{1,30}\\z") then . else null end) as $language
      | ($first.info[($language // "" | length):] | adf_trim) as $rest
      | (if $rest == "" then empty else {type: "paragraph", content: [{type: "text", text: $rest, marks: [{type: "code"}]}]} end),
        (map(select(.k == "code" and (.fence | not)) | .t) | join("\n") | adf_code_node($language))
    elif $first.k == "quote" then
      {type: "blockquote", content: ([.[] | select(.k == "quote") | .t] | [adf_blocks(true; 0)] | if . == [] then [{type: "paragraph", content: []}] else . end)}
    else
      {type: (if $first.ordered then "orderedList" else "bulletList" end)}
      + (if $first.ordered then {attrs: {order: $first.order}} else {} end)
      + {content: [adf_cut_before(.new or .item)
          | {type: "listItem", content: ([.[] | select(.k == "list") | .t] | [adf_blocks(true; $depth + 1)] | if . == [] then [{type: "paragraph", content: []}] else . end)}]}
    end;

# An ADF where the links that name an issue by its key lead to the site, "your-domain.atlassian.net".
def adf_linked($site):
  if type == "array" then map(adf_linked($site))
  elif type != "object" then .
  elif .type == "link" and (.attrs.href | type == "string" and startswith(adf_own_host)) then .attrs.href |= "https://" + $site + "/browse/" + .[(adf_own_host | length):]
  else map_values(adf_linked($site)) end;

# Markdown (a string, null for none) to an ADF document.
def to_adf:
  (. // "") | adf_clean | split("\t") | join("    ") | split("\n")
  | {version: 1, type: "doc", content: [adf_blocks(false; 0)]};

# The text of a code block to_adf would write for a table, and for nothing else: it is then given back as the table it was. The second
# line is looked at first, so that a long block of code is not parsed for nothing. Not when it starts with a space, which the marker
# of a list item would take, nor when the two lines have not as many cells: "a | b | c" over "---|" is code.
def adf_is_table:
  # The cells of a line: an escaped pipe is text, and those at both ends are optional.
  def cells:
    adf_trim | split("|") as $parts
    | ([$parts[:-1][] | select(endswith("\\") | not)] | length) + 1
      - (if startswith("|") then 1 else 0 end) - (if endswith("|") and (endswith("\\|") | not) then 1 else 0 end);
  . as $text
  | split("\n") as $lines
  | (startswith(" ") | not)
    and ($lines[1] // "" | adf_table_rule)
    and ($lines[0] | cells) == ($lines[1] | cells)
    and (to_adf.content == [$text | adf_code_node(null)]);

# ── ADF to Markdown ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

def adf_attr($name): ((if type == "object" then .attrs else null end) | if type == "object" then .[$name] else null end) | if type == "number" then tostring else . end | adf_text;
def adf_type: (if type == "object" then .type else null end) | adf_string | if . == "" then "unknown" else . end | split("\n") | join(" ");
def adf_not_shown: "[content not shown: " + adf_type + "]";
def adf_children:
  (if type == "object" then .content else null end) as $content
  | if $content == null then [] elif ($content | type) == "array" then $content else [{type: "text", text: adf_not_shown}] end;

def adf_is_inline:
  adf_type | . == "text" or . == "hardBreak" or . == "mention" or . == "emoji" or . == "date" or . == "status" or . == "inlineCard" or . == "placeholder"
    or . == "mediaInline" or . == "inlineExtension";

def adf_address: split("\n") | join("") | adf_trim | adf_short // .;

# The text a node gives by itself; null when it only holds others, or when nothing here knows it.
def adf_own_text:
  adf_type as $type
  | if $type == "text" then .text | if . == null then "" else tostring | adf_text end
    elif $type == "hardBreak" then "\n"
    elif $type == "rule" then ""
    elif $type == "mention" then "@someone"
    elif $type == "media" or $type == "mediaInline" then "[attachment]"
    elif $type == "date" then
      adf_attr("timestamp") as $at | (try ($at | tonumber / 1000 | floor | todate | .[0:10]) catch $at) | if . == "" then null else . end
    elif $type == "inlineCard" or $type == "blockCard" or $type == "embedCard" then adf_attr("url") | if . == "" then null else adf_address end
    elif $type == "emoji" then [adf_attr("text"), adf_attr("shortName")] | map(select(. != "")) | .[0]
    elif adf_children != [] then null
    else [(if type == "object" then .text else null end | adf_text), adf_attr("text"), adf_attr("title")] | map(select(. != "")) | .[0] end;

# What a node that only holds others says itself: the title of an expand, the text of a macro.
def adf_label: if adf_own_text == null then [adf_attr("title"), adf_attr("text")] | map(select(. != "")) | .[0] // "" else "" end;

def adf_may_be_empty:
  adf_type | . == "paragraph" or . == "heading" or . == "codeBlock" or . == "listItem" or . == "tableCell" or . == "tableHeader" or . == "taskItem"
    or . == "decisionItem" or . == "caption" or . == "layoutColumn" or . == "doc" or . == "text" or . == "expand" or . == "nestedExpand" or . == "panel";

# Everything below a node on one line, for what is nested too deep or has no other place.
def adf_flat:
  [recurse(adf_children[]) | (adf_label | select(. != "")), (adf_own_text // (if adf_children == [] and (adf_may_be_empty | not) then adf_not_shown else empty end))
    | split("\n") | join(" ") | select(. != "")]
  | join(" ");

def adf_node_atoms:
  if adf_type == "text" then
    [.marks | arrays | .[] | objects] as $marks
    | adf_own_text as $text
    | ([$marks[] | select(.type == "link") | adf_attr("href") | split("\n") | join("") | adf_trim | select(. != "")] | .[0]) as $href
    | any($marks[]; .type == "subsup" and adf_attr("type") == "sup") as $raised
    | {v: (if $raised and $text != "" then "^" + $text else $text end), c: any($marks[]; .type == "code"), s: any($marks[]; .type == "strong"), e: any($marks[]; .type == "em"), x: any($marks[]; .type == "strike"), h: $href}
  elif adf_is_inline then {v: (adf_own_text // (adf_flat | if . == "" then null else . end) // adf_not_shown)}
  else {v: adf_flat} end;

# Inline nodes to an array of lines.
def adf_inline_lines:
  [.[] | adf_node_atoms | . as $atom | .v | split("\n") | . as $parts | range(length) | (if . > 0 then {cut: true} else empty end), ($atom + {v: $parts[.]})
    | select(.cut or .v != "")]
  | [{cut: true}] + .
  | [adf_cut_before(.cut) | .[1:] | [adf_runs([.c, .s, .e, .x, .h]) | .[0] + {v: (map(.v) | join(""))}] | adf_line_md];

def adf_indented($width): (" " * $width) as $pad | split("\n") | .[0:1] + (.[1:] | map(if . == "" then . else $pad + . end)) | join("\n");

def adf_item($marker): if startswith("\n") or . == "" then $marker + adf_indented($marker | length + 1) else $marker + " " + adf_indented($marker | length + 1) end;

def adf_is_list: . == "bulletList" or . == "orderedList" or . == "taskList" or . == "decisionList";

# A list goes right under its paragraph only where Markdown lets it interrupt one.
def adf_join_item:
  . as $all
  | [range(length) | $all[.] as $b
      | (if . == 0 then ""
         elif $all[. - 1].type == "paragraph" and ($b.type | adf_is_list) and ($b.md | test("\\A(?:- |1\\. )")) then "\n"
         else "\n\n" end) + $b.md]
  | join("");

def adf_span($name): (.attrs | if type == "object" then .[$name] else null end) | if type == "number" then [floor, 1] | max else 1 end;

# Rows of {md, columns, rows} to rows of texts: a merged cell leaves empty ones, so that what follows stays under its heading. `until`
# holds, for each column, the row where the cell above ends. Past 100 columns a cell counts for one: a few bytes would else ask for
# thousands of cells.
def adf_table_rows:
  . as $rows
  | [foreach range(length) as $r ({until: [], row: []};
      .row = []
      | reduce $rows[$r][] as $cell (.;
          until((.until[.row | length] // 0) <= $r; .row += [""])
          | (if (.row | length) + $cell.columns > 100 then $cell + {columns: 1, rows: 1} else $cell end) as $cell
          | reduce range($cell.columns) as $at (.; (.row | length) as $c | (if $c < 100 then .until[$c] = $r + $cell.rows else . end) | .row += [if $at == 0 then $cell.md else "" end]));
      .row)];

# A node, or an array of nodes, to blocks {type, md}.
def adf_block_md($depth):
  def inside: adf_children | adf_block_md($depth + 1);
  # A child of a list or of a row that is not an item or a cell is shown as the node it is.
  def held: if adf_type | . == "listItem" or . == "taskItem" or . == "blockTaskItem" or . == "decisionItem" or . == "tableCell" or . == "tableHeader" then inside else [.] | adf_block_md($depth + 1) end;
  def item($marker): [held] | (.[0:1] + (.[1:] | map(select(.md != "")))) | adf_join_item | adf_item($marker);
  if type == "array" then
    adf_runs(adf_is_inline)
    | if .[0] | adf_is_inline then {type: "paragraph", md: (adf_inline_lines | join("\n"))} else .[] | adf_block_md($depth) end
  else
    adf_type as $type
    | if $depth > 20 then {$type, md: adf_flat}
      elif $type == "paragraph" then {$type, md: (adf_children | adf_inline_lines | join("\n"))}
      elif $type == "heading" then
        (.attrs | if type == "object" then .level else null end | if type == "number" then [[floor, 1] | max, 6] | min else 1 end) as $level
        | {$type, md: ("#" * $level + " " + (adf_children | adf_inline_lines | join(" ")) | adf_rtrim)}
      elif $type == "codeBlock" then
        ([adf_children[] | adf_own_text // adf_flat] | join("")) as $code
        | adf_attr("language") as $named
        | ($named | if test("\\A[A-Za-z0-9+#._-]{1,30}\\z") then . else "" end) as $language
        # A language no fence can say is one all the same: that block is code
        | if $named == "" and ($code | adf_is_table) then {$type, md: $code}
          else
            ("`" * ([3, ($code | adf_cut("`") | .n // empty | . + 1)] | max)) as $fence
            | {$type, md: ($fence + $language + "\n" + (if $code == "" then "" else $code + "\n" end) + $fence)}
          end
      elif $type == "rule" then {$type, md: "---"}
      elif $type == "blockquote" then
        {$type, md: ([inside | .md] | join("\n\n") | if . == "" then ">" else split("\n") | map(if . == "" then ">" else "> " + . end) | join("\n") end)}
      elif $type == "bulletList" or $type == "decisionList" then {$type, md: ([adf_children[] | item("-")] | join("\n"))}
      elif $type == "orderedList" then
        (.attrs | if type == "object" then .order else null end | if type == "number" and . >= 0 then floor else 1 end) as $order
        | adf_children as $items
        | {$type, md: ([range($items | length) as $i | $items[$i] | item(([$order + $i, 999999999] | min | tostring) + ".")] | join("\n"))}
      elif $type == "taskList" then
        {$type, md: ([adf_children[]
          | if adf_type == "taskList" then adf_block_md($depth + 1).md | split("\n") | map("  " + .) | join("\n")
            else (if adf_attr("state") == "DONE" then "[x]" else "[ ]" end) as $box | [held | .md] | join("\n\n") | $box + " " + . | adf_item("-") end] | join("\n"))}
      elif $type == "table" then
        ([adf_children[] | [(if adf_type == "tableRow" then adf_children[] else . end)
          | {md: ([held | .md | select(. != "")] | join(" ") | split("\n") | join(" ") | split("|") | join("\\|")), columns: adf_span("colspan"), rows: adf_span("rowspan")}]]
          | adf_table_rows) as $rows
        | ($rows | map(length) | max // 0) as $width
        | if $width == 0 then {$type, md: adf_not_shown}
          else {$type, md: ($rows | map("| " + (. + [range(([$width, 100] | min) - length) | ""] | join(" | ")) + " |") | .[0:1] + ["|" + " --- |" * $width] + .[1:] | join("\n"))} end
      elif adf_is_inline then {type: "paragraph", md: ([.] | adf_inline_lines | join("\n"))}
      elif adf_children != [] then
        # A panel, an expand, a layout, or a node this file does not know: its title if it has one, then what it holds.
        (adf_label | select(. != "") | {type: "paragraph", md: .}), ([inside] | if any(.[]; .md != "") or ($type | {type: .} | adf_may_be_empty) then .[] else {type: "paragraph", md: ({$type} | adf_not_shown)} end)
      else {type: "paragraph", md: (adf_own_text // (if adf_may_be_empty then "" else adf_not_shown end))} end
  end;

# An ADF document to Markdown. Jira answers null where there is no text; a plain string is given back without control characters.
def to_markdown:
  if . == null then ""
  elif type == "string" then adf_text
  else [(if adf_type == "doc" then adf_children else [.] end) | adf_block_md(0) | .md | select(. != "")] | join("\n\n") end;

# ── A text over the document it replaces ─────────────────────────────────────────────────────────────────────────────────────────

# An array of nodes to the texts of its blocks, for a comparison only: without what to_adf does not keep and nobody sees, which is the spaces
# at the end of a line, those before a paragraph, its empty lines at both ends, and a tab, which becomes four spaces.
def adf_reads:
  def even: split("\t") | join("    ");
  def tidy:
    if type != "object" then .
    else
      if (adf_type | . == "paragraph" or . == "heading") and (.content | type) == "array"
        and (.content[0] | type == "object" and .type == "text" and (.text | type) == "string" and (any(.marks | arrays | .[] | objects; .type == "code") | not))
      then .content[0].text |= (even | .[adf_indent:]) else . end
      | if (.content | type) == "array" then .content |= map(tidy) else . end
    end;
  def edges:
    split("\n") | map(adf_rtrim) as $lines
    | [range($lines | length) | select($lines[.] != "")] as $full
    | if $full == [] then "" else $lines[$full[0]:$full[-1] + 1] | join("\n") end;
  [map(tidy) | adf_block_md(0) | .md | even | edges | select(. != "")];

# A document to one text, for the same comparison: two documents that say the same have the same one.
def adf_reading:
  if . == null then "" elif type == "string" then to_markdown else (if adf_type == "doc" then adf_children else [.] end) | adf_reads | join("\n\n") end;

# What a document holds and a rewrite would destroy: whatever to_adf does not write. An image reads as "[attachment]", and that word would
# take its place. It is the one list of them (live check L8 of #1579): if the editor of Jira, on its own, turns something the workflow wrote
# into another node, the type of that node goes here. The names are the ones below, never one the document gives.
# "markdown" is typed text that would not be the same text once written again: a line of three backticks makes code of all that follows it,
# and two paragraphs that start with "1." and "2." become a list.
def adf_locked:
  def kind:
    adf_type as $type
    | if $type | IN("doc", "paragraph", "heading", "rule", "blockquote", "bulletList", "orderedList", "listItem", "codeBlock", "hardBreak") then empty
      elif $type == "text" then
        # A person named in the text or in an address reads as "@someone"
        select(((.text // "" | tostring) as $text | ($text | adf_text) != ($text | adf_string)) or any(.marks | arrays | .[] | objects; .type == "link" and (adf_attr("href") | adf_short) == "@someone"))
        | "mention"
      # The character itself stands for an emoji of the standard set. One of the site is an image, with a name between colons
      elif $type == "emoji" and (adf_attr("text") | . != "" and (startswith(":") | not)) then empty
      elif $type | IN("media", "mediaSingle", "mediaGroup", "mediaInline", "caption") then "media"
      elif $type | IN("inlineCard", "blockCard", "embedCard") then "card"
      elif $type | IN("extension", "bodiedExtension", "inlineExtension", "multiBodiedExtension", "extensionFrame") then "extension"
      elif $type | IN("table", "tableRow", "tableCell", "tableHeader") then "table"
      elif $type | IN("taskList", "taskItem", "blockTaskItem") then "tasks"
      elif $type | IN("decisionList", "decisionItem") then "decisions"
      elif $type | IN("expand", "nestedExpand") then "expand"
      elif $type | IN("layoutSection", "layoutColumn") then "layout"
      elif $type | IN("mention", "panel", "emoji", "date", "status") then $type
      else "other" end;
  if . == null then [] elif type != "object" then ["other"]
  else
    . as $doc
    | [recurse(adf_children[]) | kind] | unique
    | if . == [] and ($doc | to_markdown | to_adf | adf_reading) != ($doc | adf_reading) then ["markdown"] else . end
  end;

# The marks and the attributes of a block that to_adf does not write: a look, never a text. Here too the names are the ones below. The id
# an editor gives a node is none of them.
def adf_unwritten:
  recurse(adf_children[]) | objects
  | adf_type as $type
  | (.marks | arrays | .[] | objects | .type | strings
      | if IN("strong", "code", "link") then empty
        elif IN("em", "strike", "underline", "textColor", "backgroundColor", "subsup", "border", "annotation", "alignment", "indentation", "breakout", "fontSize") then .
        else "other" end),
    (.attrs | objects | to_entries[] | select(.value != null and .value != "" and .key != "localId")
      | if ($type == "heading" and .key == "level") or ($type == "orderedList" and .key == "order") or $type == "emoji" then empty
        elif $type == "codeBlock" and .key == "language" then .value | tostring | if test("\\A[A-Za-z0-9+#._-]{1,30}\\z") then empty else "language" end
        else "other" end);

# {held, sent}, the document Jira holds and the one of the new text, to {doc, lost}. A block that reads the same in both keeps the node Jira
# holds: what is written is only what changed, and the links, the colours and the shape of the rest stay, which their Markdown does not
# tell. `lost` names what the blocks that go had and the new ones have not, since to_adf does not write it: a look, or the address of a link
# whose name the new text still says.
def adf_over:
  def marked($mark): [recurse(adf_children[]) | objects | select(any(.marks | arrays | .[] | objects; .type == $mark)) | .text | strings | split(" ") | join("")] | join("") | length;
  # The addresses of the links, one for each link: the texts of one link that differ by a mark are one
  def links: recurse(adf_children[]) | objects | [adf_children[] | [objects | .marks | arrays | .[] | objects | select(.type == "link") | .attrs | objects | .href | strings] | .[0]] | adf_runs(.) | .[0] | strings;
  # What a node reads as, one text for each block to_adf makes of it: a paragraph with an empty line in it is two
  def pieces: [.] | adf_reads | if any(.[]; contains("\n\n")) then join("\n\n") | to_adf.content | adf_reads else . end;
  (reduce (.held | if . == null then empty else adf_children[] end) as $node ({}; ($node | pieces) as $as | if $as == [] then . else .[$as | tojson] += [$node] end)) as $kept
  | .sent as $sent
  | ($sent.content | map([.] | adf_reads | .[0] // "")) as $read
  | ([$kept | keys[] | fromjson | length] | unique | reverse) as $sizes
  | reduce range($read | length) as $at ({$kept, content: [], fresh: [], next: 0};
      if $at < .next then .
      else
        .kept as $left
        | first(($sizes[] as $size | ($read[$at:$at + $size] | tojson) | select(($left[.] // []) != []) | {key: ., $size}), null) as $found
        | if $found == null then .content += [$sent.content[$at]] | .fresh += [$sent.content[$at]]
          else .content += [$left[$found.key][0]] | .kept[$found.key] |= .[1:] | .next = $at + $found.size end
      end)
  | .content as $content
  | {type: "doc", content: [.kept[][]]} as $gone
  | {type: "doc", content: .fresh} as $fresh
  | ($gone | to_markdown | to_adf) as $again
  | [$fresh | links] as $links
  | ($fresh | adf_reading) as $said
  | {doc: ($sent + {$content}),
     lost: ([
       ($gone | adf_unwritten),
       (("strong", "code") as $mark | select(($gone | marked($mark)) > ($again | marked($mark))) | $mark),
       ([$gone | links] | group_by(.)[] | length as $had | .[0] as $href | ($href | adf_address | select(. != "")) as $name
         | ([$links[] | select(. == $href)] | length) as $has
         # The new text names it more often than it links to it: one of the names was a link
         | select($had > $has and ([$said | split($name) | .[1:][] | select(test("\\A[0-9A-Za-z/?#=&_-]") | not)] | length) > $has) | "link")] | unique)};

# A document without the ids an editor gives its nodes: two of them are the same when these are.
def adf_plain:
  if type == "object" then del(.localId) | map_values(adf_plain) | if .attrs == {} then del(.attrs) else . end
  elif type == "array" then map(adf_plain)
  else . end;
