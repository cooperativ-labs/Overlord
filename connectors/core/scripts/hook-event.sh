#!/bin/bash
# Overlord lifecycle callback. Setup renders one copy for each native registration.
# The CLI reads stdin, resolves the binding, and emits the native harness answer.

[ -z "${OVERLORD_CONTROL_PLANE_SURFACE:-}" ] || exit 0

# Buffer the CLI response so a failed command cannot leak partial output to the harness.
if command -v ovld >/dev/null 2>&1 &&
  answer=$(ovld protocol hook-event --agent __OVERLORD_ADAPTER_KEY__ \
    --hook-type __OVERLORD_HOOK_TYPE__ --hook-output --payload-file - 2>/dev/null) &&
  [ -n "$answer" ]; then
  printf '%s\n' "$answer"
else
  printf '{}\n'
fi
