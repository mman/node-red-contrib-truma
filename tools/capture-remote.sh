#!/usr/bin/env bash
#
# Record a LIN capture from a remote machine attached to the Truma bus.
#
#   tools/capture-remote.sh <host> <seconds> <output.lin> "<note>"
#
# Pipes tools/remote-capture.js in over SSH, so nothing is installed or written
# on the remote host; the capture lands in <output.lin> here. The serial device
# is opened read-only and nothing is ever transmitted to the bus.
#
# The note is the most important argument: write down what the CP Plus panel was
# actually showing. A capture that cannot be checked against reality is worth
# very little later.
set -euo pipefail

HOST="${1:?usage: capture-remote.sh <host> <seconds> <output.lin> \"<note>\"}"
SECONDS_TO_RUN="${2:?missing duration in seconds}"
OUT="${3:?missing output file}"
NOTE="${4:-}"
PORT="${CAP_PORT:-/dev/serial0}"

HERE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$(dirname "$OUT")"

# Carry the note as base64 so that quotes, umlauts and degree signs survive the
# trip through two shells.
NOTE_B64="$(printf '%s' "$NOTE" | base64 | tr -d '\n')"

echo "recording ${SECONDS_TO_RUN}s from ${HOST}:${PORT} -> ${OUT}" >&2

ssh -T -o BatchMode=yes -o ConnectTimeout=10 "$HOST" "
  stty -F '${PORT}' raw 9600 cs8 -cstopb -parenb -echo -crtscts -ixon -ixoff min 1 time 0
  CAP_PORT='${PORT}' CAP_SECONDS='${SECONDS_TO_RUN}' \
  CAP_NOTE=\"\$(printf '%s' '${NOTE_B64}' | base64 -d)\" node
" < "${HERE}/remote-capture.js" > "$OUT"

echo "wrote $OUT" >&2
