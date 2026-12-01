#!/bin/sh
set -eu

# The installed helper validates the full command, active run, plan and approval.
case "${SSH_ORIGINAL_COMMAND-}" in
    "guaji-release "*)
        directory=/usr/local/lib/guaji-release
        ;;
    "guaji-app-release "*)
        directory=/usr/local/lib/guaji-app-release
        SSH_ORIGINAL_COMMAND="guaji-release ${SSH_ORIGINAL_COMMAND#guaji-app-release }"
        export SSH_ORIGINAL_COMMAND
        ;;
    *)
        echo "only an approved guaji release command is permitted" >&2
        exit 1
        ;;
esac
exec /usr/bin/python3 -EsB "$directory/guaji_rollout.py"
