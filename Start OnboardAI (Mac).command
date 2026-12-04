#!/bin/bash
# Double-click to start OnboardAI. It runs scripts/start.py, which sets
# everything up and opens the browser. See docs/INSTALL.md.
cd "$(dirname "$0")" || exit 1

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python was not found. Install Python 3.12 from https://www.python.org/downloads/"
  read -r -p "Press Enter to close."
  exit 1
fi

python3 scripts/start.py
echo
read -r -p "Press Enter to close."
