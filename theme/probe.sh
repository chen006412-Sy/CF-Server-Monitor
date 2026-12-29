#!/bin/sh
if command -v curl >/dev/null 2>&1; then
  curl -fsSL https://raw.githubusercontent.com/huilang-me/cfsm-agent/main/install.sh | sh -s -- install -id="$2" -secret="$1" -url=https://monitor.syymon.ccwu.cc/update
else
  wget -qO- https://raw.githubusercontent.com/huilang-me/cfsm-agent/main/install.sh | sh -s -- install -id="$2" -secret="$1" -url=https://monitor.syymon.ccwu.cc/update
fi
