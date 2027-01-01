#!/usr/bin/env bash
# Update only the viewer on an existing private Linux relay.
# Run deploy-web.sh --help for verification and recovery options.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
exec node "$here/lib/web-deploy.cjs" "$@"
