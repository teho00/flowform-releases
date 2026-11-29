#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
test -c /dev/dxg
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=2 update
apt-get -o Acquire::Retries=2 install -y --no-install-recommends build-essential python3-venv

work=$(mktemp -d /tmp/flowform-gpu.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
python3 -m venv "$work/venv"
"$work/venv/bin/python" -m pip --isolated --disable-pip-version-check download \
    --index-url https://pypi.org/simple --require-hashes --no-deps --only-binary=:all: \
    --dest "$work" -r "$here/gpu-wheels.txt"
bash "$here/gpu_pressure/build-wsl.sh" "$work"
echo FLOWFORM_GPU_BUILD_READY
