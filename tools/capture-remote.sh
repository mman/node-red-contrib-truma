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

# Refuse to record while anything else holds the serial device.
#
# Two readers on one device silently split the byte stream: each gets some of
# the bytes and neither gets a usable capture. On 2026-11-02 three recordings
# were lost that way - a previous run had been killed locally, and because the
# remote recorder runs under its own `timeout` it outlived the connection and
# went on consuming bytes for the rest of its original duration. The captures
# still decoded, still checksummed, and were misread for a while as a protocol
# discovery. Far better to refuse than to record half a bus.
#
# `fuser` exits non-zero when nothing holds the device, which is the pass.
if ssh -T -o BatchMode=yes -o ConnectTimeout=10 "$HOST" \
     "sudo -n fuser '${PORT}' >/dev/null 2>&1 || fuser '${PORT}' >/dev/null 2>&1"; then
  echo "error: something on ${HOST} already has ${PORT} open." >&2
  echo "       Two readers split the byte stream, so the capture would be incomplete." >&2
  echo "       Find it with: ssh ${HOST} 'sudo fuser -v ${PORT}'" >&2
  echo "       A recorder killed locally can outlive its ssh session; wait for its" >&2
  echo "       timeout to expire or kill it on the remote host." >&2
  exit 1
fi

echo "recording ${SECONDS_TO_RUN}s from ${HOST}:${PORT} -> ${OUT}" >&2

# The recorder runs under `timeout` with a margin over its own duration.
#
# Without it a recorder can outlive the SSH connection that started it: if the
# local end is interrupted, the remote `node` is reparented to init and keeps
# the serial port open, silently consuming bytes. A later capture then competes
# with the orphan for the same byte stream and records a partial, corrupted
# view of the bus - which is extremely hard to recognise as a tooling fault
# rather than a real finding. Letting the kernel enforce the deadline means the
# port is always released, however the local side ends.
ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 "$HOST" "
  stty -F '${PORT}' raw 9600 cs8 -cstopb -parenb -echo -crtscts -ixon -ixoff min 1 time 0
  CAP_PORT='${PORT}' CAP_SECONDS='${SECONDS_TO_RUN}' \
  CAP_NOTE=\"\$(printf '%s' '${NOTE_B64}' | base64 -d)\" \
  timeout -k 5 \$(( ${SECONDS_TO_RUN} + 30 )) node
" < "${HERE}/remote-capture.js" > "$OUT"

echo "wrote $OUT" >&2
