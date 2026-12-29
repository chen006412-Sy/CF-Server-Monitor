#!/bin/sh
# Usage: sh probe.sh <secret> <server-id>
curl -fsSL https://raw.githubusercontent.com/huilang-me/cfsm-agent/main/install.sh | sh -s -- install -id="$2" -secret="$1" -url=https://monitor.syymon.ccwu.cc/update
