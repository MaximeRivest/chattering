#!/bin/sh
# A picture from Chattering for an agent's own program (design/115).
#
# Antigravity's paste key (ctrl+v) asks the system clipboard for a picture
# with `wl-paste` (a Wayland desktop) or `xclip` (anything else, a machine
# with no screen included):
#     wl-paste --list-types                      then  wl-paste --type image/png
#     xclip -selection clipboard -t TARGETS -o   then  xclip -selection clipboard -t image/png -o
# (recorded 2026-11-20, agy 1.3.4). The person's clipboard is on the device
# they hold, not on the computer the program runs on. So Chattering saves
# the pasted picture to a file ($CHATTERING_PASTE_FILE, its type beside it
# in <file>.type), puts this folder first on that program's PATH, and
# presses the paste key: the program asks, and gets that picture, once.
#
# With no picture waiting, or for a program Chattering did not start, this
# hands over to the system's own tool, with the same arguments.
#
#   clip.sh <wl-paste|xclip> ARGS…      (the two files beside this call it)
tool="$1"; shift
here=${0%/*}   # (no outside program: PATH may hold little)
f="$CHATTERING_PASTE_FILE"
if [ -n "$f" ] && [ -f "$f" ]; then
  mime=""; [ -f "$f.type" ] && read -r mime < "$f.type"; [ -n "$mime" ] || mime=image/png
  want=""; list=0; prev=""
  for a in "$@"; do
    case "$prev" in -t|--type|-target) want="$a" ;; esac
    case "$a" in
      --list-types) list=1 ;;
      -l) [ "$tool" = wl-paste ] && list=1 ;;
      --type=*) want="${a#--type=}" ;;
    esac
    prev="$a"
  done
  [ "$want" = TARGETS ] && list=1
  if [ "$list" = 1 ]; then printf '%s\n' "$mime"; exit 0; fi
  if [ "$want" = "$mime" ]; then
    # Given once: the next paste is the system's again.
    cat "$f" && rm -f "$f" "$f.type"
    exit 0
  fi
  exit 1
fi
# The system's own tool: the next one on PATH after this folder.
old_ifs=$IFS; IFS=:
for d in $PATH; do
  [ "$d" = "$here" ] && continue
  if [ -x "$d/$tool" ]; then IFS=$old_ifs; exec "$d/$tool" "$@"; fi
done
exit 127
